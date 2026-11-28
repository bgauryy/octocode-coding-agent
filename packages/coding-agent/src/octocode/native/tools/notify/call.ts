import { hasDerivedReason } from "../../../shared/reason.ts";

/** The call fields these rewrites read. */
interface CallFields {
	op: string;
	event?: string;
	note?: string;
	reason?: string;
	filter?: { ref?: string };
	items?: (object | string)[];
}

/** The call's own words for what to do on the notice, else its reason when the model wrote one. */
export function withNote<T extends CallFields>(params: T): Omit<T, "reason"> {
	const { reason, ...rest } = params;
	if (rest.note?.trim() || reason === undefined || reason.trim() === "" || hasDerivedReason("notify", rest))
		return rest;
	return { ...rest, note: reason.trim() };
}

/**
 * `items: ["B12"]` on an `item.state` wait names the items it waits for: they become `filter.ref`. Ids beside a
 * `filter.ref`, ids on any other call, or an entry mixing ids and objects stay an error.
 */
export function withItemRefs<T extends CallFields>(params: T): T {
	const { items } = params;
	if (!items?.some((entry) => typeof entry === "string")) return params;
	const refs = items.filter((entry): entry is string => typeof entry === "string");
	if (
		refs.length !== items.length ||
		params.op !== "on" ||
		params.event !== "item.state" ||
		params.filter?.ref !== undefined
	)
		throw new Error(
			`${params.op} items holds objects, one per call; item ids as strings only work on { op: "on", event: "item.state", items: ["B12"], filter: { state: "done" } }, or put them in filter.ref.`,
		);
	const { items: _items, ...rest } = params;
	return { ...rest, filter: { ...params.filter, ref: refs.join(",") } } as unknown as T;
}
