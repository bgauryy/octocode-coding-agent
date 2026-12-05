/**
 * The slash-table rows that answer with a report cell (`SubmitOutcome.report`, a local cell outside the session):
 * `/context`, `/diff`, `/btw` and `/help <name>`, from the same session operations the Node UI's reports use. A report
 * whose text arrives later (`/btw`'s answer, `/diff`'s changes) is shown at once and then replaced in place by `report`
 * frames with its id, as the Node UI updates its report block (`appendReport`).
 */

import { DIFF_REPORT } from "../../core/session-ops/outcomes.ts";
import { randomUUID } from "node:crypto";
import type { TerminalSubmitOutcome } from "@octocodeai/octocode-contracts";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import type { SlashCommand } from "@octocodeai/octocode-tui";
import { renderContextReport } from "../../core/agent-session/context-report.ts";
import { sideQuestionsFor } from "../../core/agent-session/side-questions.ts";
import { fence } from "../../octocode/history/archive/text.ts";
import { type ContextControlsPort, handleContextSize } from "../interactive/interactive-mode/context-controls.ts";
import type { Bridge } from "./bridge.ts";
import { ranStatus } from "./slash-host.ts";
import { excluded } from "./surfaces.ts";

type Outcome = TerminalSubmitOutcome;

const report = (title: string, markdown: string): Outcome => ({ kind: "report", title, markdown });

/**
 * A report shown now with `markdown` and replaced by what `later` resolves to. The replacement goes out a turn after the
 * submit's answer, so the client always has the block (from that answer) before its first `report` frame.
 */
function growingReport(bridge: Bridge, title: string, markdown: string, later: () => Promise<string>): Outcome {
	const id = randomUUID();
	bridge.run(async () => {
		const text = await later();
		await new Promise((resolve) => setImmediate(resolve));
		bridge.send({ type: "report", id, title, markdown: text });
	});
	return { kind: "report", title, markdown, id };
}

/** `/context [all|size|reset|full|<tokens>]`: the budget controls the Node UI runs, or the context report. */
export async function context(bridge: Bridge, args: string): Promise<Outcome> {
	const notes: string[] = [];
	// The Node controls draw through these four host members only; the client asks and shows them instead.
	const host: ContextControlsPort = {
		session: bridge.session,
		showSelectorDialog: (title: string, options: string[]) => bridge.ui.ui.select(title, options),
		showStatus: (message: string) => notes.push(message),
		showWarning: (message: string) => notes.push(message),
		ui: { requestRender: () => {} },
	};
	if (await handleContextSize(host, args))
		return notes.length ? ranStatus("context", notes.join("\n")) : { kind: "ran", command: "context" };
	return report("Context", renderContextReport(bridge.port.invoke("getContextReport"), args === "all"));
}

/** `/diff [path]`: every change in the repository, as the Node report lists it; the block shows while it is read. */
export function diff(bridge: Bridge, args: string): Outcome {
	if (/^--editor(?:\s|$)/.test(args)) return excluded(bridge, "diff --editor");
	return growingReport(bridge, DIFF_REPORT.title, DIFF_REPORT.reading, async () => {
		try {
			const changes = await bridge.port.invoke("getRepositoryDiff", args || undefined);
			const section = (text: string, none: string) => (text ? fence(text, "diff") : none);
			let text = `Snapshot: ${new Date().toISOString()}\nEvery change in the repository, whoever made it.\n\n## Staged\n\n${section(changes.staged, "No staged changes.")}\n\n## Unstaged\n\n${section(changes.unstaged, "No unstaged changes.")}\n\n## Untracked\n\n${changes.untracked.map((file) => JSON.stringify(file)).join("\n") || "No untracked files."}${changes.truncated ? "\n\n[Output truncated.]" : ""}`;
			if (changes.selectedUntracked) {
				const file = changes.selectedUntracked;
				const content = await bridge.port.invoke("getUntrackedDiff", changes.root, file);
				text += `\n\n## Selected untracked file: ${JSON.stringify(file)}\n\n${fence(content)}`;
			} else if (changes.untracked.length) text += "\n\nUse /diff <path> to inspect one untracked file.";
			return text;
		} catch (error) {
			return errorMessage(error);
		}
	});
}

const BTW_USAGE =
	"Usage: /btw <question>. Answers use existing context, without tools. /btw --cancel stops a running question and /btw --clear clears the side thread.";
const ANSWERING = "Answering… (/btw --cancel to stop)";

/**
 * `/btw`: a side question answered from the existing context. The report shows the question at once and its answer
 * when it arrives; with no question, the side thread follows a running question until it settles.
 */
export function btw(bridge: Bridge, args: string): Outcome {
	const service = sideQuestionsFor(bridge.session);
	if (args === "--clear") {
		service.clear();
		return ranStatus("btw", "Side thread cleared.");
	}
	if (args === "--cancel") {
		if (!service.snapshot().running) return ranStatus("btw", "No side question is running.");
		service.cancel();
		return { kind: "ran", command: "btw" };
	}
	if (args) {
		if (service.snapshot().running)
			return { kind: "refused", message: "A side question is already running. Use /btw --cancel to stop it." };
		// The service owns errors and usage; the block shows only this question's exchange.
		const asked = bridge.port.invoke("askSideQuestion", args);
		return growingReport(bridge, "Side question", `**Question:** ${args}\n\n${ANSWERING}`, () =>
			asked.then(
				(answer) => `**Question:** ${args}\n\n${answer}`,
				(error: unknown) => `**Question:** ${args}\n\n${errorMessage(error)}`,
			),
		);
	}
	const view = (): string => {
		const state = service.snapshot();
		return [
			...state.exchanges.map((item) => `**Question:** ${item.question}\n\n${item.answer}`),
			state.running ? `**Question:** ${state.question}\n\n${ANSWERING}` : "",
			state.error ?? "",
		]
			.filter(Boolean)
			.join("\n\n---\n\n");
	};
	const text = view();
	if (!text) return { kind: "refused", message: BTW_USAGE };
	if (!service.snapshot().running) return report("Side thread", text);
	// Follow the running question; once it settles the block keeps its final text. A client that leaves first ends the
	// follow: the question may run on, with nobody here to show it to.
	return growingReport(
		bridge,
		"Side thread",
		text,
		() =>
			new Promise<string>((resolve) => {
				const gone = bridge.uiAbort.signal;
				const settle = () => {
					unsubscribe();
					gone.removeEventListener("abort", settle);
					resolve(view());
				};
				const unsubscribe = service.subscribe(() => {
					if (!service.snapshot().running) settle();
				});
				if (gone.aborted) settle();
				else gone.addEventListener("abort", settle, { once: true });
			}),
	);
}

const code = (text: string): string => `\`${text.replaceAll("`", "'")}\``;

/** Argument values `/help` lists for one command; more are reachable through completion. */
const USAGE_VALUES = 20;

/**
 * `/help <name>`: the command's description, usage and argument completions with their descriptions, from the Node
 * menu's completers (`showCommandUsage`).
 */
export async function usage(command: SlashCommand): Promise<Outcome> {
	const lines = [`**/${command.name}**${command.description ? ` · ${command.description}` : ""}`, ""];
	lines.push(`Usage: ${code(`/${command.name}${command.argumentHint ? ` ${command.argumentHint}` : ""}`)}`);
	const values = (await command.getArgumentCompletions?.("")) ?? [];
	if (values.length > 0) {
		lines.push("");
		for (const item of values.slice(0, USAGE_VALUES))
			lines.push(`- ${code(item.value)}${item.description ? ` · ${item.description}` : ""}`);
		if (values.length > USAGE_VALUES)
			lines.push(`- ${values.length - USAGE_VALUES} more: type ${code(`/${command.name} `)}`);
	}
	return report(`/${command.name}`, lines.join("\n"));
}
