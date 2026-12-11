#!/usr/bin/env node
// `build:rust`: the Rust artifacts of the product, in release mode: the napi addon (staged as
// target/release/octocode-core.node) and the `octocode-tui` binary.
// Rust is required, so a missing cargo or a failed build fails the build with a clear message.
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runCargo } from "../test/cargo-lock.ts";
import { buildRustNapi } from "./build-rust-napi.mjs";
import { checkGateTables } from "./check-gate-tables.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function fail(message) {
	console.error(`build-rust: ${message}`);
	process.exit(1);
}

const probe = spawnSync("cargo", ["--version"], { stdio: "ignore" });
if (probe.error || probe.status !== 0) {
	fail("cargo not found on PATH. Rust is required to build Octocode; install it from https://rustup.rs and retry.");
}

// The addon embeds the permission rule tables: never build it over stale ones.
checkGateTables();

// One cargo invocation builds the binary and the addon library together, so they share one build lock and one dependency graph.
const build = await runCargo(["build", "--release", "-p", "octocode-tui", "-p", "octocode-core-napi"], {
	cwd: repoRoot,
	label: "yarn build:rust (cargo build --release)",
});
if (build !== 0) fail("cargo build --release failed");

let addonPath;
try {
	addonPath = buildRustNapi({ cargoBuild: false });
	console.log(`build-rust: ${addonPath}`);
} catch (error) {
	fail(error instanceof Error ? error.message : String(error));
}
const tuiName = `octocode-tui${process.platform === "win32" ? ".exe" : ""}`;
const tuiPath = path.join(repoRoot, "target", "release", tuiName);
console.log(`build-rust: ${tuiPath}`);

// Mirror freshly built binaries into coding-agent's dist/native/rust so parallel `build:offline` never races.
const distRustDir = path.join(
	repoRoot,
	"packages",
	"coding-agent",
	"dist",
	"native",
	"rust",
	`${process.platform}-${process.arch}`,
);
mkdirSync(distRustDir, { recursive: true });
if (existsSync(tuiPath)) {
	const tuiDest = path.join(distRustDir, tuiName);
	cpSync(tuiPath, tuiDest);
	if (process.platform !== "win32") chmodSync(tuiDest, 0o755);
}
if (existsSync(addonPath)) cpSync(addonPath, path.join(distRustDir, "octocode-core.node"));
