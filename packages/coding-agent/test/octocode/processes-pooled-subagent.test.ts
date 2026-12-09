import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { processSamples, type AgentDb } from "../../../db/src/api.ts";
import { openAgentDb } from "../../src/storage/database.ts";
import { registerProcesses } from "../../src/octocode/processes/register.ts";
import type { ProcessRow } from "../../src/octocode/processes/table.ts";
import { Subcommands } from "../../src/octocode/shared/commands.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

const startingTitle = process.title;
let agent: AgentDb;
let tableRows: ProcessRow[];

beforeEach(() => {
	agent = openAgentDb(path.join(tmp(), "processes-pooled-subagent.db"));
	tableRows = [];
});

afterEach(() => {
	agent.close();
	process.title = startingTitle;
	vi.useRealTimers();
});

const ctx = (id: string, mode = "tui") =>
	({ ...fakeCtx({ cwd: tmp(), hasUI: true, mode }), sessionManager: { getSessionId: () => id } }) as never;

describe("registerProcesses ownership for pooled in-process subagents", () => {
	it("titles the process, starts the sampler, and subscribes onMcpServersChange when ownsProcess is true", async () => {
		vi.useFakeTimers();
		const host = fakeHost();
		const table = vi.fn(async () => tableRows);
		const unsubscribe = vi.fn();
		const onMcpServersChange = vi.fn(() => unsubscribe);

		registerProcesses(host.api, {
			commands: new Subcommands(),
			isSubagent: false,
			env: {},
			ownsProcess: () => true,
			db: () => agent.db,
			table,
			jobPids: () => [],
			mcpPids: () => [],
			onMcpServersChange,
			intervalMs: 60_000,
		});

		await host.emit("session_start", { reason: "startup" }, ctx("eb93-75f9-01a1a2c5"));
		await vi.advanceTimersByTimeAsync(100);

		expect(process.title).toBe("octocode-agent-main-01a1a2c5");
		expect(table).toHaveBeenCalledTimes(1);
		expect(onMcpServersChange).toHaveBeenCalledTimes(1);
		const samples = processSamples.since(agent.db, 0);
		expect(samples).toHaveLength(1);
		expect(samples[0]).toMatchObject({
			pid: process.pid,
			role: "main",
			sessionId: "eb93-75f9-01a1a2c5",
			ended: false,
		});

		await host.emit("session_shutdown", {}, ctx("eb93-75f9-01a1a2c5"));
		expect(unsubscribe).toHaveBeenCalledTimes(1);
	});

	it("skips sampler and onMcpServersChange when ownsProcess is false so parent process_samples stay intact", async () => {
		vi.useFakeTimers();
		// Parent coordinator owns the OS process and records its sample.
		const parentHost = fakeHost();
		const parentTable = vi.fn(async () => tableRows);
		const parentOnMcp = vi.fn(() => vi.fn());
		registerProcesses(parentHost.api, {
			commands: new Subcommands(),
			isSubagent: false,
			env: {},
			ownsProcess: () => true,
			db: () => agent.db,
			table: parentTable,
			jobPids: () => [],
			mcpPids: () => [],
			onMcpServersChange: parentOnMcp,
			intervalMs: 60_000,
		});

		await parentHost.emit("session_start", { reason: "startup" }, ctx("parent-01a1a2c5"));
		await vi.advanceTimersByTimeAsync(1000);
		expect(process.title).toBe("octocode-agent-main-01a1a2c5");
		expect(processSamples.since(agent.db, 0)).toHaveLength(1);

		// Pooled in-process subagent shares the parent's OS process (ownsProcess: false).
		const childHost = fakeHost();
		const childTable = vi.fn(async () => tableRows);
		const childOnMcp = vi.fn(() => vi.fn());
		registerProcesses(childHost.api, {
			commands: new Subcommands(),
			isSubagent: true,
			env: {
				OCTOCODE_SUBAGENT: "1",
				OCTOCODE_AGENT_ID: "peppy-tide",
				OCTOCODE_AGENT_ROLE: "implementer",
			},
			ownsProcess: () => false,
			db: () => agent.db,
			table: childTable,
			jobPids: () => [],
			mcpPids: () => [],
			onMcpServersChange: childOnMcp,
			intervalMs: 60_000,
		});

		await childHost.emit("session_start", { reason: "startup" }, ctx("child-0c0c0c0c", "rpc"));
		await vi.advanceTimersByTimeAsync(1000);
		await childHost.emit("session_shutdown", {}, ctx("child-0c0c0c0c", "rpc"));
		await vi.advanceTimersByTimeAsync(1000);

		expect(process.title).toBe("octocode-agent-main-01a1a2c5");
		expect(childTable).not.toHaveBeenCalled();
		expect(childOnMcp).not.toHaveBeenCalled();

		const samples = processSamples.since(agent.db, 0);
		expect(samples).toHaveLength(1);
		expect(samples[0]).toMatchObject({
			pid: process.pid,
			role: "main",
			sessionId: "parent-01a1a2c5",
			agentId: null,
			ended: false,
		});

		await parentHost.emit("session_shutdown", {}, ctx("parent-01a1a2c5"));
	});
});
