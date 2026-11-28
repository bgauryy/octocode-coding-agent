/**
 * Per-profile tool use measured from stored sessions, for the exposure tiers (`usage-counts.ts` keeps the live counts).
 * A session is one profile (`main` for a coordinator) and the set of tools it called; `declared` is the profile's
 * session count, since transcripts hold tool declarations only as hashed parts.
 */

export interface ReportSession {
	profile: string;
	called: readonly string[];
}

export interface ToolRate {
	tool: string;
	sessions: number;
	rate: number;
}

export interface ProfileReport {
	profile: string;
	sessions: number;
	/** Whether the profile has enough sessions for its own verdict; below it `subagent` counts answer. */
	ownVerdict: boolean;
	tools: ToolRate[];
}

/** One report per profile, most sessions first; a tool's rate is its calling sessions over the profile's sessions. */
export function profileReports(sessions: readonly ReportSession[], minSessions: number): ProfileReport[] {
	const byProfile = new Map<string, { sessions: number; tools: Map<string, number> }>();
	for (const { profile, called } of sessions) {
		const entry = byProfile.get(profile) ?? { sessions: 0, tools: new Map() };
		byProfile.set(profile, entry);
		entry.sessions += 1;
		for (const tool of new Set(called)) entry.tools.set(tool, (entry.tools.get(tool) ?? 0) + 1);
	}
	return [...byProfile]
		.map(([profile, { sessions: count, tools }]) => ({
			profile,
			sessions: count,
			ownVerdict: count >= minSessions,
			tools: [...tools]
				.map(([tool, n]) => ({ tool, sessions: n, rate: n / count }))
				.sort((a, b) => b.sessions - a.sessions || (a.tool < b.tool ? -1 : 1)),
		}))
		.sort((a, b) => b.sessions - a.sessions || (a.profile < b.profile ? -1 : 1));
}
