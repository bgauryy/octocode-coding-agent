import type { DatabaseSync } from "node:sqlite";
import type { Row } from "../rows.ts";

/** The profile of each session that a child run of a profile owned (latest run wins): the key of a per-profile report. */
export function sessionProfiles(db: DatabaseSync): Map<string, string> {
	const profiles = new Map<string, string>();
	const rows = db
		.prepare(
			"SELECT session_id, profile FROM agent_runs WHERE session_id IS NOT NULL AND profile IS NOT NULL ORDER BY started_at, rowid",
		)
		.all() as Row[];
	for (const row of rows) profiles.set(String(row.session_id), String(row.profile));
	return profiles;
}
