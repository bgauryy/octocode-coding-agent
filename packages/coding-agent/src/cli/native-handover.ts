/**
 * The npm bin is a Node file, but the terminal UI must own the process (`crates/octocode-tui/src/launcher.rs`). A start
 * that could be a terminal session hands over here: the native `octocode-tui` program runs, with this Node's path and
 * entry so it can start its host, and this process waits and ends with its exit code. Print, RPC, commands and piped
 * input never come here; the native program routes them back to Node (`OCTOCODE_NATIVE_LAUNCHER` stops a second
 * handover). Only Node built-ins are imported: this runs before the bundle loads.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { constants } from "node:os";
import { dirname, join, resolve } from "node:path";

/** Names the native program; otherwise platform packages, dist/native/rust, and cargo output folders are searched. */
const BINARY_ENV = "OCTOCODE_RUST_TUI_BIN";
const HOST_FD_ENV = "OCTOCODE_TERMINAL_HOST_FD";
const LAUNCHED_ENV = "OCTOCODE_NATIVE_LAUNCHER";

/** The platform optionalDependency package holding prebuilt Rust binaries for `(platform, arch)`. */
export function platformPackageName(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
	return `@octocodeai/octocode-agent-${platform}-${arch}`;
}

/**
 * The native program:
 * 1. `OCTOCODE_RUST_TUI_BIN` override
 * 2. Installed platform package (`node_modules/@octocodeai/octocode-agent-<platform>-<arch>/bin/octocode-tui`)
 * 3. Packaged binary inside `dist/native/rust/<platform>-<arch>/octocode-tui`
 * 4. Cargo checkout (`target/release/octocode-tui`, `target/debug/octocode-tui`)
 */
export function resolveNativeBinary(
	entry: string,
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
	arch: string = process.arch,
): string | undefined {
	const named = env[BINARY_ENV]?.trim();
	if (named) return existsSync(named) ? named : undefined;
	const binaryName = platform === "win32" ? "octocode-tui.exe" : "octocode-tui";
	const platformKey = `${platform}-${arch}`;
	const platformPkg = platformPackageName(platform, arch);
	const relativeCandidates = [
		join("node_modules", platformPkg, "bin", binaryName),
		join("..", `octocode-agent-${platformKey}`, "bin", binaryName),
		join("native", "rust", platformKey, binaryName),
		join("dist", "native", "rust", platformKey, binaryName),
		join("target", "release", binaryName),
		join("target", "debug", binaryName),
	];
	let dir = dirname(resolve(entry));
	for (let depth = 0; depth < 8; depth++) {
		for (const rel of relativeCandidates) {
			const candidate = join(dir, rel);
			if (existsSync(candidate)) return candidate;
		}
		const parent = resolve(dir, "..");
		if (parent === dir) break;
		dir = parent;
	}
	return undefined;
}

/** Whether this start may be a terminal session the native program should own. */
function wantsNativeLauncher(env: NodeJS.ProcessEnv = process.env): boolean {
	if (process.platform === "win32") return false;
	if (env[HOST_FD_ENV] !== undefined || env[LAUNCHED_ENV] !== undefined) return false;
	return process.stdin.isTTY === true && process.stdout.isTTY === true;
}

/**
 * Runs the native program with `args` and resolves with its exit code; undefined when this start stays with Node (not a
 * terminal, already launched, or the program is not built: the session then says so).
 */
export async function handOver(args: readonly string[], entry: string): Promise<number | undefined> {
	if (!wantsNativeLauncher()) return undefined;
	const binary = resolveNativeBinary(entry);
	if (!binary) return undefined;
	const child = spawn(binary, args, {
		stdio: "inherit",
		env: { ...process.env, OCTOCODE_NODE: process.execPath, OCTOCODE_CLI: entry },
	});
	const forward = (signal: NodeJS.Signals) => child.kill(signal);
	const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
	for (const signal of signals) process.on(signal, forward);
	try {
		return await new Promise<number>((done) => {
			child.once("error", (error) => {
				process.stderr.write(`octocode: cannot start ${binary}: ${error.message}\n`);
				done(1);
			});
			child.once("exit", (code, signal) => done(code ?? 128 + (signal ? (constants.signals[signal] ?? 0) : 0)));
		});
	} finally {
		for (const signal of signals) process.off(signal, forward);
	}
}
