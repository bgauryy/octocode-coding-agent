import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "./helpers/runtime-agent.ts";
import { type AssistantMessage, createAssistantMessageEventStream } from "@octocodeai/octocode-ai/compat";
import { getBuiltinModel } from "@octocodeai/octocode-ai/providers/all";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentSession } from "../src/core/agent-session.ts";
import { resetFallbackExhaustion } from "../src/core/agent-session/retry-fallback.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { createTestResourceLoader } from "./utilities.ts";

const PRIMARY = "claude-sonnet-4-5";
const FALLBACK = "claude-haiku-4-5";
const LIMIT = "429 insufficient_quota: You exceeded your current quota";

const reply = (model: string, overrides?: Partial<AssistantMessage>): AssistantMessage => ({
	role: "assistant",
	content: [{ type: "text", text: "ok" }],
	api: "anthropic-messages",
	provider: "anthropic",
	model,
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

describe("retry.fallbackCooldownMs", () => {
	let session: AgentSession | undefined;
	let dir: string;

	beforeEach(() => {
		resetFallbackExhaustion();
		dir = join(tmpdir(), `octocode-cooldown-test-${Date.now()}-${Math.random()}`);
		mkdirSync(dir, { recursive: true });
	});
	afterEach(() => {
		session?.dispose();
		rmSync(dir, { recursive: true, force: true });
	});

	/**
	 * The first three calls hit a usage limit: the primary and the fallback of the first prompt, then the model the
	 * second prompt starts on. Returns the models called by each prompt.
	 */
	async function run(cooldown?: number): Promise<{ first: string[]; second: string[] }> {
		const calls: string[] = [];
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: getBuiltinModel("anthropic", PRIMARY), systemPrompt: "Test", tools: [] },
			streamFn: (model) => {
				calls.push(model.id);
				const stream = createAssistantMessageEventStream();
				queueMicrotask(() => {
					const failed = calls.length <= 3;
					const msg = failed
						? reply(model.id, { content: [], stopReason: "error", errorMessage: LIMIT })
						: reply(model.id);
					stream.push({ type: "start", partial: msg });
					if (failed) stream.push({ type: "error", reason: "error", error: msg });
					else stream.push({ type: "done", reason: "stop", message: msg });
				});
				return stream;
			},
		});
		const settingsManager = SettingsManager.create(dir, dir);
		const authStorage = AuthStorage.create(join(dir, "auth.json"));
		const modelRegistry = await createModelRegistry(authStorage, dir);
		await authStorage.modify("anthropic", async () => ({ type: "api_key", key: "test-key" }));
		settingsManager.applyOverrides({
			retry: {
				enabled: true,
				maxRetries: 0,
				baseDelayMs: 1,
				fallbackModels: [`anthropic/${FALLBACK}`, `anthropic/${PRIMARY}`],
				...(cooldown === undefined ? {} : { fallbackCooldownMs: cooldown }),
			},
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settingsManager,
			cwd: dir,
			modelRuntime: getModelRuntime(modelRegistry),
			resourceLoader: createTestResourceLoader(),
		});
		await session.prompt("Test");
		const first = [...calls];
		await session.prompt("Test again");
		return { first, second: calls.slice(first.length) };
	}

	it("skips a model that failed within the default window, in a later prompt too", async () => {
		const { first, second } = await run();
		expect(first).toEqual([PRIMARY, FALLBACK]);
		expect(second).toEqual([FALLBACK]);
	});

	it("retries a model that failed in an earlier prompt at once when the configured window is 0", async () => {
		const { first, second } = await run(0);
		// One run never retries a target that already failed in it, whatever the window.
		expect(first).toEqual([PRIMARY, FALLBACK]);
		// The next prompt starts a new run: the primary, which failed in the first, is tried again.
		expect(second).toEqual([FALLBACK, PRIMARY]);
	});
});
