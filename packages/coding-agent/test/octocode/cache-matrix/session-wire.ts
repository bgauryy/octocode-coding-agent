/**
 * The session-to-wire bridge of the cache matrix: the transcripts and stream options a real Octocode session sent to its
 * (scripted) model are replayed through each real adapter's request builder, and what comes back is the payload and
 * headers that adapter would have sent. Nothing leaves the process.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AssistantMessage,
	fauxAssistantMessage,
	fauxProvider,
	InMemoryModelsStore,
	type Model,
	type SimpleStreamOptions,
	type StreamOptions,
	type TranscriptContext,
} from "@octocodeai/octocode-ai";
import { onTestFinished } from "vitest";
import { AuthStorage } from "../../../src/core/auth-storage.ts";
import { ModelRuntime } from "../../../src/core/model-runtime.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { nativeTo, wireRequest, type Wire, type WireCase } from "../../../../ai/test/cache-matrix/wire.ts";
import { type CreateTestSessionOptions, createTestSession } from "../../helpers/session.ts";
import { createTestResourceLoader } from "../../utilities.ts";

/** One request a session sent: the transcript and the options the runtime resolved for it. */
export interface Recorded {
	context: TranscriptContext;
	options: SimpleStreamOptions;
	/** The scripted model that answered it. */
	ran?: { provider: string; id: string };
}

/** The options that shape a request's cache behaviour; transport and callback fields stay behind. */
const CACHE_OPTIONS = [
	"sessionId",
	"promptCacheKey",
	"cacheRetention",
	"instructionCacheRetention",
	"instructionCacheBoundary",
	"instructionVolatileBoundary",
	"instructionWorkspaceBoundary",
	"toolCacheBoundary",
	"roleVariantTools",
] as const;

export const cacheOptions = (options: SimpleStreamOptions = {}): StreamOptions =>
	Object.fromEntries(
		CACHE_OPTIONS.filter((key) => (options as Record<string, unknown>)[key] !== undefined).map((key) => [
			key,
			(options as Record<string, unknown>)[key],
		]),
	);

/** The request `entry` would send for `recorded`, the session's assistant turns taken as that model's own. */
export async function replay(recorded: Recorded, entry: WireCase): Promise<Wire> {
	const model = entry.model();
	const messages = nativeTo(model, structuredClone(recorded.context.messages));
	return wireRequest(entry, { messages } as TranscriptContext, cacheOptions(recorded.options), model);
}

/**
 * The request `entry` would send for `recorded` on `model`, each assistant turn taken as the turn of the model `owner`
 * names for it: replays a session that switched model or provider partway.
 */
export async function replayOn(
	recorded: Recorded,
	entry: WireCase,
	model: Model<any>,
	owner: (message: AssistantMessage) => Model<any>,
): Promise<Wire> {
	const messages = structuredClone(recorded.context.messages).map((message) =>
		message.role === "assistant" ? nativeTo(owner(message), [message])[0] : message,
	);
	return wireRequest(entry, { messages } as TranscriptContext, cacheOptions(recorded.options), model);
}

export const replayAll = async (recorded: Recorded[], entry: WireCase): Promise<Wire[]> => {
	const wires: Wire[] = [];
	for (const request of recorded) wires.push(await replay(request, entry));
	return wires;
};

/** Pairs the recorded requests of `contexts` and `options` (as `headless()` returns them). */
export const recordings = (
	contexts: TranscriptContext[],
	options: Array<SimpleStreamOptions | undefined>,
): Recorded[] =>
	contexts.map((context, index) => ({ context: structuredClone(context), options: { ...options[index] } }));

/** The tool selection a `lightSessions` session opens with; the default tools when absent. */
type SessionTools = Pick<CreateTestSessionOptions, "tools" | "excludeTools" | "customTools">;

/**
 * A session on the bare scripted provider (no Octocode extension) with two models, `m` and `m2`: prompts, forks, images
 * and model switches, with every request recorded.
 */
export async function lightSessions() {
	const dir = mkdtempSync(join(tmpdir(), "octocode-cache-matrix-"));
	const sessions = join(dir, "sessions");
	const runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsStore: new InMemoryModelsStore(),
		modelsPath: null,
		allowModelNetwork: false,
	});
	const faux = fauxProvider({
		models: [
			{ id: "m", contextWindow: 100_000, maxTokens: 100, input: ["text", "image"] },
			{ id: "m2", contextWindow: 100_000, maxTokens: 100, input: ["text", "image"] },
		],
	});
	runtime.registerNativeProvider(faux.provider);
	await runtime.refresh({ allowNetwork: false });
	const recorded: Recorded[] = [];
	const reply =
		(text: string) =>
		(
			context: TranscriptContext,
			options: SimpleStreamOptions | undefined,
			_state: unknown,
			model: Model<string>,
		): AssistantMessage => {
			recorded.push({
				context: structuredClone(context),
				options: { ...options },
				ran: { provider: model.provider, id: model.id },
			});
			return fauxAssistantMessage(text);
		};
	async function open(manager: SessionManager, modelId?: string, tools?: SessionTools) {
		const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } });
		// Keep almost nothing as recent history, so a short conversation has something to compact.
		const policy = settingsManager.getCompactionSettings();
		settingsManager.getCompactionSettings = () => ({ ...policy, keepRecentTokens: 1 });
		const { session } = await createTestSession({
			cwd: dir,
			agentDir: dir,
			modelRuntime: runtime,
			sessionManager: manager,
			settingsManager,
			resourceLoader: createTestResourceLoader(),
			...(modelId ? { model: faux.getModel(modelId) } : {}),
			...tools,
		});
		onTestFinished(() => session.dispose());
		return session;
	}
	/** Opens `manager` on `modelId` (the first model by default) and prompts once. */
	async function prompt(
		manager: SessionManager,
		text: string,
		images?: Array<{ type: "image"; data: string; mimeType: string }>,
		modelId?: string,
		tools?: SessionTools,
	) {
		faux.setResponses([reply(`answer to ${text}`)]);
		const session = await open(manager, modelId, tools);
		await session.prompt(text, images ? { images } : undefined);
	}
	/** Compacts `manager`'s history; returns how many requests the summary took, so callers can skip them. */
	async function compact(manager: SessionManager) {
		const before = recorded.length;
		// The history summary and, when a turn is split, the turn-prefix summary.
		faux.setResponses([reply("## Goal\nSummary of the earlier turns."), reply("## Goal\nSummary of the turn prefix.")]);
		const session = await open(manager);
		await session.compact();
		return recorded.splice(before).length;
	}
	/** `manager`'s session file opened again from disk, as a resume does. */
	const resume = (manager: SessionManager) => SessionManager.open(manager.getSessionFile()!, sessions, dir);
	const create = () => SessionManager.create(dir, sessions);
	/** A fork of `parent`'s current history, opened as its own session. */
	const fork = (parent: SessionManager) => {
		const source = SessionManager.open(parent.getSessionFile()!, sessions, dir);
		return SessionManager.open(source.createBranchedSession(source.getLeafId()!)!, sessions, dir);
	};
	return { recorded, prompt, compact, create, fork, resume, dir, sessions, open, faux, reply };
}
