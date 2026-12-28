import { envFlag, SUBAGENT_ENV } from "@octocodeai/octocode-common/env";
import { readOnlyRole } from "../../../shared/read-only-env.ts";
import { modelAvailableToChild, modelEnabled, sessionOnlyProvider } from "../../../subagents/task-model-visibility.ts";
import { modelSizeClass } from "../../../subagents/size-class.ts";
import type { ExternalModelFilters } from "../../../shared/model-filters.ts";
import { renderPrompt } from "../../../../core/prompt-template.ts";
import { StringEnum } from "@octocodeai/octocode-contracts/schema";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { Type } from "typebox";
import type { FeatureSetup, FeatureContext } from "../../../../core/features/index.ts";
import { formatTokens } from "../../../shared/format.ts";
import { textResult } from "../../../shared/util.ts";
import { budgetedTool } from "../../../jobs/tool.ts";
import type { ModelRef } from "../../../subagents/model.ts";
import { VALID_THINKING_LEVELS } from "../../../../core/thinking-level.ts";
import { canRunTask, registryBilling } from "../../../subagents/model.ts";
import {
	describeModels,
	describeUnrunnable,
	MODEL_ABILITIES,
	modelAbilities,
	modelEfforts,
	modelLine,
	modelCatalog,
	SOURCE_NOTE,
} from "../../../subagents/models-command.ts";
import { describeRoutes } from "../../../subagents/models-routes.ts";
import { providerState } from "../../../subagents/models-quota.ts";
import { registerQuotaNotice } from "../../../subagents/models-quota-notice.ts";
import { compactModels, providerKinds, providerRows, providerSummary } from "../../../subagents/models-summary.ts";
import type { AgentProfile } from "../../../subagents/profiles.ts";
import { checkCandidates, checkProviders, providerHealth } from "../../../subagents/provider-health.ts";

type ModelsContext = Pick<FeatureContext, "model" | "thinkingLevel" | "modelRegistry">;

/**
 * The blocks about agents outside Octocode's model loop (connected runners, external agents), from `octocode/index.ts`:
 * subagents reach no transport themselves. Empty when there are none or they are off.
 */
export type ExternalListing = (
	ctx: FeatureContext,
	signal?: AbortSignal,
	filters?: ExternalModelFilters,
) => Promise<string[]>;

/**
 * The `models` tool: this session's model and thinking level, the configured providers with their credential status,
 * and the models a task can run on, as `/modelsettings` shows them to the user. The full list is a call, not prompt
 * text: it changes with configuration and credentials, and the cached prompt must not. The prompt states only the short
 * routing facts, frozen per session (`routing-watch.ts`). The quota notice (`models-quota-notice.ts`) registers with it.
 */
export function registerModelsTool(
	api: FeatureSetup,
	getProfiles: () => Map<string, AgentProfile>,
	listExternal: ExternalListing = async () => [],
): void {
	api.tools.register(
		budgetedTool(
			{
				name: "models",
				roleVariant: true,
				label: "Models",
				promptSnippet: renderPrompt("tools/models/snippet.md"),
				description: "List models, limits, costs, abilities, provider health and quota. Use routes for tasks.",
				parameters: Type.Object({
					routes: Type.Optional(Type.Boolean({ description: "Show task routes. False hides them even with filters." })),
					offset: Type.Optional(Type.Integer({ description: "Continue a large inventory at this zero-based row" })),
					provider: Type.Optional(Type.String({ description: "Provider, or external vendor/runner ID" })),
					size: Type.Optional(
						StringEnum(["small", "medium", "large"] as const, { description: "Estimated model size" }),
					),
					effort: Type.Optional(StringEnum(VALID_THINKING_LEVELS, { description: "Exact supported thinking level" })),
					ability: Type.Optional(StringEnum(MODEL_ABILITIES, { description: "Ability" })),
					query: Type.Optional(
						Type.String({ description: "Provider/id substring. Alone, also finds tier or profile names." }),
					),
					check: Type.Optional(
						Type.Boolean({
							description: "true: test credentials (may cost; main session only)",
						}),
					),
					scope: Type.Optional(
						StringEnum(["connected", "catalog"] as const, {
							description: "connected (default); catalog: also unconnected",
						}),
					),
				}),
				async execute(_id, params, signal, _onUpdate, ctx) {
					signal?.throwIfAborted();
					if (params.check && (envFlag(process.env, SUBAGENT_ENV) || readOnlyRole()))
						throw new Error(
							"models check: true runs live provider calls and is only available in a non-read-only main session.",
						);
					if (params.offset !== undefined && (!Number.isSafeInteger(params.offset) || params.offset < 0))
						throw new Error("offset must be a nonnegative safe integer.");
					const { catalog, source } = await modelCatalog();
					const query = params.query?.trim().toLowerCase();
					const provider = params.provider?.trim().toLowerCase();
					const named = (model: ModelRef) =>
						(!query || `${model.provider}/${model.id}`.toLowerCase().includes(query)) &&
						(!provider || model.provider.toLowerCase() === provider);
					const matches = (model: ModelRef) =>
						named(model) &&
						(!params.size || modelSizeClass(model) === params.size) &&
						(!params.effort || modelEfforts(model).includes(params.effort)) &&
						(!params.ability || modelAbilities(model, catalog).includes(params.ability));
					const all = ctx.modelRegistry.getAvailable();
					const withOrigin = (model: (typeof all)[number]) => ({
						...model,
						origin: ctx.modelRegistry.getModelOrigin(model),
					});
					const shown = all.filter(matches);
					const childCanUse = (model: ModelRef) => modelAvailableToChild(ctx.modelRegistry, model);
					let eligible: ModelRef[] | undefined;
					const taskModels = () => (eligible ??= all.filter(childCanUse).map(withOrigin));
					const taskParent =
						ctx.model && modelEnabled(ctx.modelRegistry, ctx.model) && childCanUse(ctx.model) ? ctx.model : undefined;
					const routes = (nameFilter?: (name: string) => boolean) =>
						describeRoutes(
							taskModels(),
							taskParent,
							getProfiles(),
							catalog,
							undefined,
							undefined,
							registryBilling(ctx.modelRegistry),
							nameFilter,
						);
					const childBlocker = (model: ModelRef) =>
						sessionOnlyProvider(ctx.modelRegistry, model.provider)
							? "session only (tasks cannot inherit --api-key)"
							: "unavailable to the child account";
					const unconnected = params.scope === "catalog" ? catalogOnly(ctx.modelRegistry, all).filter(matches) : [];
					const filtered = query || provider || params.ability || params.size || params.effort;
					const outside =
						params.size || params.effort
							? []
							: await externalSection(listExternal, ctx, signal, {
									query,
									provider,
									ability: params.ability,
								});
					if (filtered && shown.length === 0 && unconnected.length === 0 && outside.length === 0) {
						// A tier or profile need not occur in any model ID. Resolve it against the whole inventory.
						if (query && params.routes !== false && !provider && !params.ability && !params.size && !params.effort) {
							const found = routes((name) => name.toLowerCase().includes(query));
							if (found) return textResult([sessionHeader(ctx), found].join("\n\n"));
						}
						return textResult(
							[
								sessionHeader(ctx),
								providerRows(ctx.modelRegistry, all, providerKinds(ctx.modelRegistry, all)),
								`No model matches the filters; ${all.length} without them.`,
							].join("\n\n"),
						);
					}
					if (params.check)
						await checkProviders(ctx.modelRegistry, checkCandidates(shown, ctx.model), providerHealth, signal, ctx.cwd);
					// After a check, so its results are the health it shows.
					const state = providerState(ctx, all, provider);
					const stated = state ? [state] : [];
					const footer = `${SOURCE_NOTE}\nPass one as \`model\` ("provider/id") when you start a task; append ${thinkingLevels()} to set its thinking.`;

					const count = shown.length + unconnected.length;
					if (params.offset !== undefined || count > 100) {
						const offset = params.offset ?? 0;
						const ordered = [...shown, ...unconnected].sort(
							(a, b) => a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id),
						);
						const disconnected = new Set(unconnected);
						const page = ordered.slice(offset, offset + 64);
						const rows = page.map((model) => {
							const use = disconnected.has(model)
								? "not connected"
								: !childCanUse(model)
									? childBlocker(model)
									: canRunTask(model, catalog) ||
										  (model.provider === taskParent?.provider && model.id === taskParent.id)
										? "task model"
										: "available by exact provider/id";
							return `${modelLine(withOrigin(model), ctx.model, catalog)} · ${use}`;
						});
						return textResult(
							[
								sessionHeader(ctx),
								...stated,
								...(offset === 0 && !provider ? [providerIndex(shown, unconnected)] : []),
								...rows,
								`${count} matching models. ${offset + page.length < count ? `Continue with offset ${offset + page.length} and the same filters.` : "End of list."}`,
								...(params.routes ? [routes()] : []),
								...(offset === 0 ? outside : []),
								footer,
							].join("\n"),
						);
					}

					const parentOnlyRows = shown.filter((model) => !childCanUse(model)).map(withOrigin);
					const parentOnlyNote = parentOnlyRows.length
						? [
								`Parent session only:\n${parentOnlyRows.map((model) => `${modelLine(model, ctx.model, catalog)} · ${childBlocker(model)}`).join("\n")}`,
							]
						: [];
					const catalogRows = unconnected.length
						? [
								[
									"Not connected (not runnable; the user connects a provider with /providers):",
									...unconnected.map((model) => modelLine(withOrigin(model), ctx.model, catalog)),
								].join("\n"),
							]
						: [];
					if (!filtered)
						return textResult(
							[
								sessionHeader(ctx),
								...stated,
								`${compactModels(taskModels(), catalog)}\n${SOURCE_NOTE}`,
								...(params.routes ? [routes()] : []),
								...parentOnlyNote,
								...outside,
								...catalogRows,
								source,
							].join("\n\n"),
						);
					const kinds = providerKinds(ctx.modelRegistry, all);
					// Broad query and ability filters get a provider summary; a provider or short filter lists models.
					if (!provider && shown.length > LISTING_ROWS) {
						return textResult(
							[
								sessionHeader(ctx),
								...stated,
								providerSummary(ctx.modelRegistry, all, catalog, shown, kinds),
								`${shown.length} models match; too many to list. Set \`provider\` to list one provider's models or offset 0 to page through matches.`,
								...(params.routes !== false ? [routes()] : []),
								...parentOnlyNote,
								...outside,
								source,
								...catalogRows,
								footer,
							].join("\n\n"),
						);
					}
					// Credential status is on the provider rows; the model headings carry none so it is said once.
					const listing = describeModels(
						taskModels(),
						taskParent,
						params.routes === false ? undefined : getProfiles(),
						catalog,
						undefined,
						(model) => matches(model) && canRunTask(model, catalog),
						undefined,
						undefined,
						registryBilling(ctx.modelRegistry),
					);
					const unrunnable = describeUnrunnable(taskModels().filter(matches), taskParent, catalog);
					return textResult(
						[
							sessionHeader(ctx),
							providerRows(ctx.modelRegistry, all, kinds),
							...stated,
							listing,
							...parentOnlyNote,
							...outside,
							...(unrunnable ? [unrunnable] : []),
							source,
							...catalogRows,
							footer,
						].join("\n\n"),
					);
				},
			},
			(params) =>
				[params.provider, params.query, params.size, params.effort, params.ability, params.check ? "check" : ""]
					.filter(Boolean)
					.join(" ") || "list",
		),
	);
	// The quota the tool lists, told once per plan window when the session's provider passes 90 % of it.
	registerQuotaNotice(api);
}

/** Connected runners and external agents, when the setting enables them; a listing that fails says so in one line. */
async function externalSection(
	list: ExternalListing,
	ctx: FeatureContext,
	signal?: AbortSignal,
	filters?: ExternalModelFilters,
): Promise<string[]> {
	try {
		return (await list(ctx, signal, filters)).filter((block) => block.trim());
	} catch (error) {
		if (signal?.aborted) throw error;
		return [`Runners and external agents: listing failed (${errorMessage(error)}).`];
	}
}

/** A filtered call lists models up to this many rows; beyond it the per-provider summary comes first. */
const LISTING_ROWS = 40;

/** `:low, :medium … or :max`: the levels `agent` accepts, in its order. */
function thinkingLevels(): string {
	const levels = VALID_THINKING_LEVELS.map((level) => `:${level}`);
	return `${levels.slice(0, -1).join(", ")} or ${levels.at(-1)}`;
}

/** This session's model, thinking level and working context: the call is the agent's only view of them. */
function sessionHeader(ctx: ModelsContext): string {
	const model = ctx.model;
	if (!model) return "This session: no model selected.";
	const capacity = ctx.modelRegistry.find?.(model.provider, model.id)?.contextWindow ?? model.contextWindow;
	const budget =
		capacity > model.contextWindow
			? `context budget ${formatTokens(model.contextWindow)} of ${formatTokens(capacity)} capacity`
			: `context ${formatTokens(model.contextWindow)}`;
	return `This session: ${model.provider}/${model.id} · thinking ${ctx.thinkingLevel ?? "off"} · ${budget}.`;
}

/** Catalog models of providers that are not connected: what the user could connect, not what a task can run on. */
function catalogOnly(registry: ModelsContext["modelRegistry"], connected: readonly ModelRef[]) {
	const providers = new Set(connected.map((model) => model.provider));
	return (registry.getAll?.() ?? []).filter(
		(model) =>
			!providers.has(model.provider) && modelEnabled(registry, model) && !registry.isModelAccessRejected?.(model),
	);
}

/** Show providers beyond the first page without expanding their model metadata. */
function providerIndex(connected: readonly ModelRef[], disconnected: readonly ModelRef[]): string {
	const counts = (models: readonly ModelRef[]) => {
		const totals = new Map<string, number>();
		for (const model of models) totals.set(model.provider, (totals.get(model.provider) ?? 0) + 1);
		return [...totals]
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([id, n]) => id + " (" + n + ")")
			.join(", ");
	};
	return [
		connected.length && "Connected: " + counts(connected),
		disconnected.length && "Not connected: " + counts(disconnected),
	]
		.filter(Boolean)
		.join("\n");
}
