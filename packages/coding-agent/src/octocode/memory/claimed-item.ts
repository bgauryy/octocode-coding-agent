import { BACKLOG_ITEM_ENV, PARENT_SESSION_ENV } from "@octocodeai/octocode-common/env";
import type { FeatureContext } from "../../core/features/index.ts";
import { openBacklog } from "../backlog/context.ts";
import { asRecord } from "@octocodeai/octocode-contracts/guards";
import type { Item } from "../backlog/item.ts";
import { urlsIn } from "./urls.ts";

/** Items of one batched claim whose notes are looked up. */
const MAX_CLAIMED = 3;

/** What recall searches by when work on an item starts. */
export interface RecallSubject {
	/** The items, as the notice names them (`B7`, `B7, B8`). */
	item: string;
	/** Each item's title and tags. */
	titles: string[];
	goals: string[];
	/** Files, folders and URLs the items name. */
	places: string[];
}

function subjectOf(items: readonly Item[]): RecallSubject | undefined {
	if (items.length === 0) return undefined;
	return {
		item: items.map((item) => item.ref).join(", "),
		titles: items.map((item) => [item.title, ...item.tags].join(" ")),
		goals: items.map((item) => item.goal),
		places: items.flatMap((item) => [
			...item.paths,
			...urlsIn(
				[item.goal, item.why, item.plan, ...item.evidence, ...item.links.map((link) => JSON.stringify(link))].join(
					"\n",
				),
			),
		]),
	};
}

/** `item` while `session` works on it. */
const heldBy = (session: string, item: Item | undefined): Item | undefined =>
	item?.state === "ongoing" && item.assignee === session ? item : undefined;

type ItemContext = Pick<FeatureContext, "cwd" | "sessionManager">;
interface ItemOptions {
	isSubagent: boolean;
	env?: NodeJS.ProcessEnv;
}

/** The items of a `backlog` claim, single or batched, that this session now holds: a batch reports a refused entry and applies the rest. */
export function claimedSubject(
	ctx: ItemContext,
	input: Record<string, unknown>,
	options: ItemOptions,
): RecallSubject | undefined {
	if (input.op !== "claim") return undefined;
	const entries = Array.isArray(input.items) ? input.items.map((entry) => asRecord(entry).id) : [];
	const refs = [input.id, ...entries].filter((id): id is string => typeof id === "string").slice(0, MAX_CLAIMED);
	if (refs.length === 0) return undefined;
	const { store, session } = openBacklog(ctx, options);
	return subjectOf(refs.flatMap((ref) => heldBy(session, store.get(ref.trim())) ?? []));
}

/** The item a delegated child was started with, while its parent still holds it. */
export function delegatedSubject(ctx: ItemContext, options: ItemOptions): RecallSubject | undefined {
	const env = options.env ?? process.env;
	const ref = env[BACKLOG_ITEM_ENV];
	const parent = env[PARENT_SESSION_ENV];
	if (!options.isSubagent || !ref || !parent) return undefined;
	const item = heldBy(parent, openBacklog(ctx, options).store.get(ref));
	return item && subjectOf([item]);
}
