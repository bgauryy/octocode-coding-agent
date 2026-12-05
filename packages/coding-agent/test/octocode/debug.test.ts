import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { debugEnabled } from "../../src/octocode/debug/flag.ts";
import { ReflectLog } from "../../src/octocode/debug/reflect.ts";
import { reflectFile, registerDebugRun } from "../../src/octocode/debug/register.ts";
import { prewarmWatchOf } from "../../src/octocode/monitor/attention/prewarm.ts";
import { monitorLedgerOf } from "../../src/octocode/monitor/ledger.ts";
import { registerMonitor } from "../../src/octocode/monitor/register.ts";
import { asSetup } from "./fake-host.ts";

let cwd: string;
beforeEach(() => {
	cwd = fs.mkdtempSync(path.join(os.tmpdir(), "octocode-debug-"));
});
afterEach(() => fs.rmSync(cwd, { recursive: true, force: true }));

/** A session with the monitor registered under `env`; `emit` runs every handler of an event like the runner does. */
function session(env: NodeJS.ProcessEnv, isSubagent = false) {
	const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
	const api = asSetup({
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) =>
			handlers.set(event, [...(handlers.get(event) ?? []), handler]),
		getSettings: () => ({ monitor: { enabled: false } }),
		appendEntry: () => undefined,
	}) as never;
	const notes: string[] = [];
	let id = "sid-1";
	const ctx = {
		cwd,
		hasUI: true,
		sessionManager: { getSessionId: () => id },
		ui: { notify: (text: string) => notes.push(text) },
	} as never;
	const emit = async (type: string, event: Record<string, unknown> = {}) => {
		for (const handler of handlers.get(type) ?? []) await handler({ type, ...event }, ctx);
	};
	registerMonitor(api, { isSubagent, jobs: () => [] });
	registerDebugRun(api, { isSubagent, env });
	return {
		api,
		emit,
		notes,
		newSession: (next: string) => {
			id = next;
		},
		/** The `before_agent_start` sections after every handler ran. */
		sections: async () => {
			const sections: Record<string, string> = {};
			await emit("before_agent_start", { systemPromptOptions: { sections } });
			return sections;
		},
	};
}

const log = () => reflectFile(cwd);
const read = () => fs.readFileSync(log(), "utf8");
const entries = () => read().match(/^## /gm)?.length ?? 0;

/** Every kind of event debug mode logs, once each. */
async function raiseEverything(s: ReturnType<typeof session>) {
	await s.emit("session_start");
	prewarmWatchOf(s.api).start((text) => void s.emit("ui_notice", { message: text, level: "warning" }));
	prewarmWatchOf(s.api).wasted("failed", "429 rate_limit_error: Number of request tokens has exceeded your limit");
	await new Promise((resolve) => setImmediate(resolve));
	await s.emit("ui_notice", { message: "Saved.", level: "info" });
	await s.emit("tool_execution_end", {
		toolCallId: "c1",
		toolName: "bash",
		isError: true,
		result: { content: [{ type: "text", text: "ENOENT: no such file or directory, open 'x'" }] },
	});
	await s.emit("tool_execution_end", { toolCallId: "c2", toolName: "bash", isError: false, result: { content: [] } });
}

describe("debug flag", () => {
	it("reads DEBUG or OCTOCODE_DEBUG, and ignores debug-package patterns", () => {
		expect(debugEnabled({ DEBUG: "true" })).toBe(true);
		expect(debugEnabled({ OCTOCODE_DEBUG: "1" })).toBe(true);
		expect(debugEnabled({})).toBe(false);
		expect(debugEnabled({ DEBUG: "express:*" })).toBe(false);
		expect(debugEnabled({ DEBUG: "0" })).toBe(false);
	});
});

describe("debug mode off", () => {
	it("adds no prompt section and writes nothing", async () => {
		const s = session({});
		expect(await s.sections()).toEqual({});
		await raiseEverything(s);
		expect(fs.existsSync(log())).toBe(false);
		expect(fs.existsSync(path.join(cwd, ".octocode"))).toBe(false);
	});
});

describe("debug mode on", () => {
	it("adds the debug section to the main session's prompt only", async () => {
		const main = await session({ DEBUG: "true" }).sections();
		expect(Object.keys(main)).toEqual(["debug"]);
		expect(main.debug).toContain(log());
		expect(await session({ DEBUG: "true" }, true).sections()).toEqual({});
	});

	it("logs warnings, tool failures and monitor findings with evidence, cause and fix; skips info and successes", async () => {
		const s = session({ DEBUG: "true" });
		await raiseEverything(s);
		const text = read();
		expect(entries()).toBe(3);
		expect(text).toMatch(/^## \S+ · warning · monitor\n- Message: compaction-prewarm: failed\n/m);
		expect(text).toMatch(
			/^## \S+ · warning · notice\n- Message: The early compaction summary failed; the compaction will request its own\.\n- Source: notice, session sid-1\n- Evidence: 429 rate_limit_error/m,
		);
		expect(text).toMatch(/^## \S+ · error · tool\n- Message: bash failed: ENOENT/m);
		expect(text.match(/^- Probable cause: \S/gm)).toHaveLength(3);
		expect(text.match(/^- How to fix: \S/gm)).toHaveLength(3);
		expect(text).not.toContain("Saved.");
	});

	it("records harness faults, not a command's own result or a monitor check-in", async () => {
		const s = session({ DEBUG: "true" });
		await s.emit("session_start");
		const bash = (id: string, text: string) =>
			s.emit("tool_execution_end", {
				toolCallId: id,
				toolName: "bash",
				isError: true,
				result: { content: [{ type: "text", text }] },
			});
		await bash("b1", "[exit 1 · 0.1s] no match");
		await bash("b2", "[timed out after 30s] sleep");
		await bash("b3", "[aborted] cmd");
		expect(fs.existsSync(log())).toBe(false);
		await bash("b4", "Refused: cannot check this write");
		expect(entries()).toBe(1);
	});

	it("skips periodic check-in alerts but keeps fault alerts", async () => {
		const s = session({ DEBUG: "true" });
		await s.emit("session_start");
		const ledger = monitorLedgerOf(s.api);
		ledger.record({ rule: "check-in", subject: "agent a", value: 301, threshold: 300 }, true);
		ledger.record({ rule: "check-in", subject: "agent b", value: 302, threshold: 300 }, true);
		expect(fs.existsSync(log())).toBe(false);
		ledger.record({ rule: "stuck", subject: "agent a", value: 9, threshold: 5 }, true);
		expect(entries()).toBe(1);
	});

	it("dedupes per session and logs again in a new one", async () => {
		const s = session({ DEBUG: "true" });
		await raiseEverything(s);
		await raiseEverything(s);
		expect(entries()).toBe(3);
		s.newSession("sid-2");
		await raiseEverything(s);
		expect(entries()).toBe(6);
	});
});

describe("ReflectLog", () => {
	it("keeps the file under its bound by dropping the oldest entries", () => {
		const file = path.join(cwd, "REFLECT.md");
		const reflect = new ReflectLog(file, { maxBytes: 4_000 });
		for (let index = 0; index < 50; index++)
			reflect.append({ kind: "notice", level: "warning", message: `notice ${index}`, source: "test" });
		const text = fs.readFileSync(file, "utf8");
		expect(Buffer.byteLength(text)).toBeLessThanOrEqual(4_000);
		expect(text).toContain("notice 49");
		expect(text).not.toContain("notice 0\n");
		expect(text.startsWith("## ")).toBe(true);
	});
});
