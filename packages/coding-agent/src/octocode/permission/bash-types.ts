interface BashToken {
	raw: string;
	literal?: string;
	start: number;
	end: number;
}
/**
 * The command texts a source permission rule (`Bash(git push:*)`) is matched against, keeping the raw spelling: the whole
 * command, then the command after assignments and after each wrapper (`timeout`, `nice`, `xargs`…).
 */
export interface BashCandidates {
	candidates: string[];
	/** The token indexes of the commands the line may run. */
	executables: number[];
	/** A wrapper runs a command later or many times (`watch`, `find -exec`): a prefix allow cannot cover it. */
	prefixApprovalBlocked: boolean;
	/** The projection stopped at a wrapper form it does not read. */
	unsupported: boolean;
}

export interface BashCommand {
	raw: string;
	tokens: BashToken[];
	assignments: Array<{ name: string; raw: string }>;
	ambiguousRedirect: boolean;
	/** Directory prefixes this command may run in, relative to the parsed command's own directory (`""` is that directory itself); absent when a `cd` before it cannot be followed. */
	dirs?: string[];
	/** True for a `cd`, `pushd` or `popd`, also behind `builtin` or `command`. */
	movesDirectory?: boolean;
	/** The rule candidates: `allow` for an allow rule (assignments other than `NODE_ENV` add none), `strict` for the rest. */
	candidates: { strict: BashCandidates; allow: BashCandidates };
}
export interface BashFileTarget {
	kind: "read" | "write";
	raw: string;
	path?: string;
	uncertain?: string;
	policyOnly?: boolean;
	/** As `BashCommand.dirs`, for the command or redirect that names this target. */
	dirs?: string[];
	position: number;
}
export interface BashSyntax {
	wholeAllow: boolean;
	commands: BashCommand[];
	incomplete: boolean;
	/** Why the parse is incomplete: the first construct it does not model (a node type such as `heredoc_redirect`) or the parse limit it hit. */
	unsupported?: string;
	targets: BashFileTarget[];
}
