/**
 * What the application stream tells a terminal beyond the transcript: how a run ended, how far a compaction has come,
 * which model rows a picker marks and where a new chat starts, and a tree label written through the port.
 */

import type { ApplicationEvent, ApplicationFrame, ApplicationSnapshot } from "@octocodeai/octocode-contracts";
import { describe, expect, it } from "vitest";
import type { AgentSession, AgentSessionEvent } from "../src/core/agent-session.ts";
import { getApplicationPort } from "../src/core/application/index.ts";
import { applicationModels, startupModel } from "../src/core/application/service/model.ts";
import { SessionManager } from "../src/core/session-manager.ts";

function fauxSession(sessionManager?: SessionManager) {
	let listener: ((event: AgentSessionEvent) => void) | undefined;
	const session = {
		sessionId: "session-1",
		messages: [],
		isStreaming: false,
		...(sessionManager ? { sessionManager } : {}),
		subscribe(fn: typeof listener) {
			listener = fn;
			return () => {
				listener = undefined;
			};
		},
		async prompt() {},
		async abort() {},
		clearQueue: () => ({ steering: [] as string[], followUp: [] as string[] }),
	} as unknown as AgentSession;
	return { session, emit: (event: unknown) => listener?.(event as AgentSessionEvent) };
}

/** The events a connection receives while `drive` runs, and a snapshot taken after it. */
async function stream(drive: (emit: (event: unknown) => void) => void) {
	const faux = fauxSession();
	const service = getApplicationPort(faux.session);
	const connection = service.connect({ sessionId: "session-1" });
	const frames: ApplicationFrame[] = [];
	const reading = (async () => {
		for await (const frame of connection) frames.push(frame);
	})();
	await new Promise((resolve) => setTimeout(resolve, 5));
	drive(faux.emit);
	await new Promise((resolve) => setTimeout(resolve, 10));
	connection.close();
	await reading;
	const after = service.connect({ sessionId: "session-1" });
	const first = (await after[Symbol.asyncIterator]().next()).value as ApplicationFrame;
	after.close();
	service.dispose();
	const events = frames.flatMap((frame): ApplicationEvent[] => (frame.type === "event" ? [frame.event] : []));
	const snapshot = first.type === "snapshot" ? first.snapshot : undefined;
	return { events, snapshot: snapshot as ApplicationSnapshot };
}

const settledWith = (outcome: object): unknown => ({
	type: "agent_settled",
	aborted: false,
	outcome: { usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }, ...outcome },
});

describe("terminal facts on the application stream", () => {
	it("says how a settled run ended: a cut-off run's reason and a warning about a run that produced its result", async () => {
		const { events } = await stream((emit) => {
			emit({ type: "agent_start" });
			emit(settledWith({ status: "truncated", stopReason: "length", errorMessage: "Cut off twice" }));
			emit({ type: "agent_start" });
			emit(settledWith({ status: "completed", warning: "x".repeat(5000) }));
		});
		const settled = events.filter((event) => event.type === "run.settled");
		expect(settled.map((event) => event.outcome?.status)).toEqual(["truncated", "completed"]);
		expect(settled[0]?.outcome?.errorMessage).toBe("Cut off twice");
		// Bounded as the contract says; usage and stop reason stay on the host.
		expect(settled[1]?.outcome?.warning).toHaveLength(1000);
		expect(Object.keys(settled[0]?.outcome ?? {}).sort()).toEqual(["errorMessage", "status"]);
	});

	it("sends a compaction's reason and progress with the status, keeps them in the snapshot and drops them at its end", async () => {
		const progress = { type: "compaction_progress", reason: "overflow", elapsedMs: 65_000, receivedChars: 8000 };
		const running = await stream((emit) => {
			emit({ type: "compaction_start", reason: "overflow" });
			emit(progress);
		});
		const statuses = running.events.filter((event) => event.type === "session.status");
		expect(statuses.map((event) => event.compaction)).toEqual([
			{ reason: "overflow" },
			{ reason: "overflow", elapsedMs: 65_000, receivedChars: 8000 },
		]);
		expect(running.snapshot.status).toBe("compacting");
		expect(running.snapshot.statusCompaction).toEqual({ reason: "overflow", elapsedMs: 65_000, receivedChars: 8000 });

		const ended = await stream((emit) => {
			emit({ type: "compaction_start", reason: "manual" });
			emit({ type: "compaction_end", reason: "manual", result: undefined, aborted: true, willRetry: false });
		});
		expect(ended.events.filter((event) => event.type === "session.status").at(-1)).toEqual({
			type: "session.status",
			status: "idle",
		});
		expect(ended.snapshot.statusCompaction).toBeUndefined();
	});

	it("labels a tree entry through the port and clears the label with null", () => {
		const sessionManager = SessionManager.inMemory("/w");
		const entryId = sessionManager.appendMessage({ role: "user", content: "hi", timestamp: 1 });
		const service = getApplicationPort(fauxSession(sessionManager).session);
		const labelId = service.invoke("setEntryLabel", entryId, "before refactor");
		expect(sessionManager.getLabel(entryId)).toBe("before refactor");
		expect(sessionManager.getEntry(labelId)?.type).toBe("label");
		service.invoke("setEntryLabel", entryId, null);
		expect(sessionManager.getLabel(entryId)).toBeUndefined();
		expect(() => service.invoke("setEntryLabel", "missing", "x")).toThrow(/missing/);
		service.dispose();
	});

	it("marks the startup default, catalog additions and deprecated models, and says which settings decide the default", () => {
		const models = [
			{ provider: "openai", id: "gpt-x", name: "GPT X" },
			{ provider: "openai", id: "gpt-new", name: "GPT New" },
			{ provider: "openai", id: "gpt-old", name: "" },
		];
		const runtime = {
			getAvailableSnapshot: () => models,
			getModels: () => models,
			isProviderDisabled: () => false,
			getProviderBilling: () => "plan",
			getProviderKind: () => "subscription",
			getCatalogUpdate: (model: { id: string }) =>
				model.id === "gpt-new" ? { source: "models.dev" } : model.id === "gpt-old" ? { deprecated: true } : undefined,
			isModelDeprecated: (model: { id: string }) => model.id === "gpt-old",
		};
		const settings = (global: object, project: object, run: { provider?: string; model?: string } = {}) => {
			const merged = { ...global, ...project } as { defaultProvider?: string; defaultModel?: string };
			return {
				getDefaultProvider: () => run.provider ?? merged.defaultProvider,
				getDefaultModel: () => run.model ?? merged.defaultModel,
				getGlobalSettings: () => global,
				getProjectSettings: () => project,
				getProviderModels: () => ({ anthropic: "claude-y" }),
			};
		};

		const fromProject = startupModel(settings({}, { defaultProvider: "openai", defaultModel: "gpt-x" }));
		expect(fromProject).toEqual({ source: "project", provider: "openai", id: "gpt-x" });
		const options = applicationModels({ modelRuntime: runtime } as never, fromProject) ?? [];
		expect(options.map((option) => [option.id, option.badges ?? []])).toEqual([
			["gpt-x", ["default"]],
			["gpt-new", ["new"]],
			["gpt-old", ["deprecated"]],
		]);

		// A provider alone starts with its preferred model; a process option over the files is the run's own.
		expect(startupModel(settings({ defaultProvider: "anthropic" }, {}))).toEqual({
			source: "global",
			provider: "anthropic",
			id: "claude-y",
		});
		expect(startupModel(settings({ defaultProvider: "zed" }, {}))).toEqual({ source: "global", provider: "zed" });
		expect(startupModel(settings({}, {}, { provider: "openai", model: "gpt-x" }))).toEqual({
			source: "run",
			provider: "openai",
			id: "gpt-x",
		});
		expect(startupModel(settings({}, {}))).toEqual({ source: "global" });
		const noDefault = applicationModels({ modelRuntime: runtime } as never, { source: "global" }) ?? [];
		expect(noDefault.some((option) => option.badges?.includes("default"))).toBe(false);
	});
});
