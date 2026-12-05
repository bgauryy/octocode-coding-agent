/**
 * A real `AgentSessionRuntime` for the bridge tests: a faux model and one test feature that records what the bridge
 * must get right (the origin and source of typed input, a confirmation drawn by the client, the permission-cycle
 * client event, session starts per runner, a picked session).
 */

import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@octocodeai/octocode-ai/compat";
import { Type } from "typebox";
import {
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionRuntime,
	createAgentSessionServices,
	createSessionFromServices,
} from "../src/core/agent-session-runtime.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import type { FeatureContext, FeatureSetup, InputSource } from "../src/core/features/index.ts";
import { type InputOrigin, inputOrigin } from "../src/core/input-origin.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { testFeatures } from "./helpers/features.ts";

export interface Recorded {
	/** Each `change` tool run: the origin its run had and the client's answer to its confirmation. */
	changes: Array<{ origin: InputOrigin; confirmed: boolean }>;
	/** Each input event's source and origin (typed input is `interactive` from the terminal). */
	inputs: Array<{ source: InputSource; origin: InputOrigin; text: string }>;
	/** `session_start` and `session_shutdown`, in order, each with the runner generation it ran in. */
	lifecycle: Array<{ type: "session_start" | "session_shutdown"; runner: number; reason: string }>;
	/** What `/pick` resolved with. */
	picked: Array<string | undefined>;
}

export const fauxReply = fauxAssistantMessage;
export const fauxChange = () => fauxAssistantMessage(fauxToolCall("change", {}), { stopReason: "toolUse" });

/**
 * `themePaths`: theme files the session's resources list (as a package's themes would be). `feature`: one more feature
 * a test registers (its commands and session hooks run in the bridge's `terminal-client` mode).
 */
export async function createBridgeRuntime(
	input: {
		themePaths?: string[];
		feature?: (api: FeatureSetup) => void;
		/** The faux model streams at this pace (one token is about four characters) instead of at once. */
		pace?: { tokensPerSecond: number; tokenSize: number };
	} = {},
) {
	const dir = join(tmpdir(), `rust-tui-bridge-${process.pid}-${Math.random().toString(36).slice(2)}`);
	mkdirSync(dir, { recursive: true });
	const faux = registerFauxProvider({
		models: [{ id: "faux-1", reasoning: true }],
		...(input.pace
			? {
					tokensPerSecond: input.pace.tokensPerSecond,
					tokenSize: { min: input.pace.tokenSize, max: input.pace.tokenSize },
				}
			: {}),
	});
	const authStorage = AuthStorage.inMemory();
	await authStorage.modify(faux.getModel().provider, async () => ({ type: "api_key", key: "faux-key" }));
	const recorded: Recorded = { changes: [], inputs: [], lifecycle: [], picked: [] };
	let runners = 0;
	const feature = (api: FeatureSetup) => {
		const runner = ++runners;
		api.providers.register(faux.getModel().provider, {
			baseUrl: faux.getModel().baseUrl,
			apiKey: "faux-key",
			api: faux.api,
			models: faux.models.map((model) => ({
				id: model.id,
				name: model.name,
				api: model.api,
				reasoning: model.reasoning,
				input: model.input,
				cost: model.cost,
				contextWindow: model.contextWindow,
				maxTokens: model.maxTokens,
			})),
		});
		api.bus.on("session_start", (event, ctx) => {
			recorded.lifecycle.push({ type: "session_start", runner, reason: event.reason });
			// What `registerEditor` does in client mode: Shift+Tab answers whether the mode changed.
			ctx.ui.onClientEvent?.((clientEvent) => (clientEvent.type === "permission.cycle" ? true : undefined));
			// What the footer, working-line and notify features send in client mode.
			ctx.ui.setStatus("bridge-test", "ready", "accent");
			ctx.ui.setWorkingMessage("Thinking it over");
			ctx.ui.signalTerminal?.("\u0007");
			api.tools.register({
				name: "change",
				label: "change",
				description: "Changes a setting after the user confirms.",
				parameters: Type.Object({}),
				execute: async (_id, _params, _signal, _update, toolCtx: FeatureContext) => {
					const origin = inputOrigin();
					const confirmed = await toolCtx.ui.confirm("Change the setting?", "It applies at once.");
					recorded.changes.push({ origin, confirmed });
					return { content: [{ type: "text", text: confirmed ? "changed" : "kept" }], details: {} };
				},
			});
		});
		api.bus.on("session_shutdown", (event) => {
			recorded.lifecycle.push({ type: "session_shutdown", runner, reason: event.reason });
		});
		api.bus.on("input", async (event) => {
			recorded.inputs.push({ source: event.source, origin: inputOrigin(), text: event.text });
			return { action: "continue" as const };
		});
		api.commands.register("pick", {
			description: "Pick a session",
			handler: async (_args, ctx) => {
				const info = await ctx.ui.pickSession?.({ initialScope: "current", actions: [] });
				recorded.picked.push(info?.path);
			},
		});
	};
	const options = {
		agentDir: dir,
		authStorage,
		model: faux.getModel(),
		resourceLoaderOptions: {
			features: testFeatures(input.feature ? [feature, input.feature] : [feature]),
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			...(input.themePaths ? { additionalThemePaths: input.themePaths } : {}),
		},
	};
	const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
		const services = await createAgentSessionServices({ ...options, cwd });
		return {
			...(await createSessionFromServices({ services, sessionManager, sessionStartEvent, model: options.model })),
			services,
			diagnostics: services.diagnostics,
		};
	};
	const runtime = await createAgentSessionRuntime(createRuntime, {
		cwd: dir,
		agentDir: dir,
		sessionManager: SessionManager.create(dir, join(dir, "sessions")),
	});
	return {
		runtime,
		faux,
		recorded,
		dir,
		cleanup: async () => {
			await runtime.dispose().catch(() => undefined);
			faux.unregister();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}
