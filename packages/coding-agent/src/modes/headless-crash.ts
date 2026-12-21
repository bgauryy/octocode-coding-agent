import { redactSecrets } from "@octocodeai/octocode-common/sanitize";
import { flushRawStdout } from "../core/output-guard.ts";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";

/**
 * Turns an uncaught exception or unhandled rejection in print, json, rpc and acp mode into one error line and a
 * non-zero exit. Without a listener Node prints a stack trace (which can carry secrets from error messages). Headless
 * modes never switch terminal modes and never write ANSI escapes to stdout, which would corrupt print/JSONL/RPC
 * streams. Interactive mode owns its own handlers.
 */

const FLUSH_DEADLINE_MS = 1000;

export interface HeadlessCrashPorts {
	writeError: (line: string) => void;
	flush: () => Promise<void>;
	exit: (code: number) => void;
}

const processPorts: HeadlessCrashPorts = {
	writeError: (line) => void process.stderr.write(line),
	flush: flushRawStdout,
	exit: (code) => process.exit(code),
};

/** The one-line, secret-free description of a crash. */
export function crashLine(kind: string, error: unknown): string {
	const text = errorMessage(error);
	const first = redactSecrets(text.split(/\r?\n/, 1)[0] ?? "").slice(0, 300);
	return `Octocode stopped on an unexpected error (${kind}): ${first || "no message"}\n`;
}

/** Installs the handlers and returns the function that removes them. */
export function installHeadlessCrashHandlers(ports: HeadlessCrashPorts = processPorts): () => void {
	let crashing = false;
	const crash = (kind: string, error: unknown): void => {
		if (crashing) return;
		crashing = true;
		ports.writeError(crashLine(kind, error));
		let deadline: NodeJS.Timeout | undefined;
		const expired = new Promise<void>((resolve) => {
			deadline = setTimeout(resolve, FLUSH_DEADLINE_MS);
		});
		void Promise.race([ports.flush(), expired])
			.catch(() => {})
			.finally(() => {
				clearTimeout(deadline);
				ports.exit(1);
			});
	};
	const onException = (error: Error) => crash("uncaughtException", error);
	const onRejection = (reason: unknown) => crash("unhandledRejection", reason);
	process.prependListener("uncaughtException", onException);
	process.prependListener("unhandledRejection", onRejection);
	return () => {
		process.off("uncaughtException", onException);
		process.off("unhandledRejection", onRejection);
	};
}
