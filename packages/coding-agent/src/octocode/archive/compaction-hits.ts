import { compactions, type Db, recordAnchors } from "../../../../db/src/api.ts";
import { splitSummary } from "../../core/compaction/summary-view.ts";
import { summarySection, TLDR_HEADING } from "../../core/compaction/summary-format.ts";
import {
	anchorMatchesQueryPaths,
	extractQueryPathTokens,
	formatAnchorTags,
	formatSourcesDetail,
	newAnchorCheckBudget,
} from "../shared/anchors.ts";

export interface CompactionHitRow {
	id: string;
	seq: number;
	text: string;
	line: string;
	source: "compactions";
	relevance?: number;
	tags?: string;
}

const firstLine = (text: string | null | undefined): string =>
	(text ?? "").split("\n").find((line) => line.trim()) ?? "";
const isoTime = (ms: number | null | undefined): string | undefined =>
	ms === null || ms === undefined ? undefined : new Date(ms).toISOString();
const indexLine = (id: string, fields: Array<string | undefined | false>): string =>
	[id, ...fields.filter(Boolean)].join(" · ");

export function formatCompactionSummaryText(
	row: compactions.SummaryRow,
	anchors: readonly string[] = [],
	cwd?: string,
): string {
	const anchorsBlock = formatSourcesDetail(anchors, cwd);
	return `${row.summary}${anchorsBlock ? `\n\n${anchorsBlock}` : ""}\n\nDetail: ${row.detailState}${row.detailState === "present" && row.detailFile ? ` (${row.detailFile})` : ""}`;
}

export function compactionSourceRows(
	scope: { mirror: Db; workspace: string; cwd: string; own: string[]; sessionIds?: string[] },
	before: number,
	count: number,
	params: { keywords?: string; query?: string },
): CompactionHitRow[] {
	const { mirror, workspace, cwd, own, sessionIds } = scope;
	const queryText = [params.keywords ?? "", params.query ?? ""].filter(Boolean).join(" ");
	const pathTokens = extractQueryPathTokens(queryText);
	const budget = newAnchorCheckBudget();
	const mapRows = (rows: Array<compactions.SummaryRow & { score?: number }>): CompactionHitRow[] => {
		const ids = rows.map((row) => `compaction:${row.sessionId}:${row.entryId}`);
		const anchorsMap = recordAnchors.byRecordIds(mirror, workspace, "compaction", ids);
		let bestUnanchored = 0;
		if (pathTokens.length > 0) {
			for (const row of rows) {
				const id = `compaction:${row.sessionId}:${row.entryId}`;
				if (!anchorMatchesQueryPaths(anchorsMap.get(id) ?? [], pathTokens)) {
					bestUnanchored = Math.max(bestUnanchored, row.score ?? 0);
				}
			}
		}
		const anchorFloor = Math.max(bestUnanchored, 1);
		return rows.map((row) => {
			const id = `compaction:${row.sessionId}:${row.entryId}`;
			const anchors = anchorsMap.get(id) ?? [];
			const tags = formatAnchorTags(anchors, cwd, budget);
			const isAnchored = pathTokens.length > 0 && anchorMatchesQueryPaths(anchors, pathTokens);
			const anchoredBoost = isAnchored
				? Math.max(row.score ?? 0, anchorFloor) * 1.35 + ((row.score ?? 0) > 0 ? (row.score ?? 0) * 0.01 : 0)
				: row.score;
			const tldr = summarySection(splitSummary(row.summary).body, TLDR_HEADING)
				.filter((line) => !/^topics:/i.test(line))
				.map((line) => line.replace(/^\s*(?:[-*]\s+)?/, "").trim())
				.join(" ");
			return {
				id,
				seq: row.seq,
				text: formatCompactionSummaryText(row, anchors, cwd),
				line: indexLine(id, [isoTime(row.committedAt), tldr || firstLine(row.summary), tags || undefined]),
				...(tags ? { tags } : {}),
				source: "compactions" as const,
				...(anchoredBoost === undefined ? {} : { relevance: anchoredBoost }),
			};
		});
	};
	const mergeAnchoredRows = <T extends compactions.SummaryRow & { score?: number }>(baseRows: T[]): T[] => {
		if (pathTokens.length === 0) return baseRows;
		const anchorHitIds = recordAnchors.matchingRecordIds(mirror, workspace, "compaction", pathTokens, 50);
		if (anchorHitIds.length === 0) return baseRows;
		const seen = new Set(baseRows.map((row) => `compaction:${row.sessionId}:${row.entryId}`));
		const ownSet = new Set(own);
		const sessionSet = sessionIds ? new Set(sessionIds) : undefined;
		const extras: T[] = [];
		for (const id of anchorHitIds) {
			if (seen.has(id)) continue;
			const [, sessionId, entryId] = id.split(":");
			if (!sessionId || !entryId) continue;
			if (sessionSet && !sessionSet.has(sessionId)) continue;
			const row = compactions.get(mirror, sessionId, entryId);
			if (!row || (row.workspace !== workspace && !ownSet.has(row.sessionId))) continue;
			if (row.seq >= before) continue;
			seen.add(id);
			extras.push(row as T);
		}
		return extras.length > 0 ? [...baseRows, ...extras] : baseRows;
	};
	const ranked = params.keywords?.trim()
		? compactions.ranked(mirror, workspace, own, params.keywords, count, sessionIds)
		: undefined;
	if (ranked) {
		const mapped = mapRows(mergeAnchoredRows(ranked));
		if (pathTokens.length > 0) mapped.sort((a, b) => (b.relevance ?? 0) - (a.relevance ?? 0) || b.seq - a.seq);
		return mapped;
	}
	const visibleRows = compactions.visible(mirror, workspace, own, before, count, params.keywords, sessionIds);
	const mapped = mapRows(mergeAnchoredRows(visibleRows));
	if (pathTokens.length > 0) mapped.sort((a, b) => (b.relevance ?? 0) - (a.relevance ?? 0) || b.seq - a.seq);
	return mapped;
}
