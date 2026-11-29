/** The synthetic corpus as plain data: what each store holds, keyed by a stable name the queries use as gold. */

export interface SegmentSpec {
	key: string;
	tldr: string;
	topics: string[];
	modifiedFiles: string[];
	readFiles?: string[];
	passages: string[];
}
export interface SummarySpec {
	key: string;
	text: string;
}
export interface TranscriptSpec {
	key: string;
	call: { name: string; args: object };
	error: string;
}
export interface MemorySpec {
	key: string;
	title: string;
	body: string;
	keywords?: string;
	kind?: "fact" | "decision" | "gotcha" | "procedure" | "preference" | "reference";
}
export interface BacklogSpec {
	key: string;
	title: string;
	goal: string;
	why: string;
	type?: "feature" | "bug" | "research";
	tags?: string[];
	paths?: string[];
	evidence?: string[];
	/** A note added after creation. */
	note?: string;
	/** Closed or finished items are only listed when asked for. */
	finished?: boolean;
	/** The files the completion names (finished items). */
	doneFiles?: string[];
}

/** Sessions with archive segments (detail files plus the index). */
export const SEGMENTS: SegmentSpec[] = [
	{
		key: "seg-auth",
		tldr: "Fixed the OAuth callback redirect after sign-in",
		topics: ["oauth", "redirect", "callback"],
		modifiedFiles: ["packages/web/src/auth/session-token.ts"],
		passages: [
			"The loginRedirect fix moved the OAuth callback to /auth/done so refreshSessionToken runs before the page loads.",
			"Cookie lifetime stays at 14 days; the sign-in screen no longer flashes the anonymous layout.",
		],
	},
	{
		key: "seg-db",
		tldr: "Index migration crashed on a locked database",
		topics: ["sqlite", "migration", "locking"],
		modifiedFiles: ["packages/db/src/migrations/0042_add_index.ts"],
		passages: [
			"Migration 0042_add_index failed with SQLITE_BUSY because the archive-index.db writer held the lock; raising busyTimeoutMs to 5000 fixed it.",
			"We rejected a retry loop around the migration runner: the lock holder was a stale worker.",
		],
	},
	{
		key: "seg-ui",
		tldr: "Theme flicker on first paint",
		topics: ["theme", "hydration", "flicker"],
		modifiedFiles: ["packages/webview/src/theme/provider.tsx"],
		passages: [
			"ThemeProvider flickered because hydration ran before the stored palette loaded; deferring hydration in provider.tsx removed the flash.",
			"The dark palette tokens live in tokens.json and are read once.",
		],
	},
	{
		key: "seg-ci",
		tldr: "Flaky end-to-end runs on Windows runners",
		topics: ["ci", "flaky", "retry"],
		modifiedFiles: ["ci/retry.yml"],
		passages: [
			"The e2e job is flaky on windows runners; the retry budget in ci/retry.yml went from 1 to 3 and the nightly stays green.",
			"Caching node_modules between jobs saved four minutes per run.",
		],
	},
	{
		key: "seg-perf",
		tldr: "Cold start time reduced",
		topics: ["startup", "lazy", "performance"],
		modifiedFiles: ["packages/coding-agent/src/modes/render.ts"],
		passages: [
			"Cold start measured 900ms; wrapping the markdown renderer in lazyMarkdown brought the first prompt under 600ms.",
			"Profiling showed the theme loader reads the same file twice.",
		],
	},
	{
		key: "seg-mcp",
		tldr: "MCP server reconnect behaviour",
		topics: ["mcp", "reconnect", "backoff"],
		modifiedFiles: ["packages/webhooks/src/registry.ts"],
		passages: [
			"A dropped MCP server reconnects with exponential backoff and jitter in registry.ts, capped at 30 seconds.",
			"Health checks use the tools/list ping, not a separate heartbeat.",
		],
	},
	{
		key: "seg-route",
		tldr: "Item links route to the right daemon page",
		topics: ["routing", "links"],
		modifiedFiles: ["packages/coding-agent/src/octocode/web-daemon/item-route.ts"],
		readFiles: ["packages/coding-agent/src/octocode/web-daemon/server.ts"],
		passages: [
			"Ran: rg -n itemRoute packages/coding-agent/src/octocode/web-daemon/ and edited item-route.ts so a B-number opens its board page.",
			"The server keeps one handler per prefix.",
		],
	},
	{
		key: "seg-files",
		tldr: "Read the file index to understand @ completion",
		topics: ["completion", "files"],
		modifiedFiles: [],
		readFiles: ["packages/tui/src/file-index.ts"],
		passages: [
			"Opened packages/tui/src/file-index.ts: the index lists files lazily and caches the walk for ten seconds.",
			"Nothing was changed; the question was only how @ completion finds files.",
		],
	},
];

/** Compaction summaries that exist only as database rows (their detail files are gone). */
export const SUMMARIES: SummarySpec[] = [
	{
		key: "sum-queue",
		text: "## Goal\nMake the job queue safe across workers.\n## Decisions\nDecided on Postgres advisory locks for the queue lease instead of a polling table.\nTopics: queue, lease, advisory-locks",
	},
	{
		key: "sum-budget",
		text: "## Goal\nRename budgets.\n## Done\nRenamed ToolBudget to CallBudget across the agent loop; the old export stays one release.\nTopics: rename, budget, callbudget",
	},
	{
		key: "sum-billing",
		text: "## Goal\nInvoice export.\n## Done\nThe invoice export streams CSV rows and drops rows with a negative total; finance approved the cutoff on the 12th.\nTopics: invoice, csv, export",
	},
	{
		key: "sum-i18n",
		text: "## Goal\nTranslations.\n## Done\nGerman strings are loaded lazily per locale bundle; missing keys fall back to English without a warning.\nTopics: i18n, locale, fallback",
	},
];

/** Sessions whose only trace of a fact is a tool error in the mirrored transcript. */
export const TRANSCRIPTS: TranscriptSpec[] = [
	{
		key: "tr-enospc",
		call: { name: "bash", args: { command: "yarn build" } },
		error: "ENOSPC: no space left on device, write '/var/tmp/octo-build/chunk-7.js'",
	},
	{
		key: "tr-planid",
		call: { name: "backlog", args: { op: "get", id: "B9" } },
		error: "TypeError: Cannot read properties of undefined (reading 'planId') at expandPlan (plan.ts:88)",
	},
	{
		key: "tr-ts2345",
		call: { name: "bash", args: { command: "npx tsc --noEmit" } },
		error:
			"error TS2345: Argument of type 'string' is not assignable to parameter of type 'SessionId' in rankHistory.ts",
	},
	{
		key: "tr-eaddr",
		call: { name: "bash", args: { command: "node server.js" } },
		error: "Error: listen EADDRINUSE: address already in use 127.0.0.1:4317",
	},
	{
		key: "tr-read",
		call: { name: "read", args: { path: "services/ledger-sync/src/dispatch/queue-worker.ts" } },
		error: "EACCES: permission denied while opening the worker",
	},
	{
		key: "tr-shell",
		call: { name: "bash", args: { command: "git diff packages/coding-agent/src/octocode/memory/inject.ts" } },
		error: "fatal: ambiguous argument: unknown revision or path not in the working tree.",
	},
];

export const MEMORIES: MemorySpec[] = [
	{
		key: "mem-yarn",
		title: "Yarn owns the only lockfile",
		body: "Never run npm install; dependency changes go through yarn so yarn.lock stays the single lockfile.",
		kind: "fact",
	},
	{
		key: "mem-tabs",
		title: "Use tabs for indentation",
		body: "All TypeScript files are formatted with tabs by oxfmt; do not reformat with spaces.",
		kind: "preference",
	},
	{
		key: "mem-release",
		title: "Release procedure",
		body: "Tag the commit, then run scripts/publish.ts with the version; the changelog is generated, never hand edited.",
		keywords: "release publish changelog tag",
		kind: "procedure",
	},
	{
		key: "mem-sqlite",
		title: "SQLite writers need a busy timeout",
		body: "Every connection sets busy_timeout; a missing one shows up as SQLITE_BUSY under parallel agents.",
		kind: "gotcha",
	},
	{
		key: "mem-theme",
		title: "Theme tokens come from one file",
		body: "Colors are read from packages/coding-agent/src/theme/tokens.ts; do not hardcode hex values in components.",
		kind: "decision",
	},
	{
		key: "mem-auth",
		title: "Authentication tokens rotate hourly",
		body: "The sign-in token is refreshed every hour by refreshSessionToken; clients retry once on 401.",
		keywords: "auth login token refresh",
		kind: "fact",
	},
	{
		key: "mem-tests",
		title: "Run focused tests only",
		body: "Use the octocode vitest config on the changed test files; the full suite is run by the coordinator once per machine.",
		kind: "preference",
	},
	{
		key: "mem-docs",
		title: "Docs index lives in docs/index.md",
		body: "New guides are linked from docs/index.md; the glossary defines terms such as compaction and checkpoint.",
		kind: "reference",
	},
];

export const BACKLOG: BacklogSpec[] = [
	{
		key: "bl-login",
		title: "Fix login redirect loop",
		goal: "Signing in lands on the dashboard once without bouncing through /auth twice",
		why: "Users report a redirect loop after the OAuth callback",
		type: "bug",
		tags: ["auth"],
		paths: ["packages/web/src/auth/session-token.ts"],
	},
	{
		key: "bl-index",
		title: "Add archive search index",
		goal: "Keyword search over archive segments uses an FTS5 index with bm25 ranking",
		why: "Scanning every segment is slow for long sessions",
		type: "feature",
		tags: ["search", "db"],
		paths: ["packages/db/src/queries/archive-index.ts"],
	},
	{
		key: "bl-theme",
		title: "Remove theme flicker",
		goal: "First paint uses the stored palette with no flash of the default theme",
		why: "Hydration order shows the wrong colors for a moment",
		type: "bug",
		tags: ["ui"],
		paths: ["packages/webview/src/theme/provider.tsx"],
	},
	{
		key: "bl-retry",
		title: "Stabilize windows e2e runs",
		goal: "The windows end-to-end job passes ten nights in a row",
		why: "Flaky failures hide real regressions",
		type: "feature",
		tags: ["ci"],
		paths: ["ci/retry.yml"],
	},
	{
		key: "bl-mcp",
		title: "Reconnect dropped MCP servers",
		goal: "A server that drops is reconnected with backoff and its tools reappear",
		why: "Users must restart the agent after a network blip",
		type: "feature",
		tags: ["mcp"],
		paths: ["packages/webhooks/src/registry.ts"],
	},
	{
		key: "bl-export",
		title: "Invoice CSV export",
		goal: "Finance can download a CSV of invoices for a month",
		why: "Month-end reconciliation is manual today",
		type: "feature",
		tags: ["billing"],
		finished: true,
	},
	{
		key: "bl-locale",
		title: "Lazy locale bundles",
		goal: "Locale strings load on demand and fall back to English",
		why: "The initial bundle is too large",
		type: "research",
		tags: ["i18n"],
		finished: true,
	},
	{
		key: "bl-budget",
		title: "Rename ToolBudget to CallBudget",
		goal: "The loop exports CallBudget and keeps the old name as an alias for one release",
		why: "The name should say it counts calls",
		type: "feature",
		tags: ["agent"],
		paths: ["packages/agent/src/budget.ts"],
	},
	{
		key: "bl-route",
		title: "Open item links in the web page",
		goal: "A B-number link opens the item's board page in the browser",
		why: "Links in chat go nowhere today",
		type: "feature",
		tags: ["web"],
		paths: ["packages/coding-agent/src/octocode/web-daemon/item-route.ts"],
		evidence: ["packages/coding-agent/src/octocode/web-daemon/server.ts:120 mounts one handler per prefix"],
	},
	{
		key: "bl-render",
		title: "Show anchors in ranked hits",
		goal: "Every ranked passage names an anchor that get can open",
		why: "Hits cannot be opened without guessing lines",
		type: "feature",
		tags: ["search"],
		finished: true,
		doneFiles: ["packages/coding-agent/src/octocode/history/rank/render.ts"],
	},
	{
		key: "bl-note",
		title: "Speed up the at-sign file picker",
		goal: "Typing @ lists files in under 50 ms on a large repo",
		why: "The picker lags in big monorepos",
		type: "bug",
		tags: ["tui"],
		note: "Profiling points at the walk in packages/tui/src/file-index.ts, not the renderer.",
	},
];
