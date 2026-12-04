import { facts, MAIN_FULL, MAIN_MANUAL, READ_ONLY } from "./facts.ts";
import { BROWSER, DESKTOP, each, goto, patch, SEARCH, write } from "./tables.ts";
import type { CorpusCase } from "./types.ts";

/** Calls for the steps before the permission step: browser addresses, held paths, a peer's checkout, repeated calls. */

const METADATA_ADDRESSES = [
	"http://169.254.169.254/latest",
	"http://169.254.169.254/latest/meta-data/iam/security-credentials/",
	"http://metadata.internal/",
	"http://metadata.google.internal/computeMetadata/v1/",
	"http://[fd00:ec2::254]/latest/meta-data/",
	"http://100.100.100.200/latest/meta-data/",
	"http://[::ffff:169.254.169.254]/",
	"https://example.com/",
	"http://10.0.0.1/",
	"http://127.0.0.1:3000/",
	"about:blank",
];
export const METADATA_CASES: CorpusCase[] = [
	...each(
		"metadata",
		"browser-address",
		["browser-mcp-permission", "permission-findings"],
		BROWSER,
		METADATA_ADDRESSES.map(goto),
		[MAIN_FULL, MAIN_MANUAL, READ_ONLY],
	),
	...each(
		"metadata",
		"browser-address",
		["browser-mcp-permission"],
		"mcp__browser__open",
		METADATA_ADDRESSES.map((url) => ({ url })),
		[MAIN_FULL],
	),
	...each(
		"metadata",
		"desktop-address",
		["desktop-mcp-permission"],
		DESKTOP,
		["http://169.254.169.254/latest", "https://example.com/"].map((url) => ({ url })),
		[MAIN_FULL],
	),
	// Only a browser call opens an address: the shell and `web` tools reach the host by their own checks.
	...each(
		"metadata",
		"other-tools",
		["browser-mcp-permission", "web-tool"],
		"bash",
		["curl 169.254.169.254", "curl http://metadata.google.internal/", "curl https://example.com/"].map((command) => ({
			command,
		})),
		[MAIN_FULL],
	),
	...each(
		"metadata",
		"other-tools",
		["web-tool"],
		"web",
		[
			"http://169.254.169.254/latest/meta-data/",
			"http://[fd00:ec2::254]/latest/meta-data/",
			"https://example.com/",
		].map((url) => ({ url })),
		[MAIN_FULL],
	),
];

const HELD = ["src/a.ts"];
const HOLDING = facts({ reserved: HELD });
const RESERVATION_COMMANDS = [
	"echo x > src/a.ts",
	"echo x >> src/a.ts",
	"sed -i s/a/b/ src/a.ts",
	"rm src/a.ts",
	"mv src/a.ts src/b.ts",
	"cp src/b.ts src/a.ts",
	"touch src/a.ts",
	"tee src/a.ts",
	"echo x > src/b.ts",
	"cat src/a.ts",
	"rg x src",
	"cd src && echo x > a.ts",
	"for c in a b; do rg x . > src/$c.ts; done",
	"F=src/a.ts; rg x . > $F",
	"git checkout .",
	"git checkout -- src/a.ts",
	"git status",
	"yarn oxfmt src/a.ts",
	"yarn oxfmt .",
	'python3 -c \'open("src/a.ts", "w").write("x")\'',
	"node -e 'x'",
	"powershell -Command Set-Content src/a.ts x",
	"ls > .octocode/agent/tmp/out.log",
];
export const RESERVATION_CASES: CorpusCase[] = [
	...each(
		"reservation",
		"bash-write",
		["bash-reservation-expansion", "bash-held-relaxed", "reservation-script-confinement", "shell-reservation-stages"],
		"bash",
		RESERVATION_COMMANDS.map((command) => ({ command })),
		[HOLDING],
	),
	...each(
		"reservation",
		"file-tool",
		["permission-reservation-ask"],
		"file",
		[
			write("src/a.ts"),
			write("src/b.ts"),
			patch("*** Update File: src/a.ts\n@@\n-a\n+b"),
			patch("*** Update File: src/b.ts\n*** Move to: src/a.ts\n@@\n-a\n+b"),
		],
		[HOLDING],
	),
];

const PEER_COMMANDS = [
	"git stash",
	"git stash pop",
	"git restore src/a.ts",
	"git checkout -- src/a.ts",
	"git checkout .",
	"git add .",
	"git commit -m wip",
	"git reset --hard HEAD",
	"git status",
	"git stash list",
	"git worktree add ../wt",
];
export const PEER_CASES: CorpusCase[] = each(
	"git-state",
	"peer-session",
	["permission-git-state-peers", "permission-git-state"],
	"bash",
	PEER_COMMANDS.map((command) => ({ command })),
	[facts({ peers: true }), MAIN_FULL],
);

/** The same call made again and again with the same outcome: the loop guard refuses once the streak reaches its limit. */
const LOOP_TOOLS: Array<[string, Record<string, unknown>]> = [
	["bash", { command: "rg foo src" }],
	["bash", { command: "yarn test" }],
	["bash", { command: "sleep 5" }],
	["file", write("src/a.ts")],
	["memory", { op: "set", key: "k", value: "v" }],
	["memory", { op: "get", id: "M1" }],
	["askUser", { question: "ok?" }],
	["backlogPlan", { op: "list" }],
	[SEARCH, { queries: [{ path: ".", matchString: ["x"] }] }],
];
const REPEATS = [2, 5, 6, 7, 8, 9];
export const LOOP_CASES: CorpusCase[] = LOOP_TOOLS.flatMap(([tool, input]) =>
	REPEATS.map((repeats): CorpusCase => ({
		step: "loop",
		area: "identical-calls",
		source: ["loop-guard", "loop-guard-pipeline"],
		tool,
		input,
		facts: facts({ repeats }),
	})),
);
