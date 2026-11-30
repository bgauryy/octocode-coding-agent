import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import octocode from "../../src/octocode/index.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";
import { approveFixtureHooks } from "./guard-helpers.ts";
import { HOOK_SETTINGS, tmp } from "./helpers.ts";

/**
 * A PreToolUse hook that answers "ask" is a request for a person's yes. Asserted on what happens to the call in each
 * permission mode when nobody can answer: the composed extension, a real hook process, the real permission gate.
 */
let saved: NodeJS.ProcessEnv;
beforeEach(() => {
	saved = { ...process.env };
	process.env.OCTOCODE_HOME = tmp();
	delete process.env.OCTOCODE_SUBAGENT;
	vi.spyOn(os, "homedir").mockReturnValue(tmp());
});
afterEach(() => {
	vi.restoreAllMocks();
	process.env = saved;
});

async function callWithAskingHook(mode: string) {
	process.env.OCTOCODE_PERMISSION = mode;
	const cwd = tmp();
	fs.mkdirSync(path.join(cwd, ".git"));
	fs.mkdirSync(path.join(cwd, ".claude"));
	const script = path.join(cwd, "ask.cjs");
	fs.writeFileSync(
		script,
		'console.log(JSON.stringify({hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"ask",permissionDecisionReason:"needs a human"}}));',
	);
	fs.writeFileSync(
		path.join(cwd, ".claude/settings.json"),
		JSON.stringify({
			hooks: {
				PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `${process.execPath} ${script}` }] }],
			},
		}),
	);
	approveFixtureHooks(cwd);
	const fake = fakeHost(HOOK_SETTINGS);
	Object.assign(fake.api.session, { getName: () => undefined });
	await octocode(fake.api);
	// Headless: there is no one to answer a question.
	const ctx = Object.assign(fakeCtx({ cwd, hasUI: false, mode: "rpc" }), { isProjectTrusted: () => true });
	await fake.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
	const results = await fake.emit(
		"tool_call",
		{ type: "tool_call", toolCallId: "asked", toolName: "bash", input: { command: "ls", reason: "List the folder" } },
		ctx,
	);
	return results.some((result) => (result as { block?: boolean } | undefined)?.block === true);
}

describe("a PreToolUse hook that asks, with nobody to answer", () => {
	it.each(["manual", "workspace", "full"])("blocks the call in %s mode", async (mode) => {
		expect(await callWithAskingHook(mode)).toBe(true);
	});
});
