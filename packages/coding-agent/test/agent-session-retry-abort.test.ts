import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "./helpers/runtime-agent.ts";
import { type AssistantMessage, createAssistantMessageEventStream } from "@octocodeai/octocode-ai/compat";
import { getBuiltinModel } from "@octocodeai/octocode-ai/providers/all";
import { afterEach, describe, expect, it } from "vitest";
import type { ApplicationActivity, ApplicationEvent } from "@octocodeai/octocode-contracts";
import { AgentSession, type AgentSessionEvent } from "../src/core/agent-session.ts";
import { getApplicationPort, type ApplicationHandle } from "../src/core/application/index.ts";
import { nativeActivity } from "../src/core/application/service/activity-data.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { createTestResourceLoader } from "./utilities.ts";

const reply = (overrides: Partial<AssistantMessage>): AssistantMessage => ({
	role: "assistant",
	content: [],
	api: "anthropic-messages",
	provider: "anthropic",
	model: "mock",
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "stop",
	timestamp: Date.now(),
	...overrides,
});

describe("a Stop during a retried request", () => {
	let session: AgentSession | undefined;
	let app: ApplicationHandle | undefined;
	let dir: string | undefined;
	afterEach(() => {
		app?.dispose();
		app = undefined;
		session?.dispose();
		session = undefined;
		if (dir) rmSync(dir, { recursive: true, force: true });
		dir = undefined;
	});

	it("ends the retry series as in-flight cancelled, never as a success or a failed retry series", async () => {
		dir = mkdtempSync(join(tmpdir(), "octocode-retry-abort-"));
		let calls = 0;
		let retriedRequestOut!: () => void;
		const out = new Promise<void>((resolve) => {
			retriedRequestOut = resolve;
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: getBuiltinModel("anthropic", "claude-sonnet-4-5"), systemPrompt: "Test", tools: [] },
			streamFn: (_model, _context, options) => {
				calls++;
				const stream = createAssistantMessageEventStream();
				if (calls === 1) {
					queueMicrotask(() => {
						const failed = reply({ stopReason: "error", errorMessage: "terminated" });
						stream.push({ type: "start", partial: failed });
						stream.push({ type: "error", reason: "error", error: failed });
					});
					return stream;
				}
				// The retried request streams until the user stops it.
				const partial = reply({});
				queueMicrotask(() => {
					stream.push({ type: "start", partial });
					retriedRequestOut();
				});
				options?.signal?.addEventListener("abort", () => {
					const aborted = reply({ stopReason: "aborted", errorMessage: "Request was aborted" });
					stream.push({ type: "error", reason: "aborted", error: aborted });
				});
				return stream;
			},
		});
		const settingsManager = SettingsManager.create(dir, dir);
		settingsManager.applyOverrides({ retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } });
		const authStorage = AuthStorage.create(join(dir, "auth.json"));
		await authStorage.modify("anthropic", async () => ({ type: "api_key", key: "test-key" }));
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settingsManager,
			cwd: dir,
			modelRuntime: getModelRuntime(await createModelRegistry(authStorage, dir)),
			resourceLoader: createTestResourceLoader(),
		});
		app = getApplicationPort(session);
		const appEvents: ApplicationEvent[] = [];
		app.subscribe((event) => appEvents.push(event));
		const ends: Array<Extract<AgentSessionEvent, { type: "auto_retry_end" }>> = [];
		session.subscribe((event) => {
			if (event.type === "auto_retry_end") ends.push(event);
		});

		const run = session.prompt("Test");
		await out;
		await session.abort();
		await run;

		expect(calls).toBe(2);
		expect(ends).toEqual([
			{
				type: "auto_retry_end",
				success: false,
				attempt: 1,
				finalError: "Retry cancelled",
				cancelled: true,
			},
		]);
		expect(ends[0]?.cancelledBeforeRetry).toBeUndefined();
		const retryEndActivities = appEvents.flatMap((event): ApplicationActivity[] =>
			event.type === "session.activity" && event.activity.kind === "auto_retry_end" ? [event.activity] : [],
		);
		expect(retryEndActivities).toHaveLength(1);
		expect(retryEndActivities[0]).toMatchObject({
			kind: "auto_retry_end",
			text: "Retry cancelled",
			data: {
				success: false,
				attempt: 1,
				finalError: "Retry cancelled",
				cancelled: true,
			},
		});
		expect(retryEndActivities[0]?.outcome).toBeUndefined();
		expect(retryEndActivities[0]?.text).not.toContain("Retry failed");
		expect(session.isRetrying).toBe(false);
	});

	it("distinguishes cancelling during backoff from cancelling after the retry request started", async () => {
		dir = mkdtempSync(join(tmpdir(), "octocode-retry-backoff-abort-"));
		let calls = 0;
		let retryScheduled!: () => void;
		const scheduled = new Promise<void>((resolve) => {
			retryScheduled = resolve;
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: getBuiltinModel("anthropic", "claude-sonnet-4-5"), systemPrompt: "Test", tools: [] },
			streamFn: () => {
				calls++;
				const stream = createAssistantMessageEventStream();
				queueMicrotask(() => {
					const failed = reply({ stopReason: "error", errorMessage: "503 Service Unavailable" });
					stream.push({ type: "start", partial: failed });
					stream.push({ type: "error", reason: "error", error: failed });
				});
				return stream;
			},
		});
		const settingsManager = SettingsManager.create(dir, dir);
		settingsManager.applyOverrides({ retry: { enabled: true, maxRetries: 3, baseDelayMs: 5_000 } });
		const authStorage = AuthStorage.create(join(dir, "auth.json"));
		await authStorage.modify("anthropic", async () => ({ type: "api_key", key: "test-key" }));
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settingsManager,
			cwd: dir,
			modelRuntime: getModelRuntime(await createModelRegistry(authStorage, dir)),
			resourceLoader: createTestResourceLoader(),
		});
		const ends: Array<Extract<AgentSessionEvent, { type: "auto_retry_end" }>> = [];
		session.subscribe((event) => {
			if (event.type === "auto_retry_start") retryScheduled();
			if (event.type === "auto_retry_end") ends.push(event);
		});

		const run = session.prompt("Test");
		await scheduled;
		await session.abort();
		await run;

		expect(calls).toBe(1);
		expect(ends).toEqual([
			{
				type: "auto_retry_end",
				success: false,
				attempt: 1,
				finalError: "Retry cancelled",
				cancelled: true,
				cancelledBeforeRetry: true,
			},
		]);
	});

	it("formats a genuine single-attempt retry failure with singular '1 attempt'", () => {
		const single = nativeActivity({
			type: "auto_retry_end",
			success: false,
			attempt: 1,
			finalError: "503 Service Unavailable",
		});
		expect(single).toEqual({
			kind: "auto_retry_end",
			text: "Retry failed after 1 attempt: 503 Service Unavailable",
			failed: true,
			data: {
				success: false,
				attempt: 1,
				finalError: "503 Service Unavailable",
			},
		});
		const multiple = nativeActivity({
			type: "auto_retry_end",
			success: false,
			attempt: 2,
			finalError: "503 Service Unavailable",
		});
		expect(multiple?.text).toBe("Retry failed after 2 attempts: 503 Service Unavailable");
	});
});
