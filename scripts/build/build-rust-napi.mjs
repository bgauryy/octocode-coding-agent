#!/usr/bin/env node
// Builds the in-process napi addon and stages it as target/release/octocode-core.node.
// `buildRustNapi()` is shared with `build-rust.mjs`; run directly it is `yarn build:rust-napi`.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkGateTables } from "./check-gate-tables.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const libraryByPlatform = {
	darwin: "liboctocode_core_napi.dylib",
	linux: "liboctocode_core_napi.so",
	win32: "octocode_core_napi.dll",
};

/** Build the addon and stage it; returns the staged path. Throws with a clear message on failure. */
export function buildRustNapi({ cargoBuild = true } = {}) {
	const library = libraryByPlatform[process.platform];
	if (!library) throw new Error(`build-rust-napi: unsupported platform ${process.platform}`);
	if (cargoBuild) {
		// The addon embeds the permission rule tables: never build it over stale ones.
		checkGateTables();
		const build = spawnSync("cargo", ["build", "--release", "-p", "octocode-core-napi"], {
			cwd: repoRoot,
			stdio: "inherit",
		});
		if (build.error?.code === "ENOENT") {
			throw new Error("build-rust-napi: cargo not found on PATH; install Rust (https://rustup.rs)");
		}
		if (build.status !== 0) throw new Error("build-rust-napi: cargo build failed");
	}
	const releaseDir = path.join(repoRoot, "target", "release");
	const source = path.join(releaseDir, library);
	if (!existsSync(source)) throw new Error(`build-rust-napi: missing build output ${source}`);
	const destination = path.join(releaseDir, "octocode-core.node");
	const staged = `${destination}.tmp-${process.pid}`;
	rmSync(staged, { force: true });
	copyFileSync(source, staged);
	if (process.platform === "darwin") {
		const signed = spawnSync("codesign", ["--force", "-s", "-", staged], { stdio: "inherit" });
		if (signed.status !== 0) {
			rmSync(staged, { force: true });
			throw new Error("build-rust-napi: codesign failed");
		}
	}
	renameSync(staged, destination);
	const distRustDir = path.join(
		repoRoot,
		"packages",
		"coding-agent",
		"dist",
		"native",
		"rust",
		`${process.platform}-${process.arch}`,
	);
	if (existsSync(distRustDir)) {
		const distDestination = path.join(distRustDir, "octocode-core.node");
		const distStaged = `${distDestination}.tmp-${process.pid}`;
		rmSync(distStaged, { force: true });
		copyFileSync(destination, distStaged);
		renameSync(distStaged, distDestination);
	}
	return destination;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		console.log(`build-rust-napi: ${buildRustNapi()}`);
	} catch (error) {
		console.error(error instanceof Error ? error.message : error);
		process.exit(1);
	}
}
