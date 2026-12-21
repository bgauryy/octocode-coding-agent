import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { platformPackageName, resolveNativeBinary } from "../src/cli/native-handover.ts";
import { resolveRustCoreAddonPath, RUST_CORE_ADDON_ENV } from "../src/core/rust-core/napi-bridge.ts";
import { subagentProcessEnv } from "../src/octocode/subagents/process/env.ts";

const tempDirs: string[] = [];

function makeTree(files: Record<string, string>): string {
	const root = mkdtempSync(join(tmpdir(), "octocode-native-res-"));
	tempDirs.push(root);
	for (const [rel, body] of Object.entries(files)) {
		const full = join(root, rel);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, body);
	}
	return root;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("native Rust binary and addon resolution", () => {
	it("loads workspace source when the launcher restarts the TypeScript entry without --import", () => {
		const entry = new URL("../src/cli.ts", import.meta.url).href;
		const home = makeTree({});
		const script = `import { registerHooks } from "node:module";
			const loaded = [];
			registerHooks({ load(url, context, next) {
				if (url.includes("/packages/common/")) loaded.push(url);
				return next(url, context);
			} });
			await import(${JSON.stringify(entry)});
			process.stderr.write(JSON.stringify(loaded));`;
		const result = spawnSync(process.execPath, ["--input-type=module", "-e", script, "--", entry, "--version"], {
			cwd: home,
			env: { ...process.env, OCTOCODE_HOME: home, OCTOCODE_NATIVE_LAUNCHER: "1" },
			encoding: "utf8",
			timeout: 60_000,
		});
		expect(result.status, result.stderr).toBe(0);
		expect(result.stderr).toContain("/packages/common/src/paths.ts");
		expect(result.stderr).not.toContain("/packages/common/dist/");
	});

	it("computes the platform optionalDependency package name", () => {
		expect(platformPackageName("darwin", "arm64")).toBe("@octocodeai/octocode-agent-darwin-arm64");
		expect(platformPackageName("linux", "x64")).toBe("@octocodeai/octocode-agent-linux-x64");
	});

	it("resolves octocode-tui via env override, platform package, packaged dist, and cargo checkout", () => {
		const root = makeTree({
			"override/octocode-tui": "",
			"nm/@octocodeai/octocode-agent/dist/bundle/cli.js": "",
			"nm/@octocodeai/octocode-agent-darwin-arm64/bin/octocode-tui": "",
			"standalone/dist/bundle/cli.js": "",
			"standalone/dist/native/rust/darwin-arm64/octocode-tui": "",
			"repo/packages/coding-agent/dist/bundle/cli.js": "",
			"repo/target/release/octocode-tui": "",
		});

		expect(
			resolveNativeBinary(
				join(root, "repo/packages/coding-agent/dist/bundle/cli.js"),
				{ OCTOCODE_RUST_TUI_BIN: join(root, "override/octocode-tui") },
				"darwin",
				"arm64",
			),
		).toBe(join(root, "override/octocode-tui"));

		expect(
			resolveNativeBinary(join(root, "nm/@octocodeai/octocode-agent/dist/bundle/cli.js"), {}, "darwin", "arm64"),
		).toBe(join(root, "nm/@octocodeai/octocode-agent-darwin-arm64/bin/octocode-tui"));

		expect(resolveNativeBinary(join(root, "standalone/dist/bundle/cli.js"), {}, "darwin", "arm64")).toBe(
			join(root, "standalone/dist/native/rust/darwin-arm64/octocode-tui"),
		);

		expect(
			resolveNativeBinary(join(root, "repo/packages/coding-agent/dist/bundle/cli.js"), {}, "darwin", "arm64"),
		).toBe(join(root, "repo/target/release/octocode-tui"));
	});

	it("resolves octocode-core.node via env override, packaged dist, platform package, and cargo checkout", () => {
		const root = makeTree({
			"override/octocode-core.node": "",
			"standalone/dist/native/rust/linux-x64/octocode-core.node": "",
			"nm/@octocodeai/octocode-agent/package.json": "{}",
			"nm/@octocodeai/octocode-agent-linux-x64/octocode-core.node": "",
			"repo/packages/coding-agent/package.json": "{}",
			"repo/target/release/octocode-core.node": "",
		});

		expect(
			resolveRustCoreAddonPath(
				join(root, "repo/packages/coding-agent"),
				{ OCTOCODE_RUST_CORE_ADDON: join(root, "override/octocode-core.node") },
				"linux",
				"x64",
			),
		).toBe(join(root, "override/octocode-core.node"));

		expect(resolveRustCoreAddonPath(join(root, "standalone"), {}, "linux", "x64")).toBe(
			join(root, "standalone/dist/native/rust/linux-x64/octocode-core.node"),
		);

		expect(resolveRustCoreAddonPath(join(root, "nm/@octocodeai/octocode-agent"), {}, "linux", "x64")).toBe(
			join(root, "nm/@octocodeai/octocode-agent-linux-x64/octocode-core.node"),
		);

		expect(resolveRustCoreAddonPath(join(root, "repo/packages/coding-agent"), {}, "linux", "x64")).toBe(
			join(root, "repo/target/release/octocode-core.node"),
		);
	});

	it("falls back to the main checkout's octocode-core.node from a linked git worktree", () => {
		const root = makeTree({
			"main/.git/worktrees/child-1/commondir": "../..\n",
			"main/target/release/octocode-core.node": "",
			"worktrees/child-1/packages/coding-agent/package.json": "{}",
			"main-dist/.git/worktrees/child-2/HEAD": "ref: refs/heads/main\n",
			"main-dist/packages/coding-agent/dist/native/rust/darwin-arm64/octocode-core.node": "",
			"worktrees/child-2/packages/coding-agent/package.json": "{}",
		});
		writeFileSync(join(root, "worktrees/child-1/.git"), `gitdir: ${join(root, "main/.git/worktrees/child-1")}\n`);
		writeFileSync(join(root, "worktrees/child-2/.git"), `gitdir: ${join(root, "main-dist/.git/worktrees/child-2")}\n`);

		expect(resolveRustCoreAddonPath(join(root, "worktrees/child-1/packages/coding-agent"), {}, "darwin", "arm64")).toBe(
			join(root, "main/target/release/octocode-core.node"),
		);

		expect(resolveRustCoreAddonPath(join(root, "worktrees/child-2/packages/coding-agent"), {}, "darwin", "arm64")).toBe(
			join(root, "main-dist/packages/coding-agent/dist/native/rust/darwin-arm64/octocode-core.node"),
		);
	});

	it("propagates OCTOCODE_RUST_CORE_ADDON in subagentProcessEnv", () => {
		const explicit = "/custom/octocode-core.node";
		expect(subagentProcessEnv(undefined, { [RUST_CORE_ADDON_ENV]: explicit })[RUST_CORE_ADDON_ENV]).toBe(explicit);
		const resolved = resolveRustCoreAddonPath();
		expect(subagentProcessEnv(undefined, {})[RUST_CORE_ADDON_ENV]).toBe(resolved);
	});
});
