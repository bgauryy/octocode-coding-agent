#!/usr/bin/env node
// `build:rust`: the Rust artifacts of the product, in release mode: the napi addon (staged as
// target/release/octocode-core.node) and the `octocode-tui` binary.
// Rust is required, so a missing cargo or a failed build fails the build with a clear message.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runCargo } from "../test/cargo-lock.ts";
import { buildRustNapi } from "./build-rust-napi.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function fail(message) {
	console.error(`build-rust: ${message}`);
	process.exit(1);
}

const probe = spawnSync("cargo", ["--version"], { stdio: "ignore" });
if (probe.error || probe.status !== 0) {
	fail("cargo not found on PATH. Rust is required to build Octocode; install it from https://rustup.rs and retry.");
}

// One cargo invocation builds the binary and the addon library together, so they share one build lock and one dependency graph.
const build = await runCargo(["build", "--release", "-p", "octocode-tui", "-p", "octocode-core-napi"], {
	cwd: repoRoot,
	label: "yarn build:rust (cargo build --release)",
});
if (build !== 0) fail("cargo build --release failed");

try {
	console.log(`build-rust: ${buildRustNapi({ cargoBuild: false })}`);
} catch (error) {
	fail(error instanceof Error ? error.message : String(error));
}
console.log(
	`build-rust: ${path.join(repoRoot, "target", "release", "octocode-tui" + (process.platform === "win32" ? ".exe" : ""))}`,
);
