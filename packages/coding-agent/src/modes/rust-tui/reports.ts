/**
 * `/share`, `/bug` and `/debug` for the terminal client: the host builds the artifact (a secret gist, a bug report, the
 * debug log) with the host's own code and the client shows the result, asking its questions as dialogs. A report
 * of the debug log or an upload says where it went; a failure refuses the line.
 */

import type { TerminalSubmitOutcome } from "@octocodeai/octocode-contracts";
import { reportBug, type BugReportScreen } from "./host/bug-report.ts";
import { writeDebugLog } from "./host/debug-log.ts";
import { unsaved } from "./host/session-file-commands.ts";
import type { StatusText } from "./host/types.ts";
import { type SessionShareContext, shareSession } from "./host/session-share.ts";
import type { Bridge } from "./bridge.ts";

type Outcome = TerminalSubmitOutcome;

const text = (message: StatusText): string =>
	typeof message === "string" ? message : message.map((part) => (typeof part === "string" ? part : part.url)).join("");

/** What a flow said while it ran: statuses and errors, in order. */
class Said {
	readonly lines: string[] = [];
	readonly errors: string[] = [];
	status = (message: StatusText) => void this.lines.push(text(message));
	error = (message: string) => void this.errors.push(message);

	/** The outcome of `command`: refused with the errors, else what was said. */
	outcome(command: string): Outcome {
		if (this.errors.length > 0) return { kind: "refused", message: this.errors.join("\n") };
		return { kind: "ran", command, ...(this.lines.length ? { message: this.lines.join("\n") } : {}) };
	}
}

/** A row with `Cancel` as its one choice, shown while work runs; `stop` runs when the person picks it. */
function progressDialog(bridge: Bridge, message: string, stop: () => void) {
	const closed = new AbortController();
	let cancelled = false;
	void bridge.ui.ui
		.select(message, ["Cancel"], { signal: AbortSignal.any([closed.signal, bridge.uiAbort.signal]) })
		.then((picked) => {
			if (picked !== "Cancel") return;
			cancelled = true;
			stop();
		})
		.catch((error: unknown) => bridge.fault(error));
	return { cancelled: () => cancelled, release: () => closed.abort(), signal: closed.signal };
}

/** `/share`: uploads the session to a secret gist after a confirmation. */
export async function share(bridge: Bridge): Promise<Outcome> {
	if (unsaved(bridge.session.sessionManager))
		return { kind: "ran", command: "share", message: "Nothing to share yet: send a message first." };
	const confirmed = await bridge.ui.ui.confirm(
		"Share session",
		"Uploads this whole session (every branch, the system prompt and tool definitions) to a secret GitHub gist. It is unlisted, but anyone with the link can read it. Continue?",
	);
	if (!confirmed) return { kind: "ran", command: "share", message: "Share cancelled" };
	const said = new Said();
	const context: SessionShareContext = {
		session: bridge.session,
		showStatus: said.status,
		showError: said.error,
		beginProgress: (message, stop) => progressDialog(bridge, message, stop),
	};
	await shareSession(context);
	if (said.lines.length === 0 && said.errors.length === 0) said.status("Share cancelled");
	return said.outcome("share");
}

/** The `/bug` questions as the client's dialogs. */
function bugScreen(bridge: Bridge): BugReportScreen {
	const describe = (title: string, description?: string) => (description ? `${title}\n\n${description}` : title);
	return {
		choose: (title, options, description) => bridge.ui.ui.select(describe(title, description), options),
		input: async (title, description, initialValue) =>
			(await bridge.ui.ui.editor(describe(title, description), initialValue)) ?? null,
		loader: (message) => {
			const stopped = new AbortController();
			const progress = progressDialog(bridge, message, () => stopped.abort());
			return { signal: stopped.signal, release: progress.release };
		},
	};
}

/** `/bug [hint]`: consent, optional summary, then an upload or a zip in the current directory. */
export async function bug(bridge: Bridge, hint: string | undefined): Promise<Outcome> {
	const said = new Said();
	await reportBug(
		{ session: bridge.session, screen: bugScreen(bridge), showStatus: said.status, showError: said.error },
		hint,
	);
	return said.outcome("bug");
}

/** `/debug`: the session's messages and the client's state in the owner-only debug log. */
export async function debug(bridge: Bridge): Promise<Outcome> {
	let terminalLines: string[];
	try {
		terminalLines = (await bridge.ui.ui.terminalDiagnostics?.()) ?? [];
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		terminalLines = [`unavailable (${message})`];
	}
	const data = [
		`Debug output at ${new Date().toISOString()}`,
		"Client: Rust terminal UI",
		`Session: ${bridge.session.sessionId}`,
		`Model: ${bridge.session.model ? `${bridge.session.model.provider}/${bridge.session.model.id}` : "none"}`,
		...(bridge.session.sessionManager.getSessionFile()
			? [`Session file: ${bridge.session.sessionManager.getSessionFile()}`]
			: []),
		...(terminalLines.length > 0 ? ["", "=== Terminal diagnostics ===", ...terminalLines] : []),
		"",
		"=== Agent messages (JSONL) ===",
		...bridge.session.messages.map((message) => JSON.stringify(message)),
		"",
	].join("\n");
	const path = writeDebugLog(data);
	return { kind: "report", title: "Debug log written", markdown: `\`${path}\`` };
}
