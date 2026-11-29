import { spawnProcess, waitForChildProcess } from "@octocodeai/octocode-common/child-process";
import { processLifetime } from "@octocodeai/octocode-common/process-lifetime";
import { getShellEnv } from "../../utils/shell.ts";
import { cliRuntime } from "../cli/resolve.ts";

/** How long one CLI call may run before it is killed. */
const RESEARCH_CLI_TIMEOUT_MS = 15_000;
const MAX_OUTPUT_BYTES = 1_000_000;

export interface ResearchCliRun {
	code: number | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	/** More than the output cap was written; the rest was dropped. */
	truncated: boolean;
}

/**
 * Runs the research CLI at `bin` with `argv` (no shell) in `cwd`; `input` is written to its stdin, so a secret never
 * appears in argv. The child is killed when the time runs out and when this process exits, and the call always settles
 * after the child is gone. A spawn failure rejects.
 */
export async function runResearchCli(
	bin: string,
	argv: string[],
	options: { cwd: string; input?: string; timeoutMs?: number },
): Promise<ResearchCliRun> {
	const timeout = AbortSignal.timeout(options.timeoutMs ?? RESEARCH_CLI_TIMEOUT_MS);
	const child = spawnProcess(cliRuntime(), [bin, ...argv], {
		cwd: options.cwd,
		env: getShellEnv(),
		stdio: ["pipe", "pipe", "pipe"],
		windowsHide: true,
	});
	const out: Buffer[] = [];
	const err: Buffer[] = [];
	let kept = 0;
	let truncated = false;
	const keep = (into: Buffer[]) => (chunk: Buffer) => {
		const room = MAX_OUTPUT_BYTES - kept;
		if (chunk.length > room) truncated = true;
		if (room <= 0) return;
		into.push(chunk.length > room ? chunk.subarray(0, room) : chunk);
		kept += Math.min(room, chunk.length);
	};
	child.stdout?.on("data", keep(out));
	child.stderr?.on("data", keep(err));
	const stop = () => {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
	};
	timeout.addEventListener("abort", stop, { once: true });
	const atExit = processLifetime.acquire("octocode research CLI", { atExit: stop });
	// An early exit closes stdin under the write; the exit code already says what happened.
	child.stdin?.on("error", () => undefined);
	child.stdin?.end(options.input);
	try {
		const code = await waitForChildProcess(child, timeout);
		return {
			code,
			stdout: Buffer.concat(out).toString("utf8"),
			stderr: Buffer.concat(err).toString("utf8").trimEnd(),
			timedOut: timeout.aborted,
			truncated,
		};
	} finally {
		timeout.removeEventListener("abort", stop);
		stop();
		atExit();
	}
}
