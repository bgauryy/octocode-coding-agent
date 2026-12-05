import { spawn } from "node:child_process";
import { acquireRunLock } from "./full-run-lock.ts";

/** Passes the cargo hold to child processes, apart from the full-run lock's: a check holding that one still waits for cargo. */
export const CARGO_LOCK_HELD_ENV = "OCTOCODE_CARGO_LOCK_HELD";

/**
 * Run `cargo <args>` under the host's one cargo lock, so builds and tests started from different sessions, checkouts or
 * worktrees queue instead of running together; a waiter names the holder. The lock directory, taken over after a killed
 * holder, and `OCTOCODE_RUN_LOCK=off` follow the full-run lock (`full-run-lock.ts`). `OCTOCODE_CARGO_LOCK_DIR` moves the
 * lock directory. Resolves with cargo's exit code, or `"missing"` when cargo is not on PATH.
 */
export async function runCargo(
	args: string[],
	options: { cwd: string; label: string; env?: NodeJS.ProcessEnv; pollMs?: number },
): Promise<number | "missing"> {
	const env = options.env ?? process.env;
	const release = await acquireRunLock({
		label: options.label,
		name: "cargo",
		heldEnv: CARGO_LOCK_HELD_ENV,
		what: "the cargo build or test already running on this host. One runs at a time",
		dir: env.OCTOCODE_CARGO_LOCK_DIR,
		env,
		pollMs: options.pollMs,
		loadAbove: 0,
	});
	try {
		return await new Promise((resolve, reject) => {
			const child = spawn("cargo", args, { cwd: options.cwd, stdio: "inherit", env });
			child.once("error", (error: NodeJS.ErrnoException) =>
				error.code === "ENOENT" ? resolve("missing") : reject(error),
			);
			child.once("close", (code, signal) => resolve(code ?? (signal ? 128 : 1)));
		});
	} finally {
		release();
	}
}
