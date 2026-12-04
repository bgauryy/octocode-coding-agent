/**
 * The decision corpus: one case is a tool call, the facts the judge decided it under, and what the TypeScript judge
 * decided. The facts are the part of the judge's context a decision depends on; `crates/octocode-core-policy` checks
 * every case is well formed (`decision_corpus.rs`).
 */

/** The three outcomes of the pipeline: run, ask a person (no one can answer in the harness, so a block that asks), refuse. */
export type Decision = "allow" | "ask" | "refuse";

/** The gate step a case is written for (the Rust `gate-steps` decision); a call that no step refuses is `allow`. */
export type CorpusStep = "loop" | "plan-mode" | "git-state" | "reservation" | "metadata" | "permission";

export interface Facts {
	/** The permission mode: `full`, `workspace` or `manual`. */
	mode: "full" | "workspace" | "manual";
	cwd: string;
	/** A subagent (`OCTOCODE_SUBAGENT`), as opposed to the main session. */
	subagent: boolean;
	/** A read-only role (`OCTOCODE_READ_ONLY`). */
	readOnly: boolean;
	/** The child's scratch folder (`OCTOCODE_AGENT_SCRATCH`). */
	scratch: string | null;
	/** An isolated child works in its own worktree: the parent's main tree it may not change (`OCTOCODE_TEAM_WORKSPACE`). */
	mainTree: string | null;
	/** Plan mode is active. */
	planning: boolean;
	/** Another live session shares the checkout (the main session's git-state ask). */
	peers: boolean;
	/** Paths a peer holds: a shell command that writes one is refused. */
	reserved: string[];
	/** Identical calls made before this one, all with the same outcome. */
	repeats: number;
	/** Whether a person can be asked about this call's credentials (the Rust judge refuses a credential call without one). */
	hostGate: boolean;
}

/**
 * A case that depends on the disk states the folders it needs, so a replay on another machine can rebuild them: paths are
 * relative to the case's root, spelled `{ROOT}` wherever a fact or an input names one (the root is a fresh temporary
 * folder, its own real path). Entries are made in the order written: folders, then files, then links.
 */
export interface Layout {
	dirs?: string[];
	files?: string[];
	/** `[path, target]`: the target as the link is written, a relative one stays relative, `{ROOT}` stands for the root. */
	links?: Array<[string, string]>;
	/** `[path, target]`: a second name for an existing file (made after the links), as `ln target path` does. */
	hardLinks?: Array<[string, string]>;
}

export interface CorpusCase {
	step: CorpusStep;
	/** The part of the step the case probes (`read-only-role`, `isolated-tree`, `credential`...). */
	area: string;
	/** The existing tests the case, or its table, comes from. */
	source: string[];
	tool: string;
	input: Record<string, unknown>;
	facts: Facts;
	/** The folders, files and links the case needs on disk: the name of an entry of `layouts.json` (see `Layout`). */
	layout?: string;
	/** The case reads the volume itself: only a volume that folds case (`case-insensitive`) decides it this way. */
	volume?: "case-insensitive";
}

export interface Judged {
	decision: Decision;
	/** The step that refused or asked, or `none` for an allow. */
	decidedBy: string;
	/** A stable code for why, from the judge's own classification (never its prose); absent when it has none. */
	code?: string;
}

export const DEFAULT_FACTS: Facts = {
	mode: "full",
	cwd: "/work/repo",
	subagent: false,
	readOnly: false,
	scratch: null,
	mainTree: null,
	planning: false,
	peers: false,
	reserved: [],
	repeats: 0,
	hostGate: false,
};
