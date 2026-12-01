import {
	type AgentCapabilities,
	type ClientConnection,
	type ContentBlock,
	type McpServer,
	methods,
	type SetSessionConfigOptionResponse,
	type SessionConfigOption,
	type SessionConfigSelectGroup,
	type SessionConfigSelectOption,
} from "@agentclientprotocol/sdk";
import type { ExternalModels } from "@octocodeai/octocode-contracts/external";
import { isRecord } from "@octocodeai/octocode-contracts/guards";
import { untilAborted } from "@octocodeai/octocode-common/abort";

/** The models an ACP agent reports, and the config option that selects one when the agent offers it. */
export interface AcpModels extends ExternalModels {
	/** Absent when the agent reports models only through the unstable `models` field, selected through `session/set_model`. */
	configId?: string;
}

type SessionState = { configOptions?: SessionConfigOption[] | null; models?: unknown };
type SelectOption = Extract<SessionConfigOption, { type: "select" }>;

/** The select option whose category is `model`; an option with the id `model` when no category says so. */
function modelOption(options: SessionConfigOption[] | null | undefined): SelectOption | undefined {
	const selects = (options ?? []).filter((option): option is SelectOption => option.type === "select");
	return selects.find((option) => option.category === "model") ?? selects.find((option) => option.id === "model");
}

const values = (option: SelectOption): string[] =>
	(option.options as Array<SessionConfigSelectOption | SessionConfigSelectGroup>).flatMap((entry) =>
		"options" in entry ? entry.options.map((value) => value.value) : [entry.value],
	);

/**
 * The model state in a `session/new`, `session/load` or `session/set_config_option` response or a `config_option_update`:
 * the stable model config option first, then the unstable `models` field that older adapters still send.
 */
export function acpModels(state: SessionState): AcpModels | undefined {
	const option = modelOption(state.configOptions);
	if (option) return { current: option.currentValue, available: values(option), configId: option.id };
	const legacy = isRecord(state.models) ? state.models : undefined;
	if (!legacy) return undefined;
	const available = Array.isArray(legacy.availableModels)
		? legacy.availableModels.flatMap((model) =>
				isRecord(model) && typeof model.modelId === "string" ? [model.modelId] : [],
			)
		: [];
	const current = typeof legacy.currentModelId === "string" ? legacy.currentModelId : undefined;
	return current || available.length ? { ...(current ? { current } : {}), available } : undefined;
}

/** Why a requested model cannot be set, naming what the agent offers; undefined when it can. */
export function modelRefusal(models: AcpModels | undefined, model: string): string | undefined {
	if (!models?.available.length) return "ACP agent offers no model option; connect without model.";
	if (models.available.includes(model)) return undefined;
	const shown = models.available.slice(0, 20).join(", ");
	const more = models.available.length > 20 ? `, and ${models.available.length - 20} more` : "";
	return `ACP agent has no model "${model}"; it offers ${shown}${more}.`;
}

/** What an ACP agent says it accepts: images in a prompt, and MCP servers over HTTP (how Octocode serves its tools). */
export interface AcpCapabilities {
	image: boolean;
	mcpHttp: boolean;
}

/** The prompt and MCP capabilities in an `initialize` answer; an agent that says nothing accepts neither. */
export const acpCapabilities = (capabilities: AgentCapabilities | undefined): AcpCapabilities => ({
	image: capabilities?.promptCapabilities?.image === true,
	mcpHttp: capabilities?.mcpCapabilities?.http === true,
});

/** An image in a prompt: base64 data and its media type. */
export interface AcpImage {
	data: string;
	mimeType: string;
}

/** A prompt's content blocks: the text (left out when empty, as for an image alone), then each image. */
export const promptBlocks = (text: string, images: readonly AcpImage[] = []): ContentBlock[] => [
	...(text.trim() ? [{ type: "text" as const, text }] : []),
	...images.map((image) => ({ type: "image" as const, ...image })),
];

/** Selects `model` through the model config option, or the unstable `session/set_model` when the agent has none; the state after. */
export async function selectModel(
	connection: ClientConnection,
	sessionId: string,
	models: AcpModels,
	model: string,
	signal: AbortSignal,
): Promise<AcpModels> {
	const selected = await untilAborted<SetSessionConfigOptionResponse | Record<string, never>>(
		models.configId
			? connection.agent.request(methods.agent.session.setConfigOption, {
					sessionId,
					configId: models.configId,
					value: model,
				})
			: connection.agent.request<Record<string, never>>("session/set_model", { sessionId, modelId: model }),
		signal,
	);
	return acpModels(selected) ?? { ...models, current: model };
}

/** Creates a fresh ACP session or resumes/loads an advertised saved session. */
export async function openOrResumeSession(
	connection: ClientConnection,
	capabilities: AgentCapabilities | undefined,
	options: {
		sessionId?: string;
		cwd: string;
		mcpServers: McpServer[];
		sessionMeta?: Record<string, unknown>;
	},
	startup: AbortSignal,
	authenticated: <T>(request: () => Promise<T>) => Promise<T>,
	onPhase: (phase: string) => void,
): Promise<{ sessionId: string; models?: AcpModels }> {
	const meta = options.sessionMeta ? { _meta: options.sessionMeta } : {};
	if (options.sessionId) {
		const resume = capabilities?.sessionCapabilities?.resume != null;
		onPhase(resume ? "session/resume" : "session/load");
		if (!resume && !capabilities?.loadSession)
			throw new Error(
				"ACP agent does not advertise session/resume or session/load; existing session was not replaced.",
			);
		const restored = await authenticated(() =>
			untilAborted(
				connection.agent.request(resume ? methods.agent.session.resume : methods.agent.session.load, {
					sessionId: options.sessionId!,
					cwd: options.cwd,
					mcpServers: options.mcpServers,
					...meta,
				}),
				startup,
			),
		);
		return { sessionId: options.sessionId, models: acpModels(restored ?? {}) };
	}
	onPhase("session/new");
	const session = await authenticated(() =>
		untilAborted(
			connection.agent.request(methods.agent.session.new, {
				cwd: options.cwd,
				mcpServers: options.mcpServers,
				...meta,
			}),
			startup,
		),
	);
	if (!session.sessionId) throw new Error("ACP agent returned an empty session ID.");
	return { sessionId: session.sessionId, models: acpModels(session) };
}
