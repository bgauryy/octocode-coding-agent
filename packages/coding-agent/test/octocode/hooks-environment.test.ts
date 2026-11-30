import fs from "node:fs";
import path from "node:path";
import { findOnPath } from "@octocodeai/octocode-common/find-on-path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../../src/config.ts";
import type { HookCommand } from "../../src/octocode/hooks/contracts.ts";
import { runHook } from "../../src/octocode/hooks/runner.ts";
import { setOptInSandboxSession } from "../../src/octocode/permission/sandbox/opt-in.ts";
import { setShellKeepsProviderKeys } from "../../src/utils/shell.ts";
import { tmp } from "./helpers.ts";

/**
 * The environment a command hook process starts with, read from the variable names it prints (never the values): the
 * provider credentials a shell command does not get are not handed to a hook either.
 */

/** Where the sandbox runs for real: macOS, or Linux with bubblewrap installed; other hosts skip that test. */
const sandboxHost =
	process.platform === "darwin" || (process.platform === "linux" && findOnPath("bwrap") !== undefined);

/** A built-in provider's API key, Bedrock's bearer token and OpenAI's header variable: provider credentials all. */
const PLANTED = ["ANTHROPIC_API_KEY", "AWS_BEARER_TOKEN_BEDROCK", "OPENAI_CUSTOM_HEADERS"];

let workspace = "";
beforeEach(() => {
	workspace = fs.realpathSync(tmp());
	vi.stubEnv(ENV_AGENT_DIR, fs.realpathSync(tmp()));
	for (const name of PLANTED) vi.stubEnv(name, `synthetic-${name.toLowerCase()}`);
	vi.stubEnv("HOOK_ENV_UNRELATED", "kept");
	setOptInSandboxSession(() => "workspace", undefined);
});
afterEach(() => {
	setShellKeepsProviderKeys(false);
	vi.unstubAllEnvs();
});

/** A hook that prints the names of the variables it received, one per line. */
const printsNames = (extra: Partial<HookCommand> = {}): HookCommand => ({
	command: "env | cut -d= -f1",
	timeoutMs: 20_000,
	source: "fixture",
	...extra,
});

async function namesSeen(hook: HookCommand, env: NodeJS.ProcessEnv = {}): Promise<Set<string>> {
	const run = await runHook(hook, {}, workspace, env);
	expect(run.code).toBe(0);
	return new Set(run.stdout.split("\n").filter(Boolean));
}

describe("a command hook's environment", () => {
	it("has no provider credentials, and keeps the hook's own variables and the user's others", async () => {
		const names = await namesSeen(printsNames(), { CLAUDE_PROJECT_DIR: workspace });
		for (const name of PLANTED) expect(names.has(name), name).toBe(false);
		expect(names.has("CLAUDE_PROJECT_DIR")).toBe(true);
		expect(names.has("HOOK_ENV_UNRELATED")).toBe(true);
		expect(names.has("PATH")).toBe(true);
	});

	it("has none in a plugin's hook, which still gets its plugin variables", async () => {
		const plugin = { id: "fixture-plugin", root: workspace, data: path.join(workspace, "data") };
		const names = await namesSeen(printsNames({ plugin }));
		for (const name of PLANTED) expect(names.has(name), name).toBe(false);
		expect(names.has("CLAUDE_PLUGIN_ROOT")).toBe(true);
		expect(names.has("CLAUDE_PLUGIN_DATA")).toBe(true);
	});

	it.runIf(sandboxHost)("has none in a `sandbox: true` hook (needs macOS, or Linux with bwrap)", async () => {
		const names = await namesSeen(printsNames({ sandbox: true }));
		for (const name of PLANTED) expect(names.has(name), name).toBe(false);
		expect(names.has("HOOK_ENV_UNRELATED")).toBe(true);
	});

	it("keeps them with bash.inheritProviderKeys, as shell commands do", async () => {
		setShellKeepsProviderKeys(true);
		const names = await namesSeen(printsNames());
		for (const name of PLANTED) expect(names.has(name), name).toBe(true);
	});
});
