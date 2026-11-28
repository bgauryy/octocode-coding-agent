import { Text } from "@octocodeai/octocode-tui";
import type { TSchema } from "typebox";
import type { FeatureSetup, ToolDefinition } from "../../../../core/features/index.ts";
import { isRecord } from "@octocodeai/octocode-contracts/guards";
import { envFlag, LEAN_ENV } from "@octocodeai/octocode-common/env";
import { TASKS_FIELD, batchCallText, batchGoals, batchOf, runBatch, tasksSchema } from "./batch.ts";
import { textResultDisplay } from "../../../render/display.ts";
import { declaredFields } from "./declared.ts";
import { FOREGROUND_ABORT_GRACE_MS } from "../../../subagents/process/outcome.ts";

/** The fields each tool declares; the rest are valid, named in the description and read with `mcp` when needed. */
const CORE_FIELDS: Readonly<Record<string, readonly string[]>> = {
	agent: [
		"task",
		"goal",
		"item",
		"profile",
		"model",
		"background",
		"resume",
		"fork",
		"isolate",
		"paths",
		"tasks",
		"maxRequests",
		"runner",
		"apps",
		"reason",
	],
	coordinate: ["action", "id", "paths", "reason"],
	sendMessage: ["to", "message", "replyTo", "replyRequired", "item", "delivery", "reason"],
};

/** What an `agent` call's old fields became, so a refused call names the field to use. */
const RETIRED_FIELDS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
	agent: {
		type: "none: `agent` starts a task; `coordinate` and `sendMessage` are tools of their own",
		context: "fork",
		forkAt: "fork",
		workingCopy: 'isolate: "copy"',
		mcp: "servers",
		headless: "none: it is the browser profile's setting",
	},
	coordinate: { type: "none: call `coordinate`", subagent: "id", joinGoal: "goal", withinMinutes: "since" },
	sendMessage: {
		type: "none: call `sendMessage`",
		wake: "delivery",
		interrupt: "delivery: interrupt",
		messages: "a `to` list",
	},
};

/** Added to the task description only while a runnable CLI is installed (the task schema then declares `runner`). */
const RUNNER_LINE =
	" With runner: vendor CLI (see models); supported routes get a cooperative team inbox and no native wake; resume continues the CLI's own session.";

const refusedFields = (tool: string, failure: { properties: string[]; arguments?: unknown }): string | undefined => {
	const retired = RETIRED_FIELDS[tool] ?? {};
	const sent = isRecord(failure.arguments) ? Object.keys(failure.arguments) : [];
	const lines = sent.filter((field) => field in retired).map((field) => `\`${field}\` is now ${retired[field]}.`);
	return lines.length > 0 ? lines.join(" ") : undefined;
};

/**
 * The tools of the agent family: `agent` (a task), `coordinate` and `sendMessage`. Each domain
 * registers through `register`, which declares the tool's common fields and validates against all of its fields, strictly:
 * a field of an earlier call shape is refused with the field that replaced it.
 */
export function agentSurface(api: FeatureSetup) {
	const registered = new Set<string>();
	const register: FeatureSetup["tools"]["register"] = (definition) => {
		const tool = definition as ToolDefinition;
		if (registered.has(tool.name)) throw new Error(`Agent tool ${tool.name} is registered twice.`);
		registered.add(tool.name);
		api.tools.register(surfaceOf(tool));
	};
	return {
		register,
		has: (name: string) => registered.has(name),
	};
}

function surfaceOf(tool: ToolDefinition): ToolDefinition {
	const properties =
		(tool.parameters as { properties?: Record<string, TSchema>; required?: string[] }).properties ?? {};
	const runnerOnly =
		tool.name === "agent" && (tool.parameters as { required?: string[] }).required?.includes("runner") === true;
	const batches = tool.name === "agent" && !runnerOnly;
	const full = batches
		? ({
				...tool.parameters,
				properties: { ...properties, [TASKS_FIELD]: tasksSchema() },
			} as TSchema)
		: tool.parameters;
	const core = CORE_FIELDS[tool.name];
	const declared = declaredFields(full, runnerOnly || !core ? Object.keys(properties) : core);
	const runnerLine = batches && properties.runner !== undefined ? RUNNER_LINE : "";
	const description = [`${tool.description}${runnerLine}`, declared.more].filter(Boolean).join(" ");
	const base = {
		...tool,
		roleVariant: true,
		description,
		parameters: declared.parameters,
		validationParameters: declared.validationParameters,
		validationHint: (failure: Parameters<NonNullable<ToolDefinition["validationHint"]>>[0]) =>
			[refusedFields(tool.name, failure), declared.hint(failure), tool.validationHint?.(failure)]
				.filter(Boolean)
				.join("\n\n") || undefined,
	};
	if (tool.name === "agent") {
		return {
			...base,
			// The delegation rules ask `notify` to be told (never sleep or poll), so the loadout keeps it whenever agent is active.
			// A lean child gets no such rules and only messages its parent: it has `notify` only when its profile lists it.
			...(envFlag(process.env, LEAN_ENV) ? {} : { companionTools: ["notify"] }),
			// A foreground child stopped by Esc still returns its record and spend once its process is down.
			abortGraceMs: FOREGROUND_ABORT_GRACE_MS,
			async execute(id, params, signal, onUpdate, ctx) {
				const { reason, ...fields } = params as Record<string, unknown>;
				if (fields[TASKS_FIELD] === undefined) return tool.execute(id, params, signal, onUpdate, ctx);
				return runBatch(tool, id, fields, typeof reason === "string" ? reason : undefined, { signal, onUpdate, ctx });
			},
			// A batch lists its goals; a single task draws as the task tool does.
			display(input) {
				if (!batchOf(input.args)) return tool.display?.(input);
				const goals = batchGoals(input.args).map((goal, index) => `${index + 1}. ${goal}`);
				return textResultDisplay(
					{
						title: "Agent",
						summary: `task ×${batchOf(input.args)?.length}`,
						subjects: goals,
						kind: "agent",
						blocks: [],
					},
					input,
				);
			},
			renderCall(args, theme, context) {
				if (batchOf(args)) return new Text(batchCallText(args), 0, 0);
				return tool.renderCall?.(args, theme, context) ?? new Text("Agent", 0, 0);
			},
			renderResult(result, options, theme, context) {
				const batch = batchOf(context?.args) ?? (isRecord(result.details) && Array.isArray(result.details.batch));
				const own = batch ? undefined : tool.renderResult?.(result, options, theme, context);
				return (
					own ??
					new Text(
						result.content
							.filter((part) => part.type === "text")
							.map((part) => part.text)
							.join("\n"),
						0,
						0,
					)
				);
			},
		} as ToolDefinition;
	}
	return base as ToolDefinition;
}
