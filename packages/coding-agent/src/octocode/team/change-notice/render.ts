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

/** A folder or burst with more changed files than this collapses the tail into a count. */
const COLLAPSE_OVER = 3;

/** Deduplicate identical paths within one notice list, keeping the latest event for each path. */
function dedupeNotices(notices: ChangeNotice[]): ChangeNotice[] {
	const indexByPath = new Map<string, number>();
	const deduped: ChangeNotice[] = [];
	for (const notice of notices) {
		const existing = indexByPath.get(notice.path);
		if (existing === undefined) {
			indexByPath.set(notice.path, deduped.length);
			deduped.push(notice);
		} else if (notice.atMs >= deduped[existing].atMs) {
			deduped[existing] = notice;
		}
	}
	return deduped;
}

interface BurstEntry {
	subject: string;
	coalesceKey?: string;
	coalesceSuffix: string;
	attribution: string;
}

/**
 * Lines for `notices`, collapsing bursts by one author/command:
 * - > `COLLAPSE_OVER` files in the same folder become `dir/ (N files changed) by …`.
 * - Multiple held entries sharing the same author, command window, item and verb coalesce their path labels so
 *   formatters (`yarn oxfmt <10 files>`) or codegen emit one summary instead of repeating `by … while your … ran`.
 */
function linesOf(
	notices: ChangeNotice[],
	reasons: Reasons,
	children: Children,
	one: (notice: ChangeNotice) => string,
): string[] {
	const unique = dedupeNotices(notices);
	const dirGroups = new Map<string, ChangeNotice[]>();
	for (const notice of unique) {
		const enclosing = notice.relation === "held" && notice.heldPath === notice.path ? "" : notice.heldPath;
		const key = [
			path.posix.dirname(notice.path),
			notice.relation,
			enclosing,
			notice.item ?? "",
			by(notice, reasons, children),
			notice.during ?? "",
		].join("\0");
		const group = dirGroups.get(key);
		if (group) group.push(notice);
		else dirGroups.set(key, [notice]);
	}

	const entries: BurstEntry[] = [];
	for (const group of dirGroups.values()) {
		const [first] = group;
		if (!first) continue;
		const attribution = `${by(first, reasons, children)}${while_(first)}`;
		if (group.length > COLLAPSE_OVER) {
			const dir = path.posix.dirname(first.path);
			const kinds = new Set(group.map((notice) => notice.kind));
			const verb = kinds.size === 1 && first.kind !== "changed" ? ` ${first.kind}` : " changed";
			const item = first.item ? ` (${first.item})` : "";
			entries.push({
				subject: `${dir}/${item} (${group.length} files${verb})`,
				...(first.relation === "held" ? { coalesceKey: ["dir", first.item ?? "", attribution].join("\0") } : {}),
				coalesceSuffix: "",
				attribution,
			});
			continue;
		}
		for (const notice of group) {
			if (notice.relation !== "held") {
				entries.push({ subject: one(notice), coalesceSuffix: "", attribution: "" });
				continue;
			}
			const within = notice.heldPath !== notice.path ? ` in ${notice.heldPath}` : "";
			const item = notice.item ? ` (${notice.item})` : "";
			const suffix = `${item}${what(notice)}`;
			entries.push({
				subject: `${notice.path}${within}`,
				coalesceKey: ["held", suffix, attribution].join("\0"),
				coalesceSuffix: suffix,
				attribution,
			});
		}
	}

	const coalesced = new Map<string, BurstEntry[]>();
	const order: (BurstEntry | string)[] = [];
	for (const entry of entries) {
		if (!entry.coalesceKey) {
			order.push(entry);
			continue;
		}
		const bucket = coalesced.get(entry.coalesceKey);
		if (bucket) {
			bucket.push(entry);
		} else {
			coalesced.set(entry.coalesceKey, [entry]);
			order.push(entry.coalesceKey);
		}
	}

	return order.map((slot) => {
		if (typeof slot !== "string") {
			return slot.attribution ? `${slot.subject}${slot.coalesceSuffix} ${slot.attribution}` : slot.subject;
		}
		const bucket = coalesced.get(slot)!;
		const [first] = bucket;
		if (bucket.length === 1) {
			return `${first.subject}${first.coalesceSuffix} ${first.attribution}`;
		}
		const shown = bucket.slice(0, COLLAPSE_OVER).map((entry) => entry.subject);
		const rest = bucket.length - shown.length;
		const labels = rest > 0 ? `${shown.join(", ")} (+${rest} more)` : shown.join(", ");
		return `${labels}${first.coalesceSuffix} ${first.attribution}`;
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
