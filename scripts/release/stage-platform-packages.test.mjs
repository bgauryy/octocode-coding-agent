import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
	discoverStagedPlatformPackages,
	RUST_TARGET_TO_PLATFORM,
	stagePlatformPackage,
	SUPPORTED_PLATFORMS,
} from "./stage-platform-packages.mjs";

function createRepoFixture(t, files = {}) {
	const root = mkdtempSync(join(tmpdir(), "octocode-stage-platform-test-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const baseFiles = {
		LICENSE: "MIT\n",
		"packages/coding-agent/package.json": JSON.stringify({
			name: "@octocodeai/octocode-agent",
			version: "1.3.0",
			license: "MIT",
			repository: { type: "git", url: "git+https://github.com/bgauryy/octocodecode.git" },
		}),
		...files,
	};
	for (const [relativePath, content] of Object.entries(baseFiles)) {
		const fullPath = join(root, relativePath);
		mkdirSync(dirname(fullPath), { recursive: true });
		writeFileSync(fullPath, content);
	}
	return root;
}

test("declares glibc constraints on Linux targets and maps all 6 Rust target triples", () => {
	assert.deepEqual(Object.keys(SUPPORTED_PLATFORMS), [
		"darwin-arm64",
		"darwin-x64",
		"linux-arm64",
		"linux-x64",
		"win32-arm64",
		"win32-x64",
	]);
	assert.deepEqual(SUPPORTED_PLATFORMS["linux-arm64"].libc, ["glibc"]);
	assert.deepEqual(SUPPORTED_PLATFORMS["linux-x64"].libc, ["glibc"]);
	assert.equal(SUPPORTED_PLATFORMS["darwin-arm64"].libc, undefined);
	assert.equal(SUPPORTED_PLATFORMS["win32-x64"].libc, undefined);
	assert.deepEqual(RUST_TARGET_TO_PLATFORM["aarch64-apple-darwin"], {
		key: "darwin-arm64",
		platform: "darwin",
		arch: "arm64",
	});
	assert.deepEqual(RUST_TARGET_TO_PLATFORM["x86_64-unknown-linux-gnu"], {
		key: "linux-x64",
		platform: "linux",
		arch: "x64",
	});
	assert.deepEqual(RUST_TARGET_TO_PLATFORM["aarch64-pc-windows-msvc"], {
		key: "win32-arm64",
		platform: "win32",
		arch: "arm64",
	});
});

test("stages Linux target from target/<triple>/release with glibc metadata and executable octocode-tui", (t) => {
	const root = createRepoFixture(t, {
		"target/x86_64-unknown-linux-gnu/release/octocode-tui": "#!/bin/sh\n",
		"target/x86_64-unknown-linux-gnu/release/octocode-core.node": "elf-addon",
	});
	const staged = stagePlatformPackage({ root, target: "x86_64-unknown-linux-gnu" });
	assert.equal(staged.name, "@octocodeai/octocode-agent-linux-x64");
	assert.equal(staged.version, "1.3.0");
	const manifest = JSON.parse(readFileSync(join(staged.directory, "package.json"), "utf8"));
	assert.deepEqual(manifest.os, ["linux"]);
	assert.deepEqual(manifest.cpu, ["x64"]);
	assert.deepEqual(manifest.libc, ["glibc"]);
	assert.deepEqual(manifest.files, ["bin", "octocode-core.node", "LICENSE", "README.md"]);
	if (process.platform !== "win32") {
		assert.notEqual(statSync(join(staged.directory, "bin", "octocode-tui")).mode & 0o111, 0);
	}
});

test("stages Windows target without requiring octocode-tui.exe and omits bin from files", (t) => {
	const root = createRepoFixture(t, {
		"target/x86_64-pc-windows-msvc/release/octocode-core.node": "pe-addon",
	});
	const staged = stagePlatformPackage({ root, target: "x86_64-pc-windows-msvc" });
	assert.equal(staged.name, "@octocodeai/octocode-agent-win32-x64");
	assert.equal(staged.binary, null);
	assert.equal(existsSync(join(staged.directory, "bin")), false);
	assert.equal(existsSync(join(staged.directory, "octocode-core.node")), true);
	const manifest = JSON.parse(readFileSync(join(staged.directory, "package.json"), "utf8"));
	assert.deepEqual(manifest.os, ["win32"]);
	assert.deepEqual(manifest.cpu, ["x64"]);
	assert.deepEqual(manifest.files, ["octocode-core.node", "LICENSE", "README.md"]);
});

test("requires octocode-tui on Unix targets and discovers valid vs stale staged packages", (t) => {
	const root = createRepoFixture(t, {
		"target/aarch64-apple-darwin/release/octocode-core.node": "macho-addon",
		"target/x86_64-pc-windows-msvc/release/octocode-core.node": "pe-addon",
	});
	assert.throws(() => stagePlatformPackage({ root, target: "aarch64-apple-darwin" }), /Missing Rust TUI binary/);
	writeFileSync(join(root, "target/aarch64-apple-darwin/release/octocode-tui"), "macho-tui");
	stagePlatformPackage({ root, target: "aarch64-apple-darwin" });
	const winStaged = stagePlatformPackage({ root, target: "x86_64-pc-windows-msvc" });

	const valid = discoverStagedPlatformPackages({ root, expectedVersion: "1.3.0" });
	assert.deepEqual(Object.keys(valid.staged).sort(), ["darwin-arm64", "win32-x64"]);
	assert.deepEqual(valid.mismatched, []);

	// Simulate a leftover stale version on one platform directory.
	const staleManifest = JSON.parse(readFileSync(join(winStaged.directory, "package.json"), "utf8"));
	staleManifest.version = "1.2.0";
	writeFileSync(join(winStaged.directory, "package.json"), JSON.stringify(staleManifest));
	const checked = discoverStagedPlatformPackages({ root, expectedVersion: "1.3.0" });
	assert.deepEqual(Object.keys(checked.staged), ["darwin-arm64"]);
	assert.equal(checked.mismatched.length, 1);
	assert.match(checked.mismatched[0], /does not match 1\.3\.0/);
});
