import path from "node:path";
import type { ChangeNotice, ChangeNoticePlan } from "@octocodeai/octocode-contracts/change-notice";

/** What each path's newest recorded writer said the change was for. */
type Reasons = ReadonlyMap<string, string>;

/** The agents that are this session's own children, so their edits read as theirs. */
type Children = ReadonlySet<string>;

const MAX_REASON = 100;

/** What a notice ends with: it is information unless the session edits these paths. */
const ACT = "Act only if you edit these paths.";

const by = (notice: ChangeNotice, reasons: Reasons, children: Children): string => {
	if (notice.actor !== "agent")
		return children.size > 0 ? "by your children or another process" : "by the user or another process";
	const reason = reasons.get(notice.path)?.replace(/\s+/g, " ").trim();
	const quoted = reason ? ` ("${reason.length > MAX_REASON ? `${reason.slice(0, MAX_REASON - 1)}…` : reason}")` : "";
	const names = notice.agents.map((agent) => (children.has(agent) ? `your child ${agent}` : agent));
	return `by ${names.join(", ")}${quoted}`;
};

const what = (notice: ChangeNotice): string => (notice.kind === "changed" ? "" : ` ${notice.kind}`);

function held(notice: ChangeNotice, reasons: Reasons, children: Children): string {
	const item = notice.item ? ` (${notice.item})` : "";
	const within = notice.heldPath !== notice.path ? ` in ${notice.heldPath}` : "";
	return `${notice.path}${within}${item}${what(notice)} ${by(notice, reasons, children)}${while_(notice)}`;
}

function related(notice: ChangeNotice, reasons: Reasons, children: Children): string {
	const how = notice.relation === "import" ? `import of ${notice.heldPath}` : `beside ${notice.heldPath}`;
	return `${notice.path} (${how})${what(notice)} ${by(notice, reasons, children)}${while_(notice)}`;
}

/** A change made while the session's own unconfined command ran may be that command's: the holder is asked. */
const while_ = (notice: ChangeNotice): string =>
	notice.during ? `, while your \`${notice.during}\` ran (did it write this? if not, someone else did)` : "";

/** A folder with more changed files than this is told as one line with the count. */
const COLLAPSE_OVER = 3;

/**
 * Lines for `notices`, a folder's burst by one author collapsed to `dir/ (N files changed) by …`: a build or a generator
 * writes hundreds of files, and each would be a line.
 */
function linesOf(
	notices: ChangeNotice[],
	reasons: Reasons,
	children: Children,
	one: (notice: ChangeNotice) => string,
): string[] {
	const groups = new Map<string, ChangeNotice[]>();
	for (const notice of notices) {
		const key = [
			path.posix.dirname(notice.path),
			notice.relation,
			notice.heldPath,
			notice.item ?? "",
			by(notice, reasons, children),
			notice.during ?? "",
		].join("\0");
		const group = groups.get(key);
		if (group) group.push(notice);
		else groups.set(key, [notice]);
	}
	return [...groups.values()].map((group) => {
		const [first] = group;
		if (group.length <= COLLAPSE_OVER || !first) return group.map(one).join("; ");
		const dir = path.posix.dirname(first.path);
		const kinds = new Set(group.map((notice) => notice.kind));
		const verb = kinds.size === 1 && first.kind !== "changed" ? ` ${first.kind}` : " changed";
		const item = first.item ? ` (${first.item})` : "";
		return `${dir}/${item} (${group.length} files${verb}) ${by(first, reasons, children)}${while_(first)}`;
	});
}

/**
 * The notice for one plan: a line for changes to held paths, a lower-priority line for related ones, or nothing.
 * `Changed under you: src/a.ts (B12) by swift-orca ("fix the retry"); src/b.ts removed by the user or another process. Act only if you edit these paths.`
 * `children`: the session's own child agents, named as such; an unrecorded change while any live is not called the user's.
 */
export function renderPlan(
	plan: ChangeNoticePlan,
	reasons: Reasons = new Map(),
	children: Children = new Set(),
): string | undefined {
	const lines: string[] = [];
	if (plan.notices.length > 0)
		lines.push(
			`Changed under you: ${linesOf(plan.notices, reasons, children, (notice) => held(notice, reasons, children)).join("; ")}.`,
		);
	if (plan.related.length > 0) {
		const more = plan.moreRelated > 0 ? ` +${plan.moreRelated} more.` : "";
		lines.push(
			`Related change: ${linesOf(plan.related, reasons, children, (notice) => related(notice, reasons, children)).join("; ")}.${more}`,
		);
	}
	return lines.length > 0 ? `${lines.join("\n")} ${ACT}` : undefined;
}

/**
 * Whether the plan needs no decision now: every held change was written by a recorded agent that said why or by one of
 * the session's own children, and related changes are only context. Such a notice waits for the next turn.
 */
export function selfExplained(plan: ChangeNoticePlan, reasons: Reasons, children: Children): boolean {
	return plan.notices.every(
		(notice) =>
			notice.actor === "agent" &&
			notice.during === undefined &&
			(reasons.has(notice.path) || notice.agents.every((agent) => children.has(agent))),
	);
}
