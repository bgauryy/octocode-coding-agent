#!/usr/bin/env node
// Builds the in-process napi addon and stages it as target/[<triple>/]release/octocode-core.node.
// `buildRustNapi()` is shared with `build-rust.mjs`; run directly it is `yarn build:rust-napi [--target <triple>]`.
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { checkGateTables } from "./check-gate-tables.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const libraryByPlatform = {
	darwin: "liboctocode_core_napi.dylib",
	linux: "liboctocode_core_napi.so",
	win32: "octocode_core_napi.dll",
};

export function resolveRustBuildTarget(target) {
	if (!target) {
		return {
			target: undefined,
			platform: process.platform,
			arch: process.arch,
			releaseSubpath: ["release"],
		};
	}
	const platform = target.includes("apple-darwin")
		? "darwin"
		: target.includes("windows")
			? "win32"
			: target.includes("linux")
				? "linux"
				: undefined;
	const arch = target.startsWith("aarch64-") ? "arm64" : target.startsWith("x86_64-") ? "x64" : undefined;
	if (!platform || !arch) {
		throw new Error(`build-rust-napi: unsupported Rust target triple ${target}`);
	}
	return {
		target,
		platform,
		arch,
		releaseSubpath: [target, "release"],
	};
}

function atomicCopy(source, destination, executable = false, targetPlatform = process.platform) {
	const staged = `${destination}.tmp-${process.pid}`;
	rmSync(staged, { force: true });
	copyFileSync(source, staged);
	if (executable && targetPlatform !== "win32") chmodSync(staged, 0o755);
	renameSync(staged, destination);
}

/**
 * Mirrors built Rust release binaries (`octocode-tui`, `octocode-core.node`) into `packages/coding-agent/dist/native/rust`
 * using atomic renames so parallel consumers never observe partial files.
 */
export function stageRustToDist(root = repoRoot, { target } = {}) {
	const resolved = resolveRustBuildTarget(target);
	const releaseDir = path.join(root, "target", ...resolved.releaseSubpath);
	const tuiName = `octocode-tui${resolved.platform === "win32" ? ".exe" : ""}`;
	const tuiPath = path.join(releaseDir, tuiName);
	const addonPath = path.join(releaseDir, "octocode-core.node");
	if (!existsSync(tuiPath) && !existsSync(addonPath)) return;
	const distRustDir = path.join(
		root,
		"packages",
		"coding-agent",
		"dist",
		"native",
		"rust",
		`${resolved.platform}-${resolved.arch}`,
	);
	mkdirSync(distRustDir, { recursive: true });
	if (existsSync(tuiPath)) atomicCopy(tuiPath, path.join(distRustDir, tuiName), true, resolved.platform);
	if (existsSync(addonPath))
		atomicCopy(addonPath, path.join(distRustDir, "octocode-core.node"), false, resolved.platform);
}

/** Build the addon and stage it; returns the staged path. Throws with a clear message on failure. */
export function buildRustNapi({ cargoBuild = true, target, root = repoRoot } = {}) {
	const resolved = resolveRustBuildTarget(target);
	const library = libraryByPlatform[resolved.platform];
	if (!library) throw new Error(`build-rust-napi: unsupported platform ${resolved.platform}`);
	if (cargoBuild) {
		// The addon embeds the permission rule tables: never build it over stale ones.
		checkGateTables();
		const cargoArgs = ["build", "--release", ...(target ? ["--target", target] : []), "-p", "octocode-core-napi"];
		const build = spawnSync("cargo", cargoArgs, {
			cwd: root,
			stdio: "inherit",
		});
		if (build.error?.code === "ENOENT") {
			throw new Error("build-rust-napi: cargo not found on PATH; install Rust (https://rustup.rs)");
		}
		if (build.status !== 0) throw new Error("build-rust-napi: cargo build failed");
	}
	const releaseDir = path.join(root, "target", ...resolved.releaseSubpath);
	const source = path.join(releaseDir, library);
	if (!existsSync(source)) throw new Error(`build-rust-napi: missing build output ${source}`);
	const destination = path.join(releaseDir, "octocode-core.node");
	const staged = `${destination}.tmp-${process.pid}`;
	rmSync(staged, { force: true });
	copyFileSync(source, staged);
	if (resolved.platform === "darwin" && process.platform === "darwin") {
		const signed = spawnSync("codesign", ["--force", "-s", "-", staged], { stdio: "inherit" });
		if (signed.status !== 0) {
			rmSync(staged, { force: true });
			throw new Error("build-rust-napi: codesign failed");
		}
	}
	renameSync(staged, destination);
	if (process.env.OCTOCODE_SKIP_DIST_RUST_STAGE !== "1") {
		const distRustDir = path.join(
			root,
			"packages",
			"coding-agent",
			"dist",
			"native",
			"rust",
			`${resolved.platform}-${resolved.arch}`,
		);
		if (existsSync(distRustDir)) {
			atomicCopy(destination, path.join(distRustDir, "octocode-core.node"), false, resolved.platform);
		}
	}
	return destination;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		const { values } = parseArgs({
			options: {
				target: { type: "string" },
			},
		});
		console.log(`build-rust-napi: ${buildRustNapi({ target: values.target })}`);
	} catch (error) {
		console.error(error instanceof Error ? error.message : error);
		process.exit(1);
	}
}
