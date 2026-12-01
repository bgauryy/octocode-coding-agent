#!/usr/bin/env node
// Builds the in-process napi addon and stages it as target/release/octocode-core.node.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const libraryByPlatform = {
	darwin: "liboctocode_core_napi.dylib",
	linux: "liboctocode_core_napi.so",
	win32: "octocode_core_napi.dll",
};

const library = libraryByPlatform[process.platform];
if (!library) {
	console.error(`build-rust-napi: unsupported platform ${process.platform}`);
	process.exit(1);
}

const build = spawnSync("cargo", ["build", "--release", "-p", "octocode-core-napi"], {
	cwd: repoRoot,
	stdio: "inherit",
});
if (build.status !== 0) {
	console.error("build-rust-napi: cargo build failed");
	process.exit(build.status ?? 1);
}

const releaseDir = path.join(repoRoot, "target", "release");
const source = path.join(releaseDir, library);
if (!existsSync(source)) {
	console.error(`build-rust-napi: missing build output ${source}`);
	process.exit(1);
}
const destination = path.join(releaseDir, "octocode-core.node");
const staged = `${destination}.tmp-${process.pid}`;
rmSync(staged, { force: true });
copyFileSync(source, staged);
if (process.platform === "darwin") {
	const signed = spawnSync("codesign", ["--force", "-s", "-", staged], { stdio: "inherit" });
	if (signed.status !== 0) {
		rmSync(staged, { force: true });
		console.error("build-rust-napi: codesign failed");
		process.exit(signed.status ?? 1);
	}
}
renameSync(staged, destination);
console.log(`build-rust-napi: ${destination}`);
