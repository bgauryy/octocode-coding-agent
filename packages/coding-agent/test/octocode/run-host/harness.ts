import {
	calculateCost,
	createAssistantMessageEventStream,
	createFauxCore,
	fauxAssistantMessage,
	type Model,
	type SimpleStreamOptions,
	type TranscriptContext,
} from "@octocodeai/octocode-ai";
import type { FeatureRegister } from "../../../src/core/features/index.ts";
import type { ChildRun } from "../../../src/octocode/subagents/process/run-phase.ts";
import { HEADLESS_PORTS } from "../../../src/main/run-host-ports.ts";
import type { ChildRunBinding } from "../../../src/core/rust-core/child-run.ts";
import { SharedRuntime } from "../../../src/core/rust-core/shared-runtime.ts";
import { createChildHost, type ChildHost } from "../../../src/octocode/subagents/run-host/child.ts";
import type { RunHostParent } from "../../../src/octocode/subagents/run-host/session.ts";
import { testFeatures } from "../../helpers/features.ts";
import { nativeFeatureSet } from "../../helpers/native-features.ts";
import { setCurrentSession } from "../../../src/storage/runtime-paths.ts";
import { baseEnv, type PreparedChild } from "../agent-context/capture.ts";
import type { RelayHost } from "../../../src/octocode/subagents/relay.ts";

/** The provider's stream with the cost a real provider adapter puts on each message (the scripted one reports none). */
function priced(inner: ReturnType<typeof createFauxCore>["streamSimple"]) {
	return (model: Model<string>, context: TranscriptContext, options?: SimpleStreamOptions) => {
		const source = inner(model, context, options);
		const out = createAssistantMessageEventStream();
		void (async () => {
			for await (const event of source) {
				if ("message" in event) calculateCost(model, event.message.usage);
				if ("error" in event) calculateCost(model, event.error.usage);
				out.push(event);
			}
			const final = await source.result();
			calculateCost(model, final.usage);
			out.end(final);
		})();
		return out;
	};
}

/** The scripted model every hosted child runs on: `faux/faux-1`, an Anthropic-style model with mid-conversation tool changes. */
export function fauxModel() {
	const faux = createFauxCore({
		provider: "faux",
		api: "anthropic-messages",
		models: [{ id: "faux-1", reasoning: true, contextWindow: 200_000, maxTokens: 4_096 }],
	});
	const feature: FeatureRegister = (api) => {
		api.providers.register("faux", {
			name: "Faux",
			api: faux.api,
			baseUrl: "http://127.0.0.1:0",
			apiKey: "test",
			models: faux.models.map((model) => ({
				...model,
				promptCache: { short: 300, long: 3600 },
				cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
				compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true },
			})),
			streamSimple: priced(faux.streamSimple),
		} as never);
	};
	return { faux, feature, say: (text: string) => fauxAssistantMessage(text) };
}

export interface HostedChild {
	host: ChildHost;
	run: ChildRun;
	parentEnv: NodeJS.ProcessEnv;
	faux: ReturnType<typeof fauxModel>["faux"];
}

/** The run a prepared child stands for: its profile, identity with the handoffs, arguments and task, as a process child is started from. */
export function childRunOf(
	prepared: PreparedChild,
	options: { relayHost?: RelayHost; identity?: Partial<PreparedChild["identity"]> } = {},
): ChildRun {
	const identity = {
		...prepared.identity,
		skillResources: prepared.snapshot,
		mcpServers: {},
		mcpStopped: [],
		...(prepared.servers ? { mcpOnly: prepared.servers.only, mcpNamed: prepared.servers.named } : {}),
		...options.identity,
	};
	return {
		task: prepared.task,
		args: prepared.args,
		cwd: prepared.runIn.cwd,
		...(prepared.profileWithRolePrompt ? { profile: prepared.profileWithRolePrompt } : {}),
		identity,
		onProgress: () => undefined,
		...(options.relayHost ? { host: options.relayHost } : {}),
	};
}

/** What the run host takes from its process: the faux provider feature, the native features, the parent's environment. */
export function hostParentOf(
	prepared: PreparedChild,
	feature: FeatureRegister,
	extraFeatures: FeatureRegister[] = [],
): RunHostParent {
	return {
		headless: HEADLESS_PORTS,
		env: baseEnv(prepared.fx),
		nativeFeatures: nativeFeatureSet(),
		resourceLoaderOptions: {
			features: testFeatures([
				{ name: "faux-provider", factory: feature },
				...extraFeatures.map((factory, index) => ({ name: `extra-${index}`, factory })),
			]),
			noPromptTemplates: true,
			noThemes: true,
		},
	};
}

/** The binding of a child whose runs are never started: it only has to exist. */
export function idleBinding(): ChildRunBinding {
	return {
		runtime: new SharedRuntime(() => ({ maxConcurrency: 1, shellConcurrency: 1 })),
		start: () => ({ lane: "subagent" }),
	};
}

/** A child session for a prepared child (`prepareChild`): the same pieces a process child is started from, built in this process. */
export async function childHost(
	prepared: PreparedChild,
	options: {
		relayHost?: RelayHost;
		parent?: Partial<RunHostParent>;
		/** Features the child's session loads next to the faux provider. */
		features?: FeatureRegister[];
		identity?: Partial<PreparedChild["identity"]>;
	} = {},
): Promise<HostedChild> {
	const { faux, feature } = fauxModel();
	// The parent session is the process's foreground session: its folder is where a child's handoff files are written.
	setCurrentSession("parent-session-example", prepared.fx.cwd);
	const parentEnv = baseEnv(prepared.fx);
	const run = childRunOf(prepared, options);
	const parent: RunHostParent = { ...hostParentOf(prepared, feature, options.features), ...options.parent };
	const host = await createChildHost(run, parent, idleBinding());
	return { host, run, parentEnv, faux };
}
