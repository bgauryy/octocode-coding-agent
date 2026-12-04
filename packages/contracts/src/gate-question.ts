import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { StringEnum } from "./schema.ts";

/**
 * The question the TypeScript host puts to the Rust permission judge and its answer: the decision of one family of the
 * `GATE_STEPS` pipeline (`permission/judge.ts`). Rust returns a decision, a stable reason code and the parameters the
 * reply text needs; the text itself is a tool reply and stays in TypeScript, which renders the sentence for the code.
 * The host collects the facts where the rule collected them. The Rust mirror is `crates/octocode-core-contracts/src/gate.rs`;
 * the fixtures in `crates/octocode-core-contracts/fixtures/gate/` are written by `test/gate-question.test.ts`.
 */

const closed = { additionalProperties: false } as const;

export const GATE_FAMILIES = [
	"git-state",
	"isolated-tree",
	"isolated-shell",
	"role-file-write",
	"plan-tool",
	"shell-mode",
	"role-shell",
] as const;
export const GateFamilySchema = StringEnum(GATE_FAMILIES);
export type GateFamily = Static<typeof GateFamilySchema>;

/** A subagent in the shared tree leaves git state alone; the main session is asked before it discards work a peer may hold. */
export const GitStateFactsSchema = Type.Object(
	{
		/** This process is a subagent (`OCTOCODE_SUBAGENT`). */
		subagent: Type.Boolean(),
		/** The subagent works in its own worktree (`OCTOCODE_TEAM_WORKSPACE` is set). */
		isolated: Type.Boolean(),
		/** The host can tell whether another live session shares the checkout (the answer may then `need` that fact). */
		peersKnown: Type.Boolean(),
		/** The host can tell whether this session is a proxy in a linked worktree (the answer may then `need` that fact). */
		orchestratorKnown: Type.Boolean(),
	},
	closed,
);
export type GitStateFacts = Static<typeof GitStateFactsSchema>;

/** A path a write tool is about to change: as the call spells it, and where it lands (resolved as the tool resolves it, symlinks followed). */
export const ChangedPathSchema = Type.Object({ path: Type.String(), target: Type.String() }, closed);
export type ChangedPath = Static<typeof ChangedPathSchema>;

/** The tree an isolated child may not change, and where it may write inside it. */
export const IsolatedTreeFactsSchema = Type.Object(
	{
		/** The parent's main tree, canonical (`isolatedMainTree`). */
		mainTree: Type.String(),
		/** The child's scratch folder (`OCTOCODE_AGENT_SCRATCH`), canonical: writable although it lives in the main tree. */
		scratch: Type.Optional(Type.String()),
		/** What the call changes, in the order the tool names it; the host resolves each path (it knows the tool's spelling rules and the disk). */
		changes: Type.Array(ChangedPathSchema),
	},
	closed,
);
export type IsolatedTreeFacts = Static<typeof IsolatedTreeFactsSchema>;

/**
 * An isolated child's shell command: Rust reads the command (what it writes, the repository it changes, the refs it moves)
 * and resolves every path it names as the shell does (`..` after the symlinks before it), against the child's own
 * directory. The question's `input` is the tool input (`{ command }`).
 */
export const IsolatedShellFactsSchema = Type.Object(
	{
		/** The child's working directory, as the call runs in it. */
		cwd: Type.String(),
		/** The home folder a `~` word expands from (`os.homedir()`). */
		home: Type.String(),
		/** The parent's main tree, canonical (`isolatedMainTree`). */
		mainTree: Type.String(),
		/** The main tree as the team workspace variable spells it: a command that names it, in either spelling, is read as naming the tree. */
		mainSpelled: Type.String(),
		/** The child's scratch folder (`OCTOCODE_AGENT_SCRATCH`), canonical: writable although it lives in the main tree. */
		scratch: Type.Optional(Type.String()),
		/** The names set in the environment the command runs in: an assignment to one may change what a program does. */
		envNames: Type.Array(Type.String()),
		/** `CDPATH` is set to something there, so a bare `cd name` may go elsewhere than `./name`. */
		cdPath: Type.Boolean(),
	},
	closed,
);
export type IsolatedShellFacts = Static<typeof IsolatedShellFactsSchema>;

/**
 * Where a read-only role may write: the facts `mayWrite` reads (`permission/read-only-role.ts`). Rust resolves each path as
 * the file tool does (`resolveToolPath`, symlinks followed) and decides whether the role may write it.
 */
export const RoleFileWriteFactsSchema = Type.Object(
	{
		cwd: Type.String(),
		home: Type.String(),
		/** The child's scratch folder as `OCTOCODE_AGENT_SCRATCH` spells it. */
		scratch: Type.Optional(Type.String()),
		/** The workspace's `.octocode/agent` folder (`workspacePaths(cwd).agent`). */
		agentDir: Type.String(),
		/** The workspace's `.octocode/agent/temp` folder (`workspacePaths(cwd).temp`). */
		tempDir: Type.String(),
		/** The name of the throwaway folder, under `agentDir` and under a topic's folder (`AGENT_FOLDERS.tmp`). */
		tmpFolder: Type.String(),
		/** The folder of `tempDir` that holds session data, which the role may not write. */
		sessionsFolder: Type.String(),
		/** The entries of `agentDir` a later session loads or that hold Octocode's state, folded (`loadedFromAgentDir`). */
		agentStateNames: Type.Array(Type.String()),
		/** A folded entry name that starts like this is state too (the event view's lock and temporary files). */
		agentStatePrefix: Type.String(),
		/** The paths the call changes, as it spells them. */
		changes: Type.Array(Type.Object({ path: Type.String() }, closed)),
	},
	closed,
);
export type RoleFileWriteFacts = Static<typeof RoleFileWriteFactsSchema>;

/**
 * What the host knows of the tool while planning: who owns it and whether a connected server declares it a read. A native
 * `bash`, or a native `notify` that waits on a command, runs only when the command is a foreground read-only one; its
 * environment is the `envNames` and `cdPath` (the reading of a command depends on them).
 */
export const PlanToolFactsSchema = Type.Object(
	{
		/** The tool is native (not an extension's or an MCP server's). */
		native: Type.Boolean(),
		/** The tool is the MCP feature's own (`builtin:mcp`). */
		mcpFeature: Type.Boolean(),
		/** The tool is declared read-only by an enabled, connected server entry. */
		mcpRead: Type.Boolean(),
		/** The names set in the environment a shell command runs in (an assignment to one may change what a program does); absent: the judge's own. */
		envNames: Type.Optional(Type.Array(Type.String())),
		/** `CDPATH` is set to something there, so a bare `cd name` may go elsewhere than `./name`. */
		cdPath: Type.Optional(Type.Boolean()),
	},
	closed,
);
export type PlanToolFacts = Static<typeof PlanToolFactsSchema>;

/** Where Octocode keeps its state and the credentials it reads (`stateStores` in `permission/file-access.ts`), canonical. */
export const StateStoresSchema = Type.Object(
	{
		/** The Octocode home and the agent directory: a change under them is refused, apart from the child's own worktree. */
		homes: Type.Array(Type.String()),
		/** The global agent state, the agents-communication database and the fallback folders' credential files. */
		always: Type.Array(Type.String()),
		/** The global agent state folders whose `tmp/` and `temp/` scratch is data. */
		scratch: Type.Array(Type.String()),
	},
	closed,
);
export type StateStores = Static<typeof StateStoresSchema>;

/** The curated `MEMORY.md` files (`permission/memory-files.ts`), canonical. */
export const MemoryFilesSchema = Type.Object(
	{
		globalFile: Type.String(),
		workspaceFile: Type.String(),
		workspaceRoot: Type.String(),
		/** This process is a subagent: the reply says its memory is read-only. */
		subagent: Type.Boolean(),
	},
	closed,
);
export type MemoryFiles = Static<typeof MemoryFilesSchema>;

/**
 * A shell command under a permission mode: Rust reads the command (what it writes, whether it is destructive) and decides
 * where each write lands (`permission/shell/write-targets.ts`, `file-access.ts`, `gate/classify.ts`). The question's
 * `input` is the tool input (`{ command }`).
 */
export const ShellModeFactsSchema = Type.Object(
	{
		/** The permission mode: `manual`, `workspace`, `full` or `bypass`. */
		mode: Type.String(),
		/** The classes a session grant or a spawn grant already covers. */
		grants: Type.Array(Type.String()),
		cwd: Type.String(),
		/** `os.homedir()`. */
		home: Type.String(),
		/** An operating-system sandbox wraps shell commands, so a command run outside it asks in every mode but `bypass`. */
		commandSandbox: Type.Boolean(),
		/** The workspace root (`workspaceRoot(cwd)`), canonical; absent when the folder has no checkout of its own. */
		workspace: Type.Optional(Type.String()),
		/** This process's own isolated worktree (`ownWorktreeRoot`), canonical. */
		ownWorktree: Type.Optional(Type.String()),
		/** `canonicalPath(getOctocodeHome())`: a command that names a folder holding it is read as reaching for it. */
		octocodeHome: Type.String(),
		stores: StateStoresSchema,
		memory: MemoryFilesSchema,
		/** The places the source policy already reports as write targets, as the call spells them (null: it could not place one). */
		known: Type.Array(Type.Union([Type.String(), Type.Null()])),
		/** The names set in the environment the command runs in: an assignment to one may change what a program does. */
		envNames: Type.Array(Type.String()),
		/** `CDPATH` is set to something there, so a bare `cd name` may go elsewhere than `./name`. */
		cdPath: Type.Boolean(),
	},
	closed,
);
export type ShellModeFacts = Static<typeof ShellModeFactsSchema>;

/**
 * A read-only role's shell command (the shell branch of `permission/read-only-role.ts`): where the role may write, the
 * workspace root and the folders that are throwaway outside it, and the environment the command runs in. Rust reads the
 * command and decides; the question's `input` is the tool input (`{ command }`, or a PowerShell line with `type`).
 */
export const RoleShellFactsSchema = Type.Object(
	{
		cwd: Type.String(),
		/** The home folder (`os.homedir()`): its dotfiles run in later sessions, so a write there is refused. */
		home: Type.String(),
		/** The workspace root (`workspaceRoot(cwd) ?? path.resolve(cwd)`). */
		root: Type.String(),
		/** `os.tmpdir()`: under home, still writable. */
		osTmp: Type.String(),
		/** Where the role may write outside the workspace and home: the temporary folders and devices. */
		throwaway: Type.Array(Type.String()),
		/** The child's scratch folder as `OCTOCODE_AGENT_SCRATCH` spells it. */
		scratch: Type.Optional(Type.String()),
		agentDir: Type.String(),
		tempDir: Type.String(),
		tmpFolder: Type.String(),
		sessionsFolder: Type.String(),
		agentStateNames: Type.Array(Type.String()),
		agentStatePrefix: Type.String(),
		envNames: Type.Array(Type.String()),
		cdPath: Type.Boolean(),
	},
	closed,
);
export type RoleShellFacts = Static<typeof RoleShellFactsSchema>;

const question = <F extends string, T extends ReturnType<typeof Type.Object>>(family: F, facts: T) =>
	Type.Object(
		{ family: Type.Literal(family), tool: Type.String({ minLength: 1 }), input: Type.Optional(Type.Unknown()), facts },
		closed,
	);

export const GateQuestionSchema = Type.Union([
	question("git-state", GitStateFactsSchema),
	question("isolated-tree", IsolatedTreeFactsSchema),
	question("isolated-shell", IsolatedShellFactsSchema),
	question("role-file-write", RoleFileWriteFactsSchema),
	question("plan-tool", PlanToolFactsSchema),
	question("shell-mode", ShellModeFactsSchema),
	question("role-shell", RoleShellFactsSchema),
]);
export type GateQuestion = Static<typeof GateQuestionSchema>;

export const GateDecisionSchema = StringEnum(["allow", "ask", "refuse"]);
export type GateDecisionClass = Static<typeof GateDecisionSchema>;

/** A fact the host still has to supply for the decision to stand (it is costly or may be absent): `peers` or `orchestrator`. */
export const GateNeedSchema = StringEnum(["peers", "orchestrator"]);
export type GateNeed = Static<typeof GateNeedSchema>;

/**
 * Stable reason codes. `git.shared-state` and `git.worktree-add` carry `what`; `git.worktree-add` also `by`
 * (`subagent` or `orchestrator`); `git.peer-session` carries `what`; `isolated.main-tree` carries `subject` for a file
 * change (no `kind`) and, for a shell command, `kind` (`shell-write`, `ref-move`, `cd`, `unplaceable`) and, for the first
 * two, `subject`; `role.file-write` carries `subject` (the path as the call spells it); `plan.blocked` carries nothing;
 * `shell.state-folder` carries `shown` (the path as the command spells it) and `real` (where it lands); `shell.memory-file`
 * carries `shown` and `subagent` (`true` or `false`); `shell.mode` (an ask) carries nothing; `role.shell` carries `kind`
 * (`powershell`, `exec`, `write`, `opaque`, `git`, `after-cd`, `swap`, `uncertain`, `awk`), `subject` (the form, file or
 * program the sentence names, empty when it names none) and `unjoined` (`true` for a write after a `cd` joined by `;`).
 */
export const GATE_CODES = [
	"git.shared-state",
	"git.worktree-add",
	"git.peer-session",
	"isolated.main-tree",
	"role.file-write",
	"plan.blocked",
	"shell.state-folder",
	"shell.memory-file",
	"shell.mode",
	"role.shell",
] as const;
export const GateCodeSchema = StringEnum(GATE_CODES);
export type GateCode = Static<typeof GateCodeSchema>;

/** What a shell question found: the action class, what its write targets add and the places it writes. */
export const ShellDetailSchema = Type.Object(
	{
		/** `shell`, `shell.destructive` or `shell.unsandboxed`. */
		action: Type.String(),
		/** The command is destructive (with `shell.unsandboxed` both ask). */
		destructive: Type.Boolean(),
		/** Classes the write targets add (`file.outside`). */
		classes: Type.Array(Type.String()),
		/** Reasons that force an ask (`shell.target`: a target the check cannot place). */
		reasons: Type.Array(Type.String()),
		/** The target the check cannot place is spelled with an expansion (not one that follows a `cd` it cannot follow). */
		dynamic: Type.Boolean(),
		/** A target lies in a file a later session loads. */
		protected: Type.Boolean(),
		/** The places the command writes, as it spells them, for the dialog. */
		targets: Type.Array(Type.String()),
	},
	closed,
);
export type ShellDetail = Static<typeof ShellDetailSchema>;

export const GateAnswerSchema = Type.Object(
	{
		decision: GateDecisionSchema,
		/** Present unless the decision is `allow`. */
		code: Type.Optional(GateCodeSchema),
		params: Type.Optional(Type.Record(Type.String(), Type.String())),
		/** The decision holds only when the host confirms this fact; otherwise the call is allowed. */
		needs: Type.Optional(GateNeedSchema),
		/** What a shell question found (present for `shell-mode` answers). */
		shell: Type.Optional(ShellDetailSchema),
	},
	closed,
);
export type GateAnswer = Static<typeof GateAnswerSchema>;

export function parseGateQuestion(value: unknown): { ok: true; question: GateQuestion } | { ok: false; error: string } {
	if (Value.Check(GateQuestionSchema, value)) return { ok: true, question: value };
	const [first] = Value.Errors(GateQuestionSchema, value);
	return { ok: false, error: first ? `${first.instancePath || "/"}: ${first.message}` : "not a gate question" };
}

export function parseGateAnswer(value: unknown): { ok: true; answer: GateAnswer } | { ok: false; error: string } {
	if (Value.Check(GateAnswerSchema, value)) return { ok: true, answer: value };
	const [first] = Value.Errors(GateAnswerSchema, value);
	return { ok: false, error: first ? `${first.instancePath || "/"}: ${first.message}` : "not a gate answer" };
}
