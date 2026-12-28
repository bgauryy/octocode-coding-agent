import { redactSecrets } from "@octocodeai/octocode-common/sanitize";
import { StringEnum } from "@octocodeai/octocode-ai";
import { Type } from "typebox";
import { join } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "../../../../config.ts";
import {
	type ConfigCatalog,
	type ConfigOp,
	type ConfigRefused,
	type ConfigResult,
	type ConfigScope,
	type ConfigVerb,
} from "../../../../configuration/index.ts";
import { globalOnlyRefusal } from "../../../../configuration/adapters/settings.ts";
import { kindOf } from "../../../../configuration/result.ts";
import { appliesText, formatResult } from "../../../../configuration/command.ts";
import { OWNED_SETTINGS, coerceSettingValue, findLeaf } from "../../../../configuration/settings-leaves.ts";
import { redactValue } from "../../../../core/session-manager/codec.ts";
import type { FeatureContext, FeatureSetup } from "../../../../core/features/index.ts";
import { renderPrompt } from "../../../../core/prompt-template.ts";
import type { Permission } from "../../../permission/ask.ts";
import { textResultDisplay } from "../../../render/display.ts";
import { timedTool } from "../../../render/rows.ts";
import { toolHeader } from "../../../render/tool.ts";
import { textResult } from "../../../shared/util.ts";
import { sessionCatalog } from "./catalog.ts";
import { approvalText, approvalTitle } from "./approval.ts";

const CONFIGURATION_TOOL_NAME = "configuration";

const OPS = ["list", "get", "set", "unset", "enable", "disable", "add", "remove"] as const;
const LIST_ROWS = 60;

interface ConfigurationParams {
	op: ConfigVerb;
	id?: string;
	value?: unknown;
	scope?: "global" | "workspace";
}

const parameters = Type.Object({
	op: StringEnum(OPS),
	id: Type.Optional(
		Type.String({ description: "Setting key or kind:name. Optional list filter, required otherwise." }),
	),
	value: Type.Optional(Type.Unknown({ description: "Required for set/add. Use get to inspect the type." })),
	scope: Type.Optional(
		StringEnum(["global", "workspace"], {
			description: "Defaults to global. Workspace requires trust.",
		}),
	),
});

/** The settings file of a scope, for the approval text. */
function fileOf(ctx: FeatureContext, id: string, scope: ConfigScope, detail: string | undefined): string {
	if (!["setting", "tool", "toggles"].includes(kindOf(id))) return detail ?? "the entry owner's configuration file";
	// SettingsManager resolves project settings relative to the session directory, even inside a Git checkout.
	return scope === "project" ? join(ctx.cwd, CONFIG_DIR_NAME, "settings.json") : join(getAgentDir(), "settings.json");
}

/** Adapters echo values in messages. Keep both model text and structured tool details safe. */
function writeResult(result: ConfigResult, extra: readonly string[] = []) {
	const safe = redactValue(result);
	safe.id = redactSecrets(safe.id);
	if (safe.status === "applied") safe.message = redactSecrets(safe.message);
	else {
		safe.reason = redactSecrets(safe.reason);
		if (safe.suggestions) safe.suggestions = safe.suggestions.map(redactSecrets);
	}
	const out = textResult([...formatResult(safe), ...extra.map(redactSecrets)].join("\n"), safe);
	return safe.status === "applied" ? out : { ...out, isError: true };
}

function prevalidateOp(catalog: ConfigCatalog, op: ConfigOp, trusted: boolean): ConfigRefused | undefined {
	const fail = (reason: string): ConfigRefused => ({
		id: op.id,
		verb: op.verb,
		scope: op.scope ?? "global",
		status: "refused",
		reason,
	});
	if (op.scope === "project" && !trusted) {
		return fail(
			"This folder is not trusted, so project configuration is refused. Trust it first (/trust, or `octocode trust add`).",
		);
	}
	if ((op.verb === "set" || op.verb === "add") && op.value === undefined) return fail(`${op.verb} needs value.`);
	const kind = kindOf(op.id);
	if (!catalog.kinds().includes(kind)) return fail(`Unknown configuration kind "${kind}".`);
	if (kind === "setting") {
		const owner = OWNED_SETTINGS[op.id] ?? OWNED_SETTINGS[op.id.split(".")[0]];
		if (owner) return fail(`"${op.id}" is managed through ${owner}, not as a raw setting.`);
		if (op.verb === "add" || op.verb === "remove") return fail(`Settings do not support ${op.verb}; use set or unset.`);
		const globalOnly = globalOnlyRefusal(op.id, op.scope ?? "global");
		if (globalOnly && op.verb !== "unset") return fail(globalOnly);
		const leaf = findLeaf(op.id);
		if (!leaf && op.verb !== "unset") return fail(`Unknown setting "${op.id}".`);
		if (leaf && op.verb === "set") {
			const coerced = coerceSettingValue(leaf, op.value);
			if (!coerced.ok) return fail(`Invalid value for "${op.id}": ${coerced.reason}`);
		}
		if (leaf && (op.verb === "enable" || op.verb === "disable") && leaf.valueType.type !== "boolean") {
			return fail(`"${op.id}" is ${leaf.valueType.type}, not boolean; use set.`);
		}
	}
	return undefined;
}

const scopeOf = (scope: ConfigurationParams["scope"]): ConfigScope => (scope === "workspace" ? "project" : "global");

/**
 * The main session's `configuration` tool. Reads never ask. Every write asks the user in every permission mode
 * (bypass included) and is refused when there is no one to ask; the decision is recorded in the permission audit.
 * Writes go through the same catalog `/settings` uses, so validation and trust rules are shared.
 */
export function registerConfigurationTool(
	api: FeatureSetup,
	options: {
		permission: Permission;
		isSubagent: boolean;
		/** The catalog a call works on; the session's own unless a test supplies one. */
		catalogFor?: (ctx: FeatureContext) => ConfigCatalog;
	},
): void {
	// A subagent has no one to ask and never changes configuration: it reports the need to its parent.
	if (options.isSubagent) return;
	const { permission } = options;
	const catalogFor = options.catalogFor ?? ((ctx: FeatureContext) => sessionCatalog(api, ctx));
	const audit = (what: string, note: string, allowed: boolean) =>
		permission.noted([redactSecrets(what)], redactSecrets(note), {
			allowed,
			via: allowed ? "reported" : "policy",
			tool: CONFIGURATION_TOOL_NAME,
		});

	async function write(params: ConfigurationParams, ctx: FeatureContext, signal: AbortSignal | undefined) {
		if (!params.id) throw new Error(`${params.op} needs id.`);
		const scope = scopeOf(params.scope);
		const op = {
			verb: params.op,
			id: params.id,
			scope,
			...(params.op === "set" || params.op === "add" ? { value: params.value } : {}),
		} as ConfigOp;
		const what = `configuration ${op.verb} ${op.id} (${scope === "project" ? "workspace" : scope})`;
		if (!ctx.hasUI) {
			audit(what, "refused: no dialog to ask the user", false);
			throw new Error(
				"configuration changes need the user's approval and this session has no dialog to ask in (headless, print or --no-dialogs): ask the user to run /settings themselves.",
			);
		}
		const catalog = catalogFor(ctx);
		const invalid = prevalidateOp(catalog, op, ctx.isProjectTrusted());
		if (invalid) {
			audit(what, `refused: ${invalid.reason}`, false);
			return writeResult(invalid);
		}
		const before = await catalog.get(op.id);
		const approved = await ctx.ui.confirm(
			redactSecrets(approvalTitle(op)),
			redactSecrets(approvalText(op, scope, before, fileOf(ctx, op.id, scope, before?.detail))),
			{ signal },
		);
		if (!approved) {
			audit(what, "the user declined", false);
			return textResult(
				`The user declined: ${op.verb} ${op.id} was not changed. Do not retry it unless the user asks.`,
			);
		}
		audit(what, "the user approved", true);
		const result = await catalog.apply(op);
		const extra = await catalog.settle([result]);
		return writeResult(result, extra);
	}

	api.tools.register(
		timedTool({
			name: CONFIGURATION_TOOL_NAME,
			label: "Configuration",
			promptSnippet: renderPrompt("tools/configuration/snippet.md"),
			description: "Inspect settings, tools, MCP servers and skills. Writes require user approval.",
			parameters,
			effect: { kind: "opaque" },
			display(input) {
				const args = input.args as ConfigurationParams;
				return textResultDisplay(
					{
						title: "Configuration",
						summary: `${args.op} ${args.id ?? ""}`.trim(),
						kind: "other" as const,
						blocks: [],
					},
					input,
				);
			},
			renderCall(args, theme, context) {
				const input = args as ConfigurationParams;
				return toolHeader(theme, context, "Configuration", `${input.op} ${input.id ?? ""}`.trim());
			},
			async execute(_toolCallId, input, signal, _onUpdate, ctx) {
				const params = input as ConfigurationParams;
				signal?.throwIfAborted();
				if (params.op === "list") {
					const entries = await catalogFor(ctx).list({ text: params.id });
					const rows = entries.slice(0, LIST_ROWS).map((entry) => {
						const state =
							entry.valueType.type === "toggle"
								? entry.value === false
									? "off"
									: "on"
								: entry.value === undefined
									? "undefined"
									: redactSecrets(JSON.stringify(redactValue(entry.value)));
						return redactSecrets(`${entry.id}\t${state}\t${entry.setBy}\t${appliesText(entry.appliesWhen)}`);
					});
					const more = entries.length > LIST_ROWS ? [`${entries.length - LIST_ROWS} more: narrow with id.`] : [];
					return textResult([...rows, ...more].join("\n") || "No entries match.");
				}
				if (params.op === "get") {
					if (!params.id) throw new Error("get needs id.");
					const entry = await catalogFor(ctx).get(params.id);
					return textResult(
						entry
							? redactSecrets(JSON.stringify(redactValue(entry), null, 1))
							: redactSecrets(`No entry ${params.id}.`),
					);
				}
				return write(params, ctx, signal);
			},
		}) as never,
	);
}
