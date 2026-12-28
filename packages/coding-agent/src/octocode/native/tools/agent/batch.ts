import { type JsonObject, validateToolArguments } from "@octocodeai/octocode-ai";
import type { TSchema } from "typebox";
import type { ToolDefinition } from "../../../../core/features/index.ts";
import { errorMessage, isRecord } from "@octocodeai/octocode-contracts/guards";
import { declaresReason } from "../../../shared/reason.ts";
import { addUsage, emptyUsage } from "../../../shared/util.ts";
import { itemTitle } from "../../../render/item-titles.ts";
import { TASKS_FIELD, agentTaskBatch, agentReceiptState } from "../../../shared/agent-task-batch.ts";

type Execute = ToolDefinition["execute"];
type Result = Awaited<ReturnType<Execute>>;
type Fields = Record<string, unknown>;

/** The `tasks` property: entries are task-field objects, each validated by the task mode itself, so no field is spelled out here. */
export function tasksSchema(): TSchema & { description: string } {
	return {
		type: "array",
		items: { type: "object" },
		description: "Several; each needs task, overrides top-level fields",
	} as unknown as TSchema & { description: string };
}

/** Keep launch success distinct from a child's eventual outcome. */
function rowLabel(each: Outcome): string {
	if (!each.ok) return "error";
	const state = agentReceiptState(each.details, each.isError);
	return !state || state === "done" ? "ok" : state;
}

const textOf = (result: Result) =>
	result.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("\n");

interface Outcome {
	goal: string;
	ok: boolean;
	isError?: boolean;
	usage?: Result["usage"];
	text: string;
	details?: unknown;
}

/** Whether `args` is a task batch: render it as a list, not as one call. */
export const batchOf = (args: unknown): Fields[] | undefined => {
	const tasks = isRecord(args) ? args[TASKS_FIELD] : undefined;
	return Array.isArray(tasks) ? tasks.filter(isRecord) : undefined;
};

const EXCERPT_CHARS = 60;

/** An entry's label: its goal, else its item's title (as a spawn names the work), else a short task excerpt. Safe on partial streamed args. */
function entryLabel(merged: Fields): string {
	const { goal, item, task } = merged;
	if (typeof goal === "string" && goal.trim()) return goal;
	const title = typeof item === "string" ? itemTitle(item) : undefined;
	if (title) return title;
	const line = typeof task === "string" ? (task.trim().split("\n", 1)[0] ?? "") : "";
	if (line) return line.length > EXCERPT_CHARS ? `${line.slice(0, EXCERPT_CHARS - 1)}…` : line;
	return typeof item === "string" && item ? item : "(no goal)";
}

/**
 * An entry's fields: the top-level defaults under its own. A top-level `item` is never copied (every child would claim
 * the same item), and a top-level `goal` only fills an entry that names neither its own goal nor an item.
 */
function entryFields(defaults: Fields, entry: Fields): Fields {
	const { item: _item, goal, ...rest } = defaults;
	const inherits = goal !== undefined && entry.goal === undefined && entry.item === undefined;
	return { ...rest, ...(inherits ? { goal } : {}), ...entry };
}

/** Resolve the same per-entry defaults for execution and both display surfaces. */
export function batchGoals(args: unknown): string[] {
	const defaults = isRecord(args) ? args : {};
	return (batchOf(args) ?? []).map((entry) => entryLabel(entryFields(defaults, entry)));
}

/** The call line of a batch, one goal per entry; `tool.ts` wraps it, so the SDK entry does not reach the TUI here. */
export function batchCallText(args: unknown): string {
	const lines = batchGoals(args).map((goal, index) => `  ${index + 1}. ${goal}`);
	return `Agent task ×${lines.length}\n${lines.join("\n")}`;
}

/**
 * Start every entry through the task mode's own `execute`, as separate calls: each is validated like a single call and
 * takes its own spawn ask, slot and reservations. One failure leaves the rest running; the result has one section per entry.
 */
export async function runBatch(
	tool: ToolDefinition,
	id: string,
	fields: Fields,
	reason: string | undefined,
	call: {
		signal: AbortSignal | undefined;
		onUpdate: Parameters<Execute>[3];
		ctx: Parameters<Execute>[4];
		validationHint?: ToolDefinition["validationHint"];
	},
): Promise<Result> {
	const batch = agentTaskBatch(fields);
	if (!batch) throw new Error("tasks must be a non-empty array of task objects.");
	const { tasks, defaults } = batch;
	const allowed = new Set(
		Object.keys(isRecord(tool.parameters) ? ((tool.parameters as { properties?: Fields }).properties ?? {}) : {}),
	);
	// Keep the original task order. Synchronous bursts share one update, and a completed
	// task cannot keep publishing stale progress while its siblings finish.
	const latest: string[] = [];
	const finished = new Set<number>();
	let queued = false;
	let publishError: { cause: unknown } | undefined;
	const announce = (index: number, text: string) => {
		if (publishError || !call.onUpdate || finished.has(index) || latest[index] === text) return;
		latest[index] = text;
		if (queued) return;
		queued = true;
		queueMicrotask(() => {
			queued = false;
			if (call.signal?.aborted || finished.size === tasks.length) return;
			try {
				call.onUpdate?.({
					content: [
						{
							type: "text",
							text: latest
								.map((line, i) => `#${i + 1} ${line}`)
								.filter(Boolean)
								.join("\n"),
						},
					],
					details: { batch: [] },
				});
			} catch (cause) {
				publishError = { cause };
			}
		});
	};
	// Each entry's goal, its own or the batch default: a row names it whether the entry ran, was refused or crashed.
	const goals = batchGoals(fields);
	const runs = tasks.map(async (entry, index): Promise<Outcome> => {
		const merged = entryFields(defaults, entry);
		const goal = goals[index] ?? "(no goal)";
		const foreign = Object.keys(entry).filter((field) => !allowed.has(field));
		if (foreign.length > 0) throw new Error(`does not take ${foreign.join(", ")}.`);
		const own: Fields = { ...merged };
		if (reason !== undefined && own.reason === undefined && declaresReason(tool.parameters)) own.reason = reason;
		const entryId = `${id}#${index + 1}`;
		let input: Fields;
		try {
			input = validateToolArguments(
				{
					name: "agent",
					description: tool.description,
					parameters: tool.parameters,
					validationHint: call.validationHint ?? tool.validationHint,
				},
				{ type: "toolCall", id: entryId, name: "agent", arguments: own as JsonObject },
			);
		} catch (error) {
			throw new Error(`Invalid agent call. ${errorMessage(error)}`, { cause: error });
		}
		const result = await tool.execute(
			entryId,
			input,
			call.signal,
			call.onUpdate ? (update) => announce(index, textOf(update)) : undefined,
			call.ctx,
		);
		return {
			goal,
			ok: true,
			isError: result.isError,
			usage: result.usage,
			text: textOf(result),
			details: result.details,
		};
	});
	const outcomes = await Promise.all(
		runs.map(async (run, index): Promise<Outcome> => {
			let outcome: Outcome;
			try {
				outcome = await run;
			} catch (error) {
				outcome = { goal: goals[index] ?? "(no goal)", ok: false, text: errorMessage(error) };
			}
			announce(index, rowLabel(outcome));
			finished.add(index);
			return outcome;
		}),
	);
	if (publishError) throw publishError.cause;
	const text = outcomes
		.map((each, index) => `#${index + 1} ${rowLabel(each)}: ${each.goal}\n${each.text}`)
		.join("\n\n");
	if (outcomes.every((each) => !each.ok)) throw new Error(text);
	const metered = outcomes.filter((each) => each.usage !== undefined);
	const usage = metered.length ? emptyUsage() : undefined;
	if (usage) for (const each of metered) addUsage(usage, each.usage);
	return {
		...(outcomes.every((each) => !each.ok || each.isError) ? { isError: true } : {}),
		...(usage ? { usage } : {}),
		content: [{ type: "text", text }],
		details: {
			...(outcomes.some((each) => isRecord(each.details) && each.details.unpriced === true) ? { unpriced: true } : {}),
			batch: outcomes.map(({ goal, ok, isError, details, text: message }) => ({
				goal,
				ok,
				...(isError ? { isError: true } : {}),
				...(ok ? { details } : { error: message }),
			})),
		},
	};
}
