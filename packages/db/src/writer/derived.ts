import type { AgentDb } from "../db.ts";
import * as memories from "../queries/memories.ts";
import * as providerCooldowns from "../queries/provider-cooldowns.ts";
import * as providerQuota from "../queries/provider-quota.ts";
import * as sessions from "../queries/sessions.ts";
import * as usageDaily from "../queries/usage-daily.ts";
import * as itemMetrics from "../queries/item-metrics.ts";
import { withBusyTimeout } from "../sqlite.ts";
import { runTranscriptCommand, type TranscriptCommand, type TranscriptResult } from "./transcript-mirror.ts";
import type { SaveSteps } from "./transcript-save.ts";
import { archiveHistory, type HousekeepingResult } from "../retention.ts";
import { archivedAudits, type HistoryWindows, type ArchiveAuditQuery, type ArchiveRow } from "../history-archive.ts";

/**
 * Bookkeeping writes the interactive thread makes on every prompt or turn and never reads back at once: when a memory
 * was last handed to the model, a session's usage, catalog row, git state, name, light and end. Each is one statement in one
 * transaction of the writer (`client.ts`), in submission order, so a later `session-end` cannot land before the stats
 * of the turn that preceded it (a light posted after the end changes nothing: the row has no pid). Plain data only:
 * every value was taken by the caller when it asked.
 */
export type DerivedCommand =
	| { kind: "memory-used"; context: memories.MemoryContext; ids: number[]; now: number; read?: boolean }
	| { kind: "session-stats"; id: string; stats: sessions.StatsRow }
	| { kind: "session-catalog"; id: string; entry: sessions.CatalogEntry }
	| { kind: "session-git"; id: string; branch: string | null; head: string | null }
	| {
			kind: "session-title";
			id: string;
			title: string | null;
			source: string | null;
			fileMtime: number | null;
			owner: { cwd: string; file: string };
	  }
	| { kind: "session-end"; id: string; pid: number }
	/** The light of a session this process has open, written when its tone changes (`sessions.setActivity`). */
	| { kind: "session-activity"; id: string; pid: number; activity: sessions.SessionExtra["activity"] }
	/** A provider's rate-limit cool-down, which peers read at the start of their next model request. */
	| { kind: "provider-cooldown"; provider: string; cooldown: providerCooldowns.ProviderCooldown }
	/** A provider's latest quota readings, one per window, which every process's quota views read. */
	| { kind: "provider-quota"; readings: providerQuota.ProviderQuota[] }
	/** A turn's model spend, added to its day's rows (`/usage`). */
	| { kind: "usage-daily"; rows: usageDaily.UsageDailyRow[] }
	/** A turn's model spend booked to backlog items, added to their rows in the board's file (`itemMetrics`). */
	| { kind: "item-usage"; rows: itemMetrics.ItemUsageRow[] };

/** Every command a database writer runs: the session mirror's and the bookkeeping ones. */
export type DbWriterCommand =
	| TranscriptCommand
	| DerivedCommand
	| { kind: "archive-audits"; query: ArchiveAuditQuery }
	| { kind: "archive-history"; now: number; windows: HistoryWindows };
/** `done` for a bookkeeping command; a mirror command's own result otherwise. */
export type DbWriterResult = TranscriptResult | "done" | HousekeepingResult | ArchiveRow[];

const DERIVED = new Set<DerivedCommand["kind"]>([
	"memory-used",
	"session-stats",
	"session-catalog",
	"session-git",
	"session-title",
	"session-end",
	"session-activity",
	"provider-cooldown",
	"provider-quota",
	"usage-daily",
	"item-usage",
]);

const isDerived = (command: DbWriterCommand): command is DerivedCommand =>
	DERIVED.has(command.kind as DerivedCommand["kind"]);

/** Runs one command of either family as the writer does: one transaction, or bounded steps for a large mirror save. */
function runWriterCommand(
	agent: AgentDb,
	command: DbWriterCommand,
	steps?: SaveSteps,
	assertActive?: () => void,
): DbWriterResult {
	if (command.kind === "archive-history") return archiveHistory(agent, command.now, command.windows, assertActive);
	if (command.kind === "archive-audits") {
		const { now, repo, ref, before, limit, windows } = command.query;
		return archivedAudits(agent, now, repo, ref, before, Math.min(500, Math.max(1, Math.floor(limit))), windows);
	}
	if (!isDerived(command)) return runTranscriptCommand(agent, command, steps);
	agent.transaction(() => runDerived(agent, command));
	return "done";
}

/**
 * `runWriterCommand` with every connection the command uses waiting at most `ms` for another process's lock: the
 * coordination file's, and the transcript mirror's for a mirror command (a bookkeeping one never opens the mirror).
 */
const MIRROR_ONLY = new Set<DbWriterCommand["kind"]>(["remove-file", "repair-search", "recall-put", "recall-prune"]);

export function runWriterCommandWithin(
	agent: AgentDb,
	command: DbWriterCommand,
	ms: number,
	steps?: SaveSteps,
	assertActive?: () => void,
): DbWriterResult {
	const run = () => runWriterCommand(agent, command, steps, assertActive);
	if (command.kind === "archive-history" || command.kind === "archive-audits" || isDerived(command))
		return withBusyTimeout(agent.db, ms, run);
	if (MIRROR_ONLY.has(command.kind)) return withBusyTimeout(agent.mirror.db, ms, run);
	return withBusyTimeout(agent.db, ms, () => withBusyTimeout(agent.mirror.db, ms, run));
}

function runDerived(agent: AgentDb, command: DerivedCommand): void {
	const { db } = agent;
	switch (command.kind) {
		case "memory-used":
			return memories.markUsed(db, command.context, command.ids, command.now, command.read === true);
		case "session-stats":
			return sessions.saveStats(db, command.id, command.stats);
		case "session-catalog":
			return sessions.saveCatalog(db, command.id, command.entry);
		case "session-git":
			return sessions.saveGit(db, command.id, command.branch, command.head);
		case "session-title":
			return sessions.saveTitle(db, command.id, command.title, command.source, command.fileMtime, command.owner);
		case "session-end":
			return sessions.clearPid(db, command.id, command.pid);
		case "session-activity":
			return sessions.setActivity(db, command.id, command.pid, command.activity);
		case "provider-cooldown":
			return providerCooldowns.record(db, command.provider, command.cooldown);
		case "provider-quota":
			for (const reading of command.readings) providerQuota.upsert(db, reading);
			return;
		case "usage-daily":
			return usageDaily.add(db, command.rows);
		case "item-usage":
			return itemMetrics.add(db, command.rows);
	}
}
