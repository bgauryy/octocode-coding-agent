import type { Usage } from "@octocodeai/octocode-ai";
import type { ChildNotices } from "./notices.ts";
import type { RanModel, UsageLimitRecord } from "./event-ran.ts";
import type { Compactions } from "./event-compactions.ts";

/** One step of a running child, for the parent's live row. */
export interface ChildProgress {
	/** Temporary provider wait. An empty string clears it without recording a tool or a model response. */
	modelWait?: string;
	/** A tool call it started (`→ bash ls`). */
	activity?: string | undefined;
	/** A step of its reasoning that is not a tool call: a thought's gist (`✻ …`) or its narration (`› …`) once a reply ends. */
	step?: string | undefined;
	/** The gist of the thinking it streams now; empty once that thinking ends. */
	thinking?: string | undefined;
	/** Its usage so far. */
	usage: Usage;
	/** The assistant reply that just ended (with its `provider`, `model` and `usage`): its model may have no pricing. */
	reply?: Record<string, unknown>;
	/** The model of that reply and, after a `retry.fallbackModels` switch to it, that switch. */
	ran?: RanModel;
	/** A usage limit ended its turn (its `USAGE_LIMIT_ENTRY`): the provider and when the limit resets. */
	usageLimit?: UsageLimitRecord;
	/** The latest screenshot a tool returned. */
	image?: { data: string; mimeType: string };
	/** A tool call the child could not run without the user's approval (it has no one to ask). */
	denied?: boolean;
	/** The child waits for the user's answer to a dialog (`true`), or that answer arrived (`false`). */
	waiting?: boolean;
	/** The child compacts its context now (`true`), or that compaction ended (`false`). */
	compacting?: boolean;
	/** Its compactions so far, sent when one ends. */
	compactions?: Compactions;
	/** Its warnings and errors so far, sent when a new one arrives. */
	notices?: ChildNotices;
	/** Model requests it has made so far (assistant replies, compaction summaries not counted); sent with each reply. */
	requests?: number;
	/** Its first model reply started (sent once per run), so the provider has written the prompt cache for its prefix. */
	responding?: boolean;
	/** It edited a file after its last passing `bash verify` run (`false` once a later run passed). */
	editedAfterVerify?: boolean;
}
