import type { Corpus } from "./corpus.ts";

export type QueryClass =
	| "id"
	| "path"
	| "identifier"
	| "paraphrase"
	| "typo"
	| "multiword"
	| "transcript"
	| "summary"
	| "cross"
	| "fused";

/** Corpus keys (`corpus-data.ts`) a store should return, by store adapter name. A query runs against every store with gold. */
export type Gold = Partial<Record<"archive" | "summary" | "transcript" | "memory" | "backlog" | "fused", string[]>>;

export interface LabeledQuery {
	/** Stable label for reports. */
	name: string;
	class: QueryClass;
	text: string | ((corpus: Corpus) => string);
	gold: Gold;
}

const q = (name: string, cls: QueryClass, text: LabeledQuery["text"], gold: Gold): LabeledQuery => ({
	name,
	class: cls,
	text,
	gold,
});

const BASE: LabeledQuery[] = [
	// Exact ids.
	q("id backlog B-number", "id", (c) => c.backlogId.get("bl-login")!, { backlog: ["bl-login"] }),
	q("id backlog late item", "id", (c) => c.backlogId.get("bl-route")!, { backlog: ["bl-route"] }),
	q("id memory M-number", "id", (c) => c.memoryId.get("mem-release")!, { memory: ["mem-release"] }),
	q("id memory second", "id", (c) => c.memoryId.get("mem-auth")!, { memory: ["mem-auth"] }),
	q("id archive session", "id", (c) => c.sessionOf.get("seg-ci")!, { archive: ["seg-ci"] }),
	q("id compaction row", "id", (c) => c.archiveId.get("sum-budget")!, { summary: ["sum-budget"] }),
	// Files and directories named in history and backlog fields.
	q("path file name", "path", "item-route.ts", { archive: ["seg-route"], backlog: ["bl-route"] }),
	q("path directory", "path", "web-daemon/", { archive: ["seg-route"], backlog: ["bl-route"] }),
	q("path full", "path", "packages/coding-agent/src/octocode/web-daemon/item-route.ts", {
		archive: ["seg-route"],
		backlog: ["bl-route"],
	}),
	q("path read file", "path", "packages/tui/src/file-index.ts", { archive: ["seg-files"], backlog: ["bl-note"] }),
	q("path read file name", "path", "file-index.ts", { archive: ["seg-files"], backlog: ["bl-note"] }),
	q("path completion file", "path", "render.ts", { backlog: ["bl-render"] }),
	q("path evidence file", "path", "server.ts", { archive: ["seg-route"], backlog: ["bl-route"] }),
	q("path config file", "path", "ci/retry.yml", { archive: ["seg-ci"], backlog: ["bl-retry"] }),
	q("path auth file", "path", "packages/web/src/auth/session-token.ts", {
		archive: ["seg-auth"],
		backlog: ["bl-login"],
	}),
	q("path in memory", "path", "theme/tokens.ts", { memory: ["mem-theme"] }),
	q("path in shell args", "path", "memory/inject.ts", { transcript: ["tr-shell"], archive: ["tr-shell"] }),
	// Files a session touched through tool calls only.
	q("path touched file name", "path", "queue-worker.ts", { transcript: ["tr-read"], archive: ["tr-read"] }),
	q("path touched directory", "path", "services/ledger-sync/", { transcript: ["tr-read"], archive: ["tr-read"] }),
	q("path touched full", "path", "services/ledger-sync/src/dispatch/queue-worker.ts", {
		transcript: ["tr-read"],
		archive: ["tr-read"],
	}),
	// Identifiers.
	q("ident function", "identifier", "refreshSessionToken", { archive: ["seg-auth"], memory: ["mem-auth"] }),
	q("ident setting", "identifier", "busyTimeoutMs", { archive: ["seg-db"] }),
	q("ident helper", "identifier", "lazyMarkdown", { archive: ["seg-perf"] }),
	q("ident error code", "identifier", "SQLITE_BUSY", { archive: ["seg-db"], memory: ["mem-sqlite"] }),
	q("ident renamed", "identifier", "CallBudget", { summary: ["sum-budget"], backlog: ["bl-budget"] }),
	q("ident component", "identifier", "ThemeProvider", { archive: ["seg-ui"], backlog: ["bl-theme"] }),
	// Paraphrases: the words differ from the stored ones.
	q("para login flow", "paraphrase", "login flow", {
		archive: ["seg-auth"],
		memory: ["mem-auth"],
		backlog: ["bl-login"],
	}),
	q("para slow startup", "paraphrase", "slow startup", { archive: ["seg-perf"] }),
	q("para colors flash", "paraphrase", "colors flash on load", { archive: ["seg-ui"], backlog: ["bl-theme"] }),
	q("para package manager", "paraphrase", "package manager rules", { memory: ["mem-yarn"] }),
	q("para ship a version", "paraphrase", "how to ship a version", { memory: ["mem-release"] }),
	q("para network drop", "paraphrase", "reconnect after network drop", { archive: ["seg-mcp"], backlog: ["bl-mcp"] }),
	q("para database locked", "paraphrase", "database is locked", { archive: ["seg-db"], memory: ["mem-sqlite"] }),
	q("para unreliable tests", "paraphrase", "unreliable tests on microsoft machines", {
		archive: ["seg-ci"],
		backlog: ["bl-retry"],
	}),
	q("para code style", "paraphrase", "coding style whitespace", { memory: ["mem-tabs"] }),
	// Typos.
	q("typo authentication", "typo", "athentication", { memory: ["mem-auth"] }),
	q("typo migration", "typo", "migraton", { archive: ["seg-db"] }),
	q("typo windows", "typo", "windwos", { archive: ["seg-ci"] }),
	q("typo backoff", "typo", "bakcoff", { archive: ["seg-mcp"] }),
	q("typo lockfile", "typo", "lockfle", { memory: ["mem-yarn"] }),
	q("typo invoice", "typo", "invoce", { summary: ["sum-billing"], backlog: ["bl-export"] }),
	q("typo reconnect", "typo", "reconect", { backlog: ["bl-mcp"] }),
	// Multi-word backlog queries whose words sit in different fields.
	q("multi index", "multiword", "archive search index", { backlog: ["bl-index"] }),
	q("multi login loop", "multiword", "login redirect loop", { backlog: ["bl-login"] }),
	q("multi windows job", "multiword", "windows end-to-end job passes", { backlog: ["bl-retry"] }),
	q("multi csv", "multiword", "csv invoices month", { backlog: ["bl-export"] }),
	q("multi rename", "multiword", "rename budget alias", { backlog: ["bl-budget"] }),
	q("multi locale", "multiword", "lazy locale english fallback", { backlog: ["bl-locale"], summary: ["sum-i18n"] }),
	// Facts only a tool error in a transcript holds.
	q("transcript disk full", "transcript", "ENOSPC no space left on device", {
		transcript: ["tr-enospc"],
		archive: ["tr-enospc"],
	}),
	q("transcript undefined read", "transcript", "Cannot read properties planId", {
		transcript: ["tr-planid"],
		archive: ["tr-planid"],
	}),
	q("transcript type error", "transcript", "TS2345 SessionId", { transcript: ["tr-ts2345"], archive: ["tr-ts2345"] }),
	q("transcript port", "transcript", "EADDRINUSE 4317", { transcript: ["tr-eaddr"], archive: ["tr-eaddr"] }),
	q("transcript phrase", "transcript", "address already in use", { transcript: ["tr-eaddr"], archive: ["tr-eaddr"] }),
	// Facts only a compaction summary holds.
	q("summary decision", "summary", "advisory locks queue lease", { summary: ["sum-queue"] }),
	q("summary rename", "summary", "ToolBudget CallBudget", { summary: ["sum-budget"] }),
	q("summary cutoff", "summary", "invoice negative total cutoff", { summary: ["sum-billing"] }),
	q("summary fallback", "summary", "German fallback English", { summary: ["sum-i18n"] }),
	q("summary approval", "summary", "finance approved cutoff", { summary: ["sum-billing"] }),
	// A topic that lives in several stores.
	q("cross oauth", "cross", "oauth callback redirect", { archive: ["seg-auth"], backlog: ["bl-login"] }),
	q("cross theme", "cross", "theme flicker hydration", {
		archive: ["seg-ui"],
		backlog: ["bl-theme"],
		memory: ["mem-theme"],
	}),
	q("cross mcp", "cross", "mcp reconnect backoff", { archive: ["seg-mcp"], backlog: ["bl-mcp"] }),
	q("cross ci", "cross", "windows flaky retry", { archive: ["seg-ci"], backlog: ["bl-retry"] }),
	q("cross sqlite", "cross", "sqlite busy timeout", { archive: ["seg-db"], memory: ["mem-sqlite"] }),
	q("cross locale", "cross", "lazy locale bundles", { summary: ["sum-i18n"], backlog: ["bl-locale"] }),
];

/**
 * Queries whose answer spans stores: the fused recall (`archive source all`) must return every gold key within the
 * first five hits, which no single store can. A cross or typo query above gets the union of its per-store gold, so the typo repair is measured across stores too.
 */
const FUSED: LabeledQuery[] = [
	q("fused login redirect", "fused", "login redirect token", {
		fused: ["seg-auth", "bl-login", "mem-auth"],
	}),
	q("fused sqlite lock", "fused", "SQLITE_BUSY database locked", { fused: ["seg-db", "mem-sqlite"] }),
	q("fused theme flash", "fused", "theme flicker hydration", { fused: ["seg-ui", "bl-theme", "mem-theme"] }),
	q("fused invoice cutoff", "fused", "invoice cutoff export", { fused: ["sum-billing", "bl-export"] }),
	q("fused reconnect", "fused", "mcp reconnect", { fused: ["seg-mcp", "bl-mcp"] }),
];

const unionOf = (gold: Gold): string[] => [...new Set(Object.values(gold).flat())];

export const QUERIES: LabeledQuery[] = [
	...BASE.map((query) =>
		query.class === "cross" || query.class === "typo"
			? { ...query, gold: { ...query.gold, fused: unionOf(query.gold) } }
			: query,
	),
	...FUSED,
];
