#!/usr/bin/env node
// `build:rust`: the Rust artifacts of the product, in release mode: the napi addon (staged as
// target/[<triple>/]release/octocode-core.node) and the `octocode-tui` binary (on Unix targets).
// Rust is required, so a missing cargo or a failed build fails the build with a clear message.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { runCargo } from "../test/cargo-lock.ts";
import { buildRustNapi, resolveRustBuildTarget, stageRustToDist } from "./build-rust-napi.mjs";
import { checkGateTables } from "./check-gate-tables.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function fail(message) {
	console.error(`build-rust: ${message}`);
	process.exit(1);
}

const { values } = parseArgs({
	options: {
		target: { type: "string" },
	},
});
const target = values.target;
let resolved;
try {
	resolved = resolveRustBuildTarget(target);
} catch (error) {
	fail(error instanceof Error ? error.message : String(error));
}

const probe = spawnSync("cargo", ["--version"], { stdio: "ignore" });
if (probe.error || probe.status !== 0) {
	fail("cargo not found on PATH. Rust is required to build Octocode; install it from https://rustup.rs and retry.");
}

// The addon embeds the permission rule tables: never build it over stale ones.
checkGateTables();

// `octocode-tui` is Unix-only; Windows targets build only the in-process core addon (`octocode-core-napi`).
const includeTui = resolved.platform !== "win32";
const cargoArgs = [
	"build",
	"--release",
	...(target ? ["--target", target] : []),
	...(includeTui ? ["-p", "octocode-tui"] : []),
	"-p",
	"octocode-core-napi",
];

// One cargo invocation builds the binary and the addon library together, so they share one build lock and one dependency graph.
const build = await runCargo(cargoArgs, {
	cwd: repoRoot,
	label: target ? `yarn build:rust --target ${target}` : "yarn build:rust (cargo build --release)",
});
if (build !== 0) fail("cargo build --release failed");

let addonPath;
try {
	addonPath = buildRustNapi({ cargoBuild: false, target });
	console.log(`build-rust: ${addonPath}`);
} catch (error) {
	fail(error instanceof Error ? error.message : String(error));
}
const tuiName = `octocode-tui${resolved.platform === "win32" ? ".exe" : ""}`;
const tuiPath = path.join(repoRoot, "target", ...resolved.releaseSubpath, tuiName);
if (includeTui || existsSync(tuiPath)) {
	console.log(`build-rust: ${tuiPath}`);
}

// When invoked standalone (`yarn build:rust`), mirror fresh binaries into coding-agent's dist/native/rust.
// `build:offline` sets OCTOCODE_SKIP_DIST_RUST_STAGE=1 and stages once after both parallel builds finish.
if (process.env.OCTOCODE_SKIP_DIST_RUST_STAGE !== "1") stageRustToDist(repoRoot, { target });
