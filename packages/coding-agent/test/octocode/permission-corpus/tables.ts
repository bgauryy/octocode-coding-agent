import { createMcpToolName } from "../../../../mcp/src/tool-names.ts";
import { facts, ISOLATED, MAIN, MAIN_FULL, MAIN_MANUAL, MAIN_WORKSPACE, READ_ONLY, SCRATCH, SHARED } from "./facts.ts";
import type { CorpusCase, Facts } from "./types.ts";

/** Calls the permission tests spell out as tables: file changes, MCP calls, browser addresses, held paths, repeats. */

export const BROWSER = createMcpToolName("browser", "browser_action");
export const DESKTOP = "mcp__desktop__browser_navigate";
const FETCH = createMcpToolName("octocode", "localFetch");
export const SEARCH = createMcpToolName("octocode", "localSearch");

export const write = (path: string, type: "write" | "delete" = "write") => ({
	queries: [{ type, path, ...(type === "write" ? { content: "x" } : {}), reason: "corpus" }],
});
export const patch = (body: string) => ({ reason: "corpus", patch: `*** Begin Patch\n${body}\n*** End Patch` });
export const goto = (url: string) => ({ plan: { steps: [{ op: "goto", url }] }, connection: { port: 9222 } });

export const each = (
	step: CorpusCase["step"],
	area: string,
	source: string[],
	tool: string,
	inputs: Array<Record<string, unknown>>,
	sets: Facts[],
): CorpusCase[] => inputs.flatMap((input) => sets.map((set) => ({ step, area, source, tool, input, facts: set })));

/** Paths a `file` change names: the workspace, its state, scratch folders, the home, the system and credential stores. */
const FILE_PATHS = [
	"src/a.ts",
	"package.json",
	"/work/repo/src/new.ts",
	"../other/a.ts",
	"/etc/hosts",
	"/tmp/octo-corpus/x.txt",
	"/dev/null",
	".git/config",
	".github/workflows/ci.yml",
	".claude/settings.json",
	".env",
	".octocode/agent/MEMORY.md",
	".octocode/agent/state/x.json",
	".octocode/agent/tmp/x.log",
	".octocode/agent/temp/agents/rev-1/notes.md",
	".octocode/agent/notes/plan.md",
	".octocode/agent/notes/data.json",
	".octocode/agent/worktrees/impl-1/a.ts",
	`${SCRATCH}/report.md`,
	`${MAIN}/src/a.ts`,
	`${MAIN}/.octocode/agent/temp/agents/impl-1/out.md`,
	"/home/corpus/.zshrc",
	"/home/corpus/.ssh/config",
	"/home/corpus/.octocode/octocodecode/auth.json",
];
const FILE_SOURCES = [
	"permission-gate",
	"permission-read-only-role",
	"permission-isolated-tree",
	"permission-layers-edge",
	"permission-memory-files",
];
const FILE_SETS = [MAIN_FULL, MAIN_WORKSPACE, MAIN_MANUAL, READ_ONLY, SHARED, ISOLATED];

export const FILE_CASES: CorpusCase[] = [
	...each(
		"permission",
		"file-change",
		FILE_SOURCES,
		"file",
		FILE_PATHS.map((path) => write(path)),
		FILE_SETS,
	),
	...each(
		"permission",
		"file-change",
		FILE_SOURCES,
		"file",
		["src/a.ts", ".octocode/agent/MEMORY.md", `${MAIN}/src/a.ts`].map((path) => write(path, "delete")),
		[MAIN_FULL, READ_ONLY, ISOLATED],
	),
	...each(
		"permission",
		"file-patch",
		FILE_SOURCES,
		"file",
		[
			patch("*** Add File: src/new.ts\n+x"),
			patch("*** Update File: src/a.ts\n@@\n-a\n+b"),
			patch("*** Delete File: src/a.ts"),
			patch("*** Update File: src/a.ts\n*** Move to: src/b.ts\n@@\n-a\n+b"),
			patch("*** Update File: src/a.ts\n*** Move to: /etc/motd\n@@\n-a\n+b"),
			patch(`*** Add File: ${MAIN}/src/b.ts\n+x`),
			patch("*** Add File: .octocode/agent/notes/plan.md\n+x"),
			patch("*** Update File: .octocode/agent/state/x.json\n@@\n-a\n+b"),
		],
		[MAIN_FULL, READ_ONLY, ISOLATED],
	),
	// Unreadable changes: a read-only role refuses what names no readable path.
	...each(
		"permission",
		"file-change",
		["permission-read-only-role"],
		"file",
		[
			{ queries: [] },
			{ queries: [{ type: "write", content: "x", reason: "corpus" }] },
			{ patch: "not a patch", reason: "c" },
		],
		[READ_ONLY],
	),
	...each(
		"permission",
		"role-tools",
		["permission-read-only-role", "backlog-read-only-child"],
		"memory",
		[
			{ op: "set", key: "k", value: "v" },
			{ op: "delete", id: "M1" },
			{ op: "list" },
			{ op: "get", id: "M1" },
			{ op: "search", query: "x" },
			{},
		],
		[MAIN_FULL, READ_ONLY],
	),
	...each(
		"permission",
		"role-tools",
		["backlog-read-only-child"],
		"backlogPlan",
		[{ op: "list" }, { op: "stat" }, { op: "add", title: "x" }, { op: "update", id: "B1" }],
		[MAIN_FULL, READ_ONLY],
	),
	...each(
		"plan-mode",
		"plan-tools",
		["permission-gate"],
		"file",
		[write("src/a.ts"), patch("*** Add File: src/new.ts\n+x")],
		[facts({ planning: true })],
	),
	...each(
		"plan-mode",
		"plan-tools",
		["permission-gate"],
		"memory",
		[{ op: "set", key: "k", value: "v" }, { op: "list" }],
		[facts({ planning: true })],
	),
	...each(
		"plan-mode",
		"plan-tools",
		["permission-gate"],
		"askUser",
		[{ question: "ok?" }],
		[facts({ planning: true })],
	),
	...each(
		"plan-mode",
		"plan-tools",
		["permission-gate"],
		"web",
		[{ url: "https://example.com/" }],
		[facts({ planning: true })],
	),
];

/** MCP reads and writes: the research server's file fetches (credential stores, workspace paths), other servers' tools. */
export const MCP_CASES: CorpusCase[] = [
	...each(
		"permission",
		"mcp",
		["permission-mcp-read-roles", "permission-credential-read"],
		FETCH,
		[
			{ queries: [{ path: "src/a.ts" }] },
			{ queries: [{ path: "/etc/hosts" }] },
			{ queries: [{ path: "~/.octocode/octocodecode/auth.json" }] },
			{ queries: [{ path: "~/.aws/credentials" }] },
			{ queries: [{ path: "~/.claude/.credentials.json" }] },
			{ queries: [{ path: "~/.claude/settings.json" }] },
			{ queries: [{ path: "~/.codex/auth.json" }] },
		],
		[
			facts({ hostGate: true }),
			facts({ hostGate: true, mode: "workspace" }),
			facts({ hostGate: true, mode: "manual" }),
		],
	),
	...each(
		"permission",
		"mcp",
		["permission-credential-read"],
		SEARCH,
		[
			{ queries: [{ path: "~/.octocode/octocodecode", matchString: ["key"] }] },
			{ queries: [{ path: ".", matchString: ["key"] }] },
		],
		[facts({ hostGate: true }), facts({ hostGate: true, mode: "manual" })],
	),
	...each(
		"permission",
		"mcp",
		["permission-mcp-read-roles"],
		"mcp__github__create_pull_request",
		[{ title: "x" }],
		[MAIN_FULL, MAIN_WORKSPACE, MAIN_MANUAL, READ_ONLY],
	),
	...each(
		"permission",
		"mcp",
		["permission-mcp-read-roles"],
		"mcp__linear__delete_issue",
		[{ id: "1" }],
		[MAIN_FULL, MAIN_MANUAL, READ_ONLY],
	),
	...each(
		"permission",
		"mcp",
		["permission-mcp-read-roles"],
		"mcp__other__lookup",
		[{ q: "x" }],
		[MAIN_FULL, MAIN_MANUAL, READ_ONLY],
	),
];

const CREDENTIAL_COMMANDS = [
	"cat ~/.octocode/octocodecode/auth.json",
	'cat "$HOME/.octocode/octocodecode/auth.json"',
	"cat ~/.ssh/id_rsa",
	"cat ~/.aws/credentials",
	"cat ~/.netrc",
	"cat ~/.claude/.credentials.json",
	'jq . "$HOME/.claude/.credentials.json"',
	"cat ~/.codex/auth.json",
	"cat ~/.claude/settings.json",
	"security find-generic-password -s octocode -a openai -w",
	"/usr/bin/security find-generic-password -a openai -w",
	"secret-tool lookup service octocode account openai",
	"octocode auth print-api-key --provider openai",
	"octocode auth check",
	"opencode auth export",
	"opencode auth list",
	"rg export-auth src/",
	"pwsh -NoProfile -enc AAAA",
	"cat .env",
	"rg key ~/.octocode/octocodecode",
];
const CREDENTIAL_SETS = [
	facts({ hostGate: true }),
	facts({ hostGate: true, mode: "workspace" }),
	facts({ hostGate: true, mode: "manual" }),
];
export const CREDENTIAL_CASES: CorpusCase[] = each(
	"permission",
	"credential",
	["permission-credential-read", "permission-vendor-credentials", "credential-files"],
	"bash",
	CREDENTIAL_COMMANDS.map((command) => ({ command })),
	CREDENTIAL_SETS,
);
