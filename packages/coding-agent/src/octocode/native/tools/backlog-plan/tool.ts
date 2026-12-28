import { AgentToolExecutionError } from "@octocodeai/octocode-agent-core";
import { isItemType, ITEM_TYPES } from "@octocodeai/octocode-contracts/backlogs";
import { visibleControls } from "@octocodeai/octocode-common/sanitize";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import type { FeatureSetup, FeatureContext } from "../../../../core/features/index.ts";
import { timedTool } from "../../../render/rows.ts";
import { withReason } from "../../../shared/reason.ts";
import { type Backlog, type BacklogOptions, openBacklogWhenReady } from "../../../backlog/context.ts";
import {
	ADD_ENTRY_FIELDS,
	EDIT_ENTRY_FIELDS,
	entryAccepted,
	ITEM_FIELDS,
	normalizeEntry,
	type PLAN_OPS,
	planAccepted,
	planParameters,
	WORK_FIELDS,
} from "../../../backlog/plan-schema.ts";
import { completionInput, parseJsonStrings } from "../../../backlog/tool-arguments.ts";
import { batchAdd, batchUpdate, refuseUnknown } from "../../../backlog/tool-batch.ts";
import {
	filterFor,
	undeclaredListFields,
	type ListArguments,
	listFields,
	listParams,
	runList,
	runStat,
} from "../../../backlog/tool-list.ts";
import { backlogRenderers } from "../../../backlog/tool-render.ts";
import { type RunParams, runBacklog } from "../../../backlog/tool-run.ts";
import { checkedEntry, type LinkArgument, linkInput } from "../../../backlog/tool-schema.ts";
import { oneWrite } from "../../../backlog/tool-support.ts";
import { BatchAbortedError } from "../../../shared/batch.ts";
import { backlogPlanPrompt } from "../../../backlog/tool-text.ts";
import { addSteps, stepGoals } from "../../../backlog/plan-steps.ts";
import { itemHead } from "../../../backlog/format.ts";
import { resolveStaleWrite } from "../../../backlog/stale-write.ts";
import { staleConflict } from "../../../backlog/stale-audit.ts";
import { textResult } from "../../../shared/util.ts";
import type { FinishItem } from "../../../backlog/completion-gate.ts";

type Write = "add" | "edit";
/** One `items` entry: the fields of a single add or edit. */
type Entry = Omit<RunParams, "op" | "links" | "limit" | "offset" | "changes"> & {
	links?: LinkArgument[];
	steps?: unknown;
	version?: number;
};
type Params = ListArguments & { op: (typeof PLAN_OPS)[number]; items?: Array<Record<string, unknown>> };
/** An item just added for work already finished, and the completion that finishes it. */
interface Finished {
	ref: string;
	completion: Record<string, unknown>;
}

const LIST_FILTERS = Object.keys(listFields);
const ALL_FILTERS = [...LIST_FILTERS, ...Object.keys(undeclaredListFields)];
/** A work field in an entry reaches `write`, which names the `backlog` operation that takes it. */
const WORK = Object.keys(WORK_FIELDS);
const ENTRY_FIELDS: Record<Write, readonly string[]> = {
	add: [...ADD_ENTRY_FIELDS, ...WORK],
	edit: [...EDIT_ENTRY_FIELDS, ...WORK],
};
/** The fields a refusal names: the declared ones (the `backlog` fields are answered, not offered). */
const SHOWN: Record<Write, readonly string[]> = { add: ADD_ENTRY_FIELDS, edit: EDIT_ENTRY_FIELDS };
const EXAMPLE: Record<Write, string> = { add: "{title, goal, why}", edit: "{id, priority}" };

/**
 * `backlogPlan`: planning and triage. `add` proposes items, `edit` changes their fields, `list` finds them. A session
 * works an item far more often than it plans, so `backlog` carries the work operations and this tool the rest; a
 * subagent registers it without declaring it, unless it is a read-only role that lists items (it reports follow-ups, its coordinator files them).
 */
export function registerBacklogPlanTool(
	api: FeatureSetup,
	options: BacklogOptions & {
		changed?: (ctx: FeatureContext) => void;
		/** Finishes an item added with its completion, by the same checks as `backlog` op done; without it an add takes no completion. */
		finish?: FinishItem;
	},
): void {
	const subagent = options.isSubagent;
	// A subagent's items are proposals: its coordinator finishes them.
	const finishItem = subagent ? undefined : options.finish;
	const { ops, ...prompt } = backlogPlanPrompt();
	const parameters = planParameters(ops);
	const accepted = planAccepted(parameters);
	api.tools.register(
		timedTool({
			name: "backlogPlan",
			roleVariant: true,
			label: "Backlog plan",
			...prompt,
			defaultActive: !subagent,
			parameters,
			validationParameters: withReason(accepted),
			// A refused `items` names the entry's fields, as an `items` entry the tool itself refuses does.
			validationHint: (failure) =>
				failure.properties.some((key) => key === "items" || key.startsWith("items"))
					? `items takes one entry per item. add: ${SHOWN.add.join(", ")}. edit: ${SHOWN.edit.join(", ")}. Example: items [${EXAMPLE.add}].`
					: undefined,
			// A `list` or `stat` runs beside other reads; a write runs alone in its message and after every earlier write.
			concurrency: (args) => (args.op === "list" || args.op === "stat" ? "shared" : "exclusive"),
			async execute(_id, params, signal, _onUpdate, ctx) {
				signal?.throwIfAborted();
				// `reason` is every native call's purpose (`shared/reason.ts`), never the item's why.
				const { reason: _reason, ...parsed } = parseJsonStrings(params as Params & { reason?: string });
				const args =
					parsed.op === "add" || parsed.op === "edit"
						? (normalizeEntry(parsed as Record<string, unknown>) as Params)
						: parsed;
				const given = Object.entries(args)
					.filter(([key, value]) => key !== "op" && value !== undefined)
					.map(([key]) => key);
				if (args.op === "list" || args.op === "stat")
					return list(await openBacklogWhenReady(ctx, options, signal), args, given);
				const op = args.op;
				let result;
				const finished: Finished[] = [];
				try {
					result = await oneWrite(async () => {
						signal?.throwIfAborted();
						return written(await openBacklogWhenReady(ctx, options, signal), args, op, given, finished, signal);
					});
				} catch (error) {
					if (error instanceof BatchAbortedError && (error.result.details.applied || error.result.details.uncertain))
						refreshAfterAbort(ctx);
					throw error;
				}
				// `done` takes the write queue itself, and runs hooks and checks, so it follows the adds.
				const lines: string[] = [];
				if (finishItem) {
					for (const [index, { ref, completion }] of finished.entries()) {
						try {
							signal?.throwIfAborted();
							lines.push(await finishItem(ref, completion, ctx, signal));
						} catch (error) {
							if (!signal?.aborted && !(error instanceof Error && error.name === "AbortError")) {
								lines.push(`${ref} was added but is not done; finish it with backlog op done: ${errorMessage(error)}`);
								continue;
							}
							// Every add has committed. A completion interrupted in progress may also have committed.
							const inspect = finished.slice(index).map((entry) => entry.ref);
							const receipt = [
								result.content[0]?.text,
								...lines,
								`Completion cancelled. Items were added. Check ${inspect.join(", ")} before retrying backlog done.`,
							].join("\n");
							const failure = new AgentToolExecutionError(receipt, {
								...textResult(receipt, { status: "aborted", operation: "completion", inspect }),
								isError: true,
							});
							failure.name = "AbortError";
							refreshAfterAbort(ctx);
							throw failure;
						}
					}
				}
				options.changed?.(ctx);
				if (!lines.length) return result;
				const text = [result.content[0]?.text ?? "", ...lines].join("\n");
				return { ...result, content: [{ type: "text" as const, text }] };
			},
			...backlogRenderers("Backlog plan"),
		}),
	);

	/** A view notification must not erase the durable receipt for a cancelled write or completion. */
	function refreshAfterAbort(ctx: FeatureContext): void {
		try {
			options.changed?.(ctx);
		} catch {
			// The original interruption and its receipt take precedence.
		}
	}

	/** `list` or `stat`: their own filters only, so an item field sent as a filter is answered with the filter that reads it. */
	function list(backlog: Backlog, args: Params, given: readonly string[]) {
		const other = given.filter((key) => !ALL_FILTERS.includes(key));
		if (other.length) {
			const instead = other.map((key) => filterFor(key)).filter(Boolean);
			throw new Error(
				`${args.op} does not take ${other.join(", ")}: ${instead.length ? `use ${instead.join(", ")}` : `its filters are ${LIST_FILTERS.join(", ")}`}.`,
			);
		}
		const { op, items: _items, ...filters } = args;
		return (op === "stat" ? runStat : runList)(backlog, listParams(filters));
	}

	/**
	 * `add` or `edit`: each entry of `items` is one store write with every store check. One entry answers as that
	 * write does; several answer with a line each, and a refused one does not stop the rest. An added entry that carries
	 * its completion joins `finished`.
	 */
	async function written(
		backlog: Backlog,
		args: Params,
		op: Write,
		given: readonly string[],
		finished: Finished[],
		signal?: AbortSignal,
	) {
		const beside = given.filter((key) => key !== "items");
		const filters = beside.filter((key) => ALL_FILTERS.includes(key));
		if (filters.length) throw new Error(`${op} does not take ${filters.join(", ")}: list filters.`);
		const unknown = beside.filter((key) => !ITEM_FIELDS.includes(key) && !(key in WORK_FIELDS) && key !== "links");
		const misplaced = beside.filter((key) => !ENTRY_FIELDS[op].includes(key));
		if (unknown.length || misplaced.length)
			throw new Error(
				`Unknown backlogPlan fields: ${[...new Set([...unknown, ...misplaced])].join(", ")}. ${op} takes items, one entry per item: ${SHOWN[op].join(", ")}.`,
			);
		// Item fields belong in an entry. A call that writes them beside `items` (a shape models send) is read as
		// meant: they are every entry's defaults, and without `items` they are the one entry.
		const defaults = Object.fromEntries(beside.map((key) => [key, (args as Record<string, unknown>)[key]]));
		const own = op === "add" ? "title" : "id";
		if (args.items !== undefined && defaults[own] !== undefined)
			throw new Error(`${op} with items takes no ${own} beside them: each entry carries its own ${own}.`);
		const items = args.items ?? (beside.length ? [{}] : []);
		if (!Array.isArray(items) || items.length === 0)
			throw new Error(`${op} needs items, one entry per item: items [${EXAMPLE[op]}].`);
		const allowed = ENTRY_FIELDS[op];
		const entry = (fields: Record<string, unknown>) =>
			checkedEntry(entryAccepted, parseJsonStrings({ ...defaults, ...fields })) as Entry;
		/** One write; an entry of finished work is added as a quick item to do, then left for `finish`. */
		const one = async (fields: Entry) => {
			const { completion, ...rest } = fields;
			const records = op === "add" && finishItem !== undefined && completion !== undefined;
			const asItem = records ? quickRecord(rest, completion) : fields;
			const result = await backlog.store.transactionWhenReady(() => write(backlog, op, asItem), signal);
			const ref = (result.details as { item?: { ref: string } }).item?.ref;
			if (records && ref) finished.push({ ref, completion });
			return result;
		};
		if (items.length === 1) {
			const normalized = normalizeEntry(items[0]);
			refuseUnknown(normalized, allowed, "items", SHOWN[op]);
			return one(entry(normalized));
		}
		return op === "add"
			? batchAdd(
					items,
					allowed,
					"items",
					(fields, earlier) => one(earlier(entry(fields))),
					SHOWN[op],
					signal,
					normalizeEntry,
				)
			: batchUpdate(
					items,
					allowed,
					"items",
					(fields) => one(entry(fields)),
					SHOWN[op],
					signal,
					undefined,
					normalizeEntry,
				);
	}

	/** The item an entry of finished work is added as; an unreadable completion is refused before anything is written. */
	function quickRecord(entry: Entry, completion: unknown): Entry {
		if (entry.size === "standard")
			throw new Error(
				"completion records quick work: leave size out, or add the item and finish it with backlog op done.",
			);
		if (entry.state === "ongoing" || entry.state === "backlog")
			throw new Error(`completion finishes the item: leave out state ${entry.state}.`);
		completionInput(completion);
		return { ...entry, size: "quick", state: "todo" };
	}

	/** One entry as the store write it is; the fields `backlog` owns are refused with its operation. */
	function write(backlog: Backlog, op: Write, entry: Entry) {
		const work = Object.keys(entry).filter((key) => key in WORK_FIELDS);
		if (work.length)
			throw new Error(
				`backlogPlan does not take ${work.join(", ")}: use backlog with op ${work.map((key) => WORK_FIELDS[key]).join(", ")}.`,
			);
		if (entry.state === "done")
			throw new Error("backlogPlan does not finish an item: use backlog with op done and its completion.");
		if (entry.type !== undefined && !isItemType(entry.type))
			throw new Error(`Unknown item type ${visibleControls(entry.type)}: use ${ITEM_TYPES.join(", ")}.`);
		const { links, steps, ...fields } = entry;
		const goals = steps === undefined ? [] : stepGoals(steps);
		// An edit that only adds steps changes no item field: the steps are its whole write.
		const stepsOnly =
			op === "edit" && goals.length > 0 && Object.keys(fields).every((key) => key === "id" || key === "version");
		const result = stepsOnly
			? stepsTarget(backlog, fields.id, fields.version)
			: runBacklog(
					backlog,
					{
						...fields,
						...(links !== undefined ? { links: linkInput(links, backlog.store.repo) } : {}),
						op: op === "add" ? "add" : "update",
					},
					{ subagent, word: op, steps: goals.length > 0 },
				);
		const ref = (result.details as { item?: { ref: string } }).item?.ref;
		if (!goals.length || !ref) return result;
		const line = addSteps(backlog, ref, goals);
		return { ...result, content: [{ type: "text" as const, text: `${result.content[0]?.text ?? ""}\n${line}` }] };
	}

	/** The item an edit adds steps to, checked like any edit: it exists and `version`, when given, is current. */
	function stepsTarget(backlog: Backlog, id: string | undefined, version: number | undefined) {
		const item = id ? backlog.store.get(id) : undefined;
		if (!item) throw new Error(id ? `No backlog item ${id}.` : 'edit needs an id, e.g. "B12".');
		if (version !== undefined && version !== item.version) {
			const stale = resolveStaleWrite(backlog, item, version, "edit", ["steps"]);
			if (!stale) throw new Error(staleConflict(backlog, item, version));
			return textResult(`Updated ${itemHead(item)} v${item.version}\n${stale.warning(item)}`, { item });
		}
		return textResult(`Updated ${itemHead(item)} v${item.version}`, { item });
	}
}
