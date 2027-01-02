import { Type, type Static } from "typebox";
import { Compile } from "typebox/compile";
import { Value } from "typebox/value";
import { StringEnum } from "./schema.ts";

/** The judge's answer to a gate question: the decision, its stable reason code and the facts the reply text needs. */
const closed = { additionalProperties: false } as const;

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
 * program the sentence names, empty when it names none) and `unjoined` (`true` for a write after a `cd` joined by `;`);
 * `credential.read` and `credential.vendor` (asks) carry `found` (the path or command that reads the store) and, for
 * another tool's store, `store` (its id: `claude-code`, `codex`, `opencode`, `copilot`, `gemini`); `credential.vendor`
 * is a vendor store the user has not allowed for the session; `mcp.call` carries `action` (`mcp.destructive`, `mcp.read`
 * or `mcp.write`) and, as an ask, the browser `findings`.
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
	"credential.read",
	"credential.vendor",
	"mcp.call",
] as const;
export const GateCodeSchema = StringEnum(GATE_CODES);
export type GateCode = Static<typeof GateCodeSchema>;

/** One place a shell command reads or writes, as the command spells it, for the dialog. */
export const ShellPlaceSchema = Type.Object({ kind: StringEnum(["read", "write"]), raw: Type.String() }, closed);
export type ShellPlace = Static<typeof ShellPlaceSchema>;

/** What a shell question found: the action class, what its targets add, which of those ask in the mode, and the places. */
export const ShellDetailSchema = Type.Object(
	{
		/** `shell` or `shell.destructive`. */
		action: Type.String(),
		/** The command is destructive. */
		destructive: Type.Boolean(),
		/** Classes the command adds (`shell.catastrophic`, `shell.publish`), and its targets (`file.outside`, `read.outside`) after the source policy's allowances. */
		classes: Type.Array(Type.String()),
		/** The classes of `classes` that ask in the question's mode: they join the dialog. */
		asks: Type.Array(Type.String()),
		/** Reasons that force an ask (`shell.target`: a target the check cannot place). */
		reasons: Type.Array(Type.String()),
		/** The places the source policy reports, then the ones the command writes; listed in the dialog when a class is added. */
		places: Type.Array(ShellPlaceSchema),
	},
	closed,
);
export type ShellDetail = Static<typeof ShellDetailSchema>;

/**
 * One thing a browser MCP call does beyond driving pages: `control` (a `browser.control` ask), `cookies` (a
 * `browser.cookies` ask) or `upload` (a file from outside the workspace sent to a page, an `upload.outside` ask). `form`
 * says which (`cdp`: raw CDP, `subject` its methods; `script`: a page script, `subject` its source; `attach`;
 * `chrome-path`: `subject` the program; `cdp-download`: `subject` the method, `detail` the folder; `cdp-wrap`: `subject`
 * the method; `upload`: `subject` the file, canonical).
 */
export const BrowserFindingSchema = Type.Object(
	{
		kind: StringEnum(["control", "cookies", "upload"]),
		form: StringEnum(["cdp", "script", "attach", "chrome-path", "cdp-download", "cdp-wrap", "upload"]),
		subject: Type.String(),
		detail: Type.Optional(Type.String()),
	},
	closed,
);
export type BrowserFinding = Static<typeof BrowserFindingSchema>;

export const GateAnswerSchema = Type.Object(
	{
		decision: GateDecisionSchema,
		/** Present unless the decision is `allow`; an `mcp.call` answer always carries it, with the call's class. */
		code: Type.Optional(GateCodeSchema),
		params: Type.Optional(Type.Record(Type.String(), Type.String())),
		/** The decision holds only when the host confirms this fact; otherwise the call is allowed. */
		needs: Type.Optional(GateNeedSchema),
		/** What a shell question found (present for `shell-mode` answers). */
		shell: Type.Optional(ShellDetailSchema),
		/** What a browser MCP call does beyond driving pages (present for an `mcp.call` ask). */
		findings: Type.Optional(Type.Array(BrowserFindingSchema)),
	},
	closed,
);
export type GateAnswer = Static<typeof GateAnswerSchema>;

let gateAnswerChecker: ReturnType<typeof Compile> | undefined;

export function parseGateAnswer(value: unknown): { ok: true; answer: GateAnswer } | { ok: false; error: string } {
	gateAnswerChecker ??= Compile(GateAnswerSchema);
	if (gateAnswerChecker.Check(value)) return { ok: true, answer: value as GateAnswer };
	const [first] = Value.Errors(GateAnswerSchema, value);
	return { ok: false, error: first ? `${first.instancePath || "/"}: ${first.message}` : "not a gate answer" };
}
