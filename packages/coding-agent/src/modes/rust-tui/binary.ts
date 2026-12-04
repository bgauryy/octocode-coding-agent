/**
 * Where the Rust terminal client is and whether it can run here. `run-session.ts` asks before it
 * chooses a UI, so a machine without the client starts the Node UI with one warning instead of failing.
 */

import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Names the client binary; otherwise the cargo output folders above this file are searched. */
const RUST_TUI_BINARY_ENV = "OCTOCODE_RUST_TUI_BIN";

/** The path `OCTOCODE_RUST_TUI_BIN` names, if it names one. */
export function namedRustTuiBinary(env: NodeJS.ProcessEnv = process.env): string | undefined {
	return env[RUST_TUI_BINARY_ENV]?.trim() || undefined;
}

/**
 * The client binary: the file `OCTOCODE_RUST_TUI_BIN` names, else a cargo release or debug build. A named path that
 * does not exist resolves to nothing: the user asked for that binary, not whichever build the checkout has.
 */
export function resolveRustTuiBinary(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const named = namedRustTuiBinary(env);
	if (named) return existsSync(named) ? named : undefined;
	let dir = dirname(fileURLToPath(import.meta.url));
	for (let depth = 0; depth < 7; depth++) {
		for (const build of ["target/release/octocode-tui", "target/debug/octocode-tui"]) {
			const candidate = join(dir, build);
			if (existsSync(candidate)) return candidate;
		}
		const parent = resolve(dir, "..");
		if (parent === dir) break;
		dir = parent;
	}
	return undefined;
}

/** Why the client cannot start for this run, in one sentence; undefined when it can. */
export function rustTuiUnavailable(input: {
	platform: NodeJS.Platform;
	binary: string | undefined;
	/** What `OCTOCODE_RUST_TUI_BIN` names (`namedRustTuiBinary`). */
	named?: string | undefined;
	/** The `--tui-mode` flag or setting; the Rust client only draws the full screen. */
	tuiMode?: "fullscreen" | "regular" | undefined;
}): string | undefined {
	if (input.platform === "win32") return "The Rust terminal UI needs a Unix system.";
	if (input.tuiMode === "regular") return "The Rust terminal UI has no regular (inline) mode.";
	if (!input.binary && input.named) return `${RUST_TUI_BINARY_ENV} names ${input.named}, which does not exist.`;
	if (!input.binary)
		return `The Rust terminal UI is not built (cargo build -p octocode-tui, or set ${RUST_TUI_BINARY_ENV}).`;
	return undefined;
}
