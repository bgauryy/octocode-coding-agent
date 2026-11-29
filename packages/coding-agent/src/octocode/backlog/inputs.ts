import type { CloseInput, EntityInput, ItemType } from "@octocodeai/octocode-contracts/backlogs";
import type { ListState, State } from "@octocodeai/octocode-contracts/snapshot";
import type { backlog } from "../../../../db/src/api.ts";

export interface AddInput extends EntityInput {
	note?: string;
	title: string;
	goal?: string;
	paths?: readonly string[];
	why?: string;
	evidence?: readonly string[];
	plan?: string;
	state?: State;
	priority?: number;
	tags?: readonly string[];
	/** The item this one came from (`B12`). */
	from?: string;
	/** `quick` for small work (only a coordinator or the user sets it); `standard` or unset for the rest. */
	size?: "quick" | "standard";
	createdBy: string;
	sourceSession?: string;
}

export interface UpdateInput extends EntityInput {
	title?: string;
	goal?: string;
	paths?: readonly string[];
	why?: string;
	evidence?: readonly string[];
	plan?: string;
	state?: State;
	priority?: number;
	tags?: readonly string[];
	/** The item this one came from (`B12`); null clears the link. */
	from?: string | null;
	/** `quick` or `standard`; refused on an ongoing item, except for the user. */
	size?: "quick" | "standard";
	note?: string;
	/** Close the item instead of completing it (a state of its own, with the reason). */
	close?: CloseInput;
	/** Refuse when the item changed since this version was read (a board holding a stale copy). */
	version?: number;
	/** The user's own edit: may change an item another live session holds (claiming it is still refused). */
	force?: boolean;
}

/** Which items to list; every set field must hold, and a list field matches when any entry does. */
export interface ListQuery {
	states?: readonly ListState[];
	query?: string;
	/** Only the items that came from this one (`B12`). */
	from?: string;
	/** Item ids (`B12`). */
	ids?: readonly string[];
	/** Text whose words all appear in the title. */
	title?: string;
	/** The items under this one (`B3`), at any depth. */
	parentId?: string;
	types?: readonly ItemType[];
	/** Priorities up to this one (0 is the most urgent). */
	maxPriority?: number;
	tags?: readonly string[];
	/** Files or folders (repository-relative) the items touch: see `matchPaths`. */
	paths?: readonly string[];
	/** Items that depend on one of these (`B12`). */
	dependsOn?: readonly string[];
	/** true: waits on a prerequisite that is missing or not done; false: none. */
	blocked?: boolean;
	/** Session ids holding the item. */
	assignees?: readonly string[];
	/** Epoch milliseconds: updated at or after. */
	updatedSince?: number;
	/** Epoch milliseconds: created at or after. */
	createdSince?: number;
	sort?: backlog.ItemSort;
	limit?: number;
	offset?: number;
}
