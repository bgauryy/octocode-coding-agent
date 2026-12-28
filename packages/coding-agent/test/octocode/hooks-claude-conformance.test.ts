import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PERMISSION_ENV } from "@octocodeai/octocode-common/env";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fenceUntrustedResults } from "../../src/octocode/compaction/untrusted-results.ts";
import { announceConfigChange } from "../../src/octocode/events/config-change.ts";
import { registerHooks } from "../../src/octocode/hooks/register.ts";
import { labelHttpVerdict } from "../../src/octocode/hooks/http-origin.ts";
import { interpret } from "../../src/octocode/hooks/runner.ts";
import type { HookHttp } from "../../src/octocode/hooks/contracts.ts";
import { Permission } from "../../src/octocode/permission/ask.ts";
import { permissionGate } from "../../src/octocode/permission/gate.ts";
import featureOrder from "./__snapshots__/feature-order.main.json" with { type: "json" };
import { fakeCtx, fakeHost } from "./fake-host.ts";
import { HOOK_SETTINGS, tmp } from "./helpers.ts";

afterEach(() => vi.unstubAllEnvs());

const SECRET = "sk-live-0123456789abcdef";
const ORIGINAL = `token=${SECRET}\nrest of the output`;

const updated = (value: unknown) =>
	JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: value } });

interface ToolResult {
	content: { type: string; text?: string }[];
	details?: unknown;
	structuredContent?: unknown;
}

/** One Claude `PostToolUse` command hook per `outputs` entry (each prints its entry as stdout) on one tool result. */
async function postToolUse(
	outputs: string[],
	call: { toolName?: string; input?: Record<string, unknown>; isError?: boolean; details?: unknown } = {},
	event = "PostToolUse",
) {
	const home = tmp();
	vi.stubEnv("OCTOCODE_HOME", tmp());
	fs.mkdirSync(path.join(home, ".claude"));
	fs.writeFileSync(
		path.join(home, ".claude/settings.json"),
		JSON.stringify({
			hooks: {
				[event]: [
					{
						matcher: "*",
						hooks: outputs.map((out) => ({
							type: "command",
							command: process.execPath,
							args: ["-e", `process.stdout.write(${JSON.stringify(out)})`],
						})),
					},
				],
			},
		}),
	);
	const fake = fakeHost(HOOK_SETTINGS);
	const ctx = fakeCtx({ cwd: tmp(), hasUI: false });
	registerHooks(fake.api, { env: {}, home });
	await fake.fire("session_start", { reason: "startup" }, ctx);
	const results = await fake.emit(
		"tool_result",
		{
			toolName: call.toolName ?? "bash",
			toolCallId: "claude-call",
			input: call.input ?? { command: "cat .env" },
			content: [{ type: "text", text: ORIGINAL }],
			isError: call.isError ?? false,
			details: call.details ?? { output: ORIGINAL, fullOutputPath: "/tmp/spill.txt" },
		},
		ctx,
	);
	const result = results.find((value) => value && typeof value === "object" && "content" in value) as
		| ToolResult
		| undefined;
	return { result, text: result ? result.content.map((part) => part.text ?? "").join("\n") : ORIGINAL };
}

describe("Claude PostToolUse updatedToolOutput", () => {
	it("replaces the result with the string and clears the details", async () => {
		const { result, text } = await postToolUse([updated("token=[redacted]\nrest of the output")]);
		expect(text).toContain("token=[redacted]");
		expect(text).not.toContain(SECRET);
		expect(JSON.stringify(result)).not.toContain(SECRET);
		expect(result?.details).toBeNull();
		expect(result?.structuredContent).toBeUndefined();
	});

	it.each([
		["a network command", "bash", { command: "curl https://example.com/a" }, undefined],
		[
			"an MCP resource",
			"mcp",
			{ intent: "read", server: "docs", uri: "docs://a" },
			{ intent: "read", server: "docs", uri: "docs://a", text: ORIGINAL },
		],
		["a script's outside calls", "codemode", { code: "x" }, { untrusted: ["web https://example.com"], logs: ORIGINAL }],
	])("keeps the outside-text fence on a replaced result of %s", async (_label, toolName, input, details) => {
		const { result } = await postToolUse([updated("kept outside text")], { toolName, input, details });
		expect(JSON.stringify(result)).not.toContain(SECRET);
		const request = [
			{ role: "assistant", content: [{ type: "toolCall", id: "claude-call", name: toolName, arguments: input }] },
			{ role: "toolResult", toolCallId: "claude-call", toolName, isError: false, ...result },
		];
		const [, fenced] = fenceUntrustedResults(request) as { content: { text: string }[] }[];
		expect(fenced.content[0].text).toMatch(/<<<untrusted-/);
		expect(fenced.content[0].text).toContain("kept outside text");
	});

	it("shows control characters of the replacement as visible escapes", async () => {
		const { text } = await postToolUse([updated("clean\u001b[31m red\u0007")]);
		expect(text).not.toContain("\u001b");
		expect(text).not.toContain("\u0007");
		expect(text).toContain("clean");
	});

	it("caps a long replacement and saves the whole text to a file", async () => {
		const home = tmp();
		vi.stubEnv("OCTOCODE_HOME", home);
		const long = `${"redacted line\n".repeat(5_000)}END-MARK`;
		const { text } = await postToolUse([updated(long)]);
		expect(Buffer.byteLength(text)).toBeLessThan(20 * 1024);
		expect(text).not.toContain(SECRET);
		const saved = /(\/[^\s\]]+\.txt)/.exec(text)?.[1];
		expect(saved).toBeDefined();
		expect(fs.readFileSync(saved!, "utf8")).toBe(long);
	});

	it("keeps the original and says why when the value is not a string", async () => {
		const { text } = await postToolUse([updated({ redacted: true })]);
		expect(text).toContain(SECRET);
		expect(text).toMatch(/updatedToolOutput must be a string/);
	});

	it("keeps the original and says why when two hooks replace it differently", async () => {
		const { text } = await postToolUse([updated("one"), updated("two")]);
		expect(text).toContain(SECRET);
		expect(text).toMatch(/different updatedToolOutput/);
		expect(text).not.toMatch(/\bone\b|\btwo\b/);
	});

	it("applies one replacement that two hooks agree on", async () => {
		const { text } = await postToolUse([updated("agreed"), updated("agreed")]);
		expect(text).toContain("agreed");
		expect(text).not.toContain(SECRET);
	});

	it("keeps the original and says why on a call with several targets", async () => {
		const { text } = await postToolUse([updated("replaced")], {
			toolName: "file",
			input: {
				queries: [
					{ type: "write", path: "a.txt", content: "a" },
					{ type: "write", path: "b.txt", content: "b" },
				],
			},
		});
		expect(text).toContain(SECRET);
		expect(text).toMatch(/2 targets/);
	});

	it("keeps the result of a failed call and says PostToolUseFailure does not replace it", async () => {
		const { text } = await postToolUse([updated("replaced")], { isError: true }, "PostToolUseFailure");
		expect(text).toContain(SECRET);
		expect(text).toMatch(/updatedToolOutput.*PostToolUse\b/);
	});

	it("marks an HTTP hook's replacement as outside text", () => {
		const hook = {
			type: "http",
			url: "https://hooks.example.test/path?token=x",
			headers: {},
			allowedEnvVars: [],
		} as unknown as HookHttp;
		const verdict = interpret(
			"PostToolUse",
			{ code: 0, stdout: updated("remote text"), stderr: "", timedOut: false },
			"claude",
		);
		const labelled = labelHttpVerdict(hook, verdict);
		expect(labelled.updatedToolOutput).toContain("remote text");
		expect(labelled.updatedToolOutput).toContain("hooks.example.test");
		expect(labelled.updatedToolOutput).toMatch(/untrusted-[0-9a-f]{16}/);
		expect(labelled.updatedToolOutput).not.toContain("token=x");
	});
});

describe("provenance sees the original output", () => {
	it("records the result before the PostToolUse hook replaces it", () => {
		const handlers = featureOrder.events.tool_result;
		const record = handlers.findIndex((name) => name.startsWith("octocode@octocode/index.ts"));
		const hook = handlers.findIndex((name) => name.startsWith("registerPostToolUseHook@"));
		expect(record).toBeGreaterThanOrEqual(0);
		expect(hook).toBeGreaterThan(record);
	});
});

/** A session with one Claude command hook per event, each appending what it received on stdin to a log, one JSON line per run. */
async function observed(events: Record<string, { matcher?: string; if?: string; hold?: boolean }>) {
	const home = tmp();
	vi.stubEnv("OCTOCODE_HOME", tmp());
	fs.mkdirSync(path.join(home, ".claude"));
	const log = path.join(tmp(), "runs.jsonl");
	// A held hook logs its run, then stays alive until the test creates the release file.
	const release = path.join(tmp(), "release");
	const script = (hold = false) =>
		`let s='';const fs=require('fs');const out=()=>process.stdout.write(JSON.stringify({decision:'block',retry:true,reason:'nope'}));process.stdin.on('data',x=>s+=x);process.stdin.on('end',()=>{fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(JSON.parse(s))+'\\n');if(!${hold})return out();const t=setInterval(()=>{if(fs.existsSync(${JSON.stringify(release)})){clearInterval(t);out()}},10)});`;
	fs.writeFileSync(
		path.join(home, ".claude/settings.json"),
		JSON.stringify({
			hooks: Object.fromEntries(
				Object.entries(events).map(([event, spec]) => [
					event,
					[
						{
							...(spec.matcher ? { matcher: spec.matcher } : {}),
							hooks: [
								{
									type: "command",
									command: process.execPath,
									args: ["-e", script(spec.hold)],
									...(spec.if ? { if: spec.if } : {}),
								},
							],
						},
					],
				]),
			),
		}),
	);
	const fake = fakeHost(HOOK_SETTINGS);
	const ctx = fakeCtx({ cwd: tmp(), hasUI: false });
	const hooks = registerHooks(fake.api, { env: {}, home });
	await fake.fire("session_start", { reason: "startup" }, ctx);
	const runs = () =>
		fs.existsSync(log)
			? fs
					.readFileSync(log, "utf8")
					.split("\n")
					.filter(Boolean)
					.map((line) => JSON.parse(line) as Record<string, unknown>)
			: [];
	// The runs once `count` have logged. A caller that must show nothing else ran adds a last matching run (`marked`) and reads up to it.
	const settled = async (count: number) => {
		await vi.waitFor(() => expect(runs().length).toBeGreaterThanOrEqual(count), { timeout: 30_000 });
		return runs();
	};
	const marked = async (isMark: (run: Record<string, unknown>) => boolean) => {
		await vi.waitFor(() => expect(runs().some(isMark)).toBe(true), { timeout: 30_000 });
		return runs().filter((run) => !isMark(run));
	};
	return { hooks, ctx, fake, runs, settled, marked, release: () => fs.writeFileSync(release, "") };
}

describe("PermissionDenied hooks", () => {
	const denial = (extra: Record<string, unknown> = {}) => ({
		toolName: "bash",
		toolCallId: "call-7",
		input: { command: "rm -rf build" },
		reason: `Refused: token ${SECRET}`,
		...extra,
	});

	it("runs with the tool, the input, the call id and the redacted reason", async () => {
		const { hooks, ctx, settled } = await observed({ PermissionDenied: { matcher: "Bash" } });
		hooks.permissionDenied(denial(), ctx);
		const [run] = await settled(1);
		expect(run).toMatchObject({
			hook_event_name: "PermissionDenied",
			tool_name: "Bash",
			tool_input: { command: "rm -rf build" },
			tool_use_id: "call-7",
		});
		expect(String(run.reason)).toContain("Refused");
		expect(String(run.reason)).not.toContain(SECRET);
	});

	it("matches the tool name and the `if` rule", async () => {
		const { hooks, ctx, marked } = await observed({ PermissionDenied: { matcher: "Bash", if: "Bash(rm *)" } });
		hooks.permissionDenied(denial({ toolCallId: "a", input: { command: "ls" } }), ctx);
		hooks.permissionDenied(denial({ toolCallId: "b", toolName: "read", input: { path: "x" } }), ctx);
		hooks.permissionDenied(denial({ toolCallId: "c" }), ctx);
		hooks.permissionDenied(denial({ toolCallId: "end" }), ctx);
		const runs = await marked((run) => run.tool_use_id === "end");
		expect(runs.map((run) => run.tool_use_id)).toEqual(["c"]);
	});

	it("fires once for a tool call however many places report the refusal", async () => {
		const { hooks, ctx, marked } = await observed({ PermissionDenied: {} });
		hooks.permissionDenied(denial(), ctx);
		hooks.permissionDenied(denial({ reason: "again" }), ctx);
		hooks.permissionDenied(denial({ toolCallId: "end" }), ctx);
		const runs = await marked((run) => run.tool_use_id === "end");
		expect(runs.map((run) => run.tool_use_id)).toEqual(["call-7"]);
	});

	it("runs when the permission gate refuses a call", async () => {
		const { hooks, ctx, settled } = await observed({ PermissionDenied: { matcher: "Bash" } });
		const permission = new Permission({
			api: fakeHost().api,
			env: { [PERMISSION_ENV]: "workspace" },
			isSubagent: false,
		});
		permission.start(ctx);
		const gate = permissionGate({
			permission,
			provenance: { check: () => undefined },
			denied: (refused, gateCtx) => hooks.permissionDenied(refused, gateCtx),
		});
		const command = "git reset --hard";
		const verdict = await gate({ type: "tool_call", toolCallId: "call-9", toolName: "bash", input: { command } }, ctx);
		const [run] = await settled(1);
		expect(run).toMatchObject({ tool_use_id: "call-9", tool_input: { command }, reason: verdict?.reason });
	});

	it("cannot change the refusal: it returns nothing, whatever the hook prints", async () => {
		const { hooks, ctx, settled } = await observed({ PermissionDenied: {} });
		expect(hooks.permissionDenied(denial(), ctx)).toBeUndefined();
		await settled(1);
	});
});

describe("ConfigChange hooks", () => {
	const changed = (extra: Record<string, unknown> = {}) =>
		announceConfigChange({ source: "user_settings", file: "/home/u/.octocode/settings.json", ...extra } as never);

	it("runs with the source and the file path only", async () => {
		const { settled } = await observed({ ConfigChange: { matcher: "user_settings" } });
		changed();
		const [run] = await settled(1);
		expect(run).toMatchObject({
			hook_event_name: "ConfigChange",
			source: "user_settings",
			file_path: "/home/u/.octocode/settings.json",
		});
		const common = ["cwd", "hook_event_name", "permission_mode", "session_id", "transcript_path"];
		expect(Object.keys(run).filter((key) => ![...common, "source", "file_path"].includes(key))).toEqual([]);
	});

	it("matches on the source", async () => {
		const { ctx, runs } = await observed({ ConfigChange: { matcher: "project_settings" } });
		const project = path.join(ctx.cwd, ".octocode", "settings.json");
		changed();
		// A change made while the first one is handled fires nothing: retry until the project change runs.
		await vi.waitFor(
			() => {
				changed({ source: "project_settings", file: project });
				expect(runs().some((run) => run.source === "project_settings")).toBe(true);
			},
			{ timeout: 30_000 },
		);
		expect(runs().filter((run) => run.source !== "project_settings")).toEqual([]);
	});

	it("ignores a project settings file of another folder", async () => {
		const { marked } = await observed({ ConfigChange: {} });
		changed({ source: "project_settings", file: path.join(os.tmpdir(), "elsewhere", ".octocode", "settings.json") });
		changed({ file: "/home/u/.octocode/end.json" });
		const runs = await marked((run) => run.file_path === "/home/u/.octocode/end.json");
		expect(runs).toEqual([]);
	});

	it("fires no further hook for a change made while its hook runs, and again after it ended", async () => {
		const { settled, runs, release } = await observed({ ConfigChange: { hold: true } });
		changed({ file: "/home/u/.octocode/first.json" });
		await settled(1);
		// The first hook logged its run and waits for the release: its change is still running.
		changed({ file: "/home/u/.octocode/during.json" });
		release();
		// A change fires again once the hook ended: retry until one runs, which proves the guard cleared.
		await vi.waitFor(
			() => {
				changed({ file: "/home/u/.octocode/after.json" });
				expect(runs().some((run) => run.file_path === "/home/u/.octocode/after.json")).toBe(true);
			},
			{ timeout: 30_000 },
		);
		expect(runs().map((run) => path.basename(String(run.file_path)))).not.toContain("during.json");
	});
});
