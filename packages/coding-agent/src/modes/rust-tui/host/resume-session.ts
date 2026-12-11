/**
 * Resuming a session and reporting torn session tails without dragging in legacy JS-TUI selector components.
 */

import path from "node:path";
import type { CommandContext } from "../../../core/features/index.ts";
import { MissingSessionCwdError } from "../../../core/session-cwd.ts";
import { hasTornTail } from "../../../core/session-manager.ts";
import { sessionFileRunningPid } from "../../../octocode/shared/session-liveness.ts";
import type { InteractiveModeHost } from "./host.ts";
import { formatResumeNotice } from "./resume-notice.ts";
import { warnRefusedSwitch } from "./trust-switch.ts";

/**
 * A session opened with part of a record at its end: the process that wrote it stopped mid-append (a crash, a kill, a
 * power loss). The session goes on, and the next write seals that part where it is (`session-tail.ts`): the user is told
 * once, at the open, since nothing else shows it.
 */
export async function offerForkOfTornSession(
	host: Pick<InteractiveModeHost, "showWarning">,
	file: string | undefined,
): Promise<void> {
	if (!file || !hasTornTail(file)) return;
	host.showWarning(
		`The last record of this session was cut off when it was written: ${file}\nThat record is lost; its bytes stay in the file as a line that is skipped, and the session continues after it.`,
	);
}

/** What resuming a session asks of its host: the Rust UI's client bridge. */
export type ResumeSessionPort = Pick<
	InteractiveModeHost,
	| "clearStatusIndicator"
	| "handleFatalRuntimeError"
	| "promptForMissingSessionCwd"
	| "sessionManager"
	| "showConfirmDialog"
	| "showStatus"
	| "showWarning"
> & { runtimeHost: Pick<InteractiveModeHost["runtimeHost"], "switchSession"> };

export async function handleResumeSession(
	host: ResumeSessionPort,
	sessionPath: string,
	options?: Parameters<CommandContext["switchSession"]>[1],
): Promise<{ cancelled: boolean }> {
	const currentFile = host.sessionManager.getSessionFile();
	if (currentFile && path.resolve(currentFile) === path.resolve(sessionPath)) {
		host.showStatus("That is the current session.");
		return { cancelled: true };
	}
	const runningPid = await sessionFileRunningPid(sessionPath);
	if (
		runningPid !== undefined &&
		!(await host.showConfirmDialog(
			"Session is running",
			`Another Octocode process (pid ${runningPid}) has this session open. Resume it here as well?`,
		))
	) {
		host.showStatus("Resume cancelled");
		return { cancelled: true };
	}
	host.clearStatusIndicator();
	const resume = async (cwdOverride?: string) => {
		const result = await host.runtimeHost.switchSession(sessionPath, {
			...(cwdOverride ? { cwdOverride } : {}),
			withSession: options?.withSession,
		});
		if (!result.cancelled) host.showStatus(`${formatResumeNotice(host)}${cwdOverride ? " · in current cwd" : ""}`);
		return result;
	};
	// The session picker drops this promise, so the retry in a chosen folder fails the same way as the first attempt.
	try {
		try {
			const result = await resume();
			if (!result.cancelled) await offerForkOfTornSession(host, sessionPath);
			return result;
		} catch (error: unknown) {
			if (!(error instanceof MissingSessionCwdError)) throw error;
			const selectedCwd = await host.promptForMissingSessionCwd(error);
			if (!selectedCwd) {
				host.showStatus("Resume cancelled");
				return { cancelled: true };
			}
			return await resume(selectedCwd);
		}
	} catch (error: unknown) {
		if (warnRefusedSwitch(host, error)) return { cancelled: true };
		return host.handleFatalRuntimeError("Failed to resume session", error);
	}
}
