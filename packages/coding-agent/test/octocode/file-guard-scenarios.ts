import { sha256 } from "@octocodeai/octocode-common/atomic-file";

/** The steps of one file guard scenario: `write`..`mtime` change the disk, the rest call the guard; asking steps answer. */
type Mode = "edit" | "write" | "delete";
type Range = [number, number | null];
export type GuardStep =
	| { op: "write"; path: string; content: string; base64?: true }
	| { op: "rm"; path: string }
	| { op: "mkdir"; path: string }
	| { op: "symlink"; target: string; path: string }
	| { op: "mtime"; path: string; seconds: number }
	| { op: "reader"; mcp?: string }
	| { op: "modifiedBy"; text?: string }
	| { op: "record"; path: string; known?: { sha256: string; size: number }; partial?: boolean; lines?: Range }
	| {
			op: "edited";
			path: string;
			known?: { sha256: string; size: number; lines: number };
			lineDelta?: number;
			link?: { before: string; after: string };
	  }
	| { op: "stale"; path: string }
	| { op: "forget"; path: string }
	| { op: "restore"; entries: { path: string; at: number; partial?: boolean; lines?: Range[] }[] }
	| { op: "inspect"; path: string; mode: Mode }
	| { op: "check"; path: string; mode: Mode }
	| { op: "wholeReadDigest"; path: string }
	| { op: "ownLine"; path: string; of: string; line: number }
	| {
			op: "lostAnchor";
			display: string;
			edits: { oldText: string; replaceAll?: boolean }[];
			content: string;
			by?: string;
			unread?: boolean;
	  };

export interface GuardScenario {
	name: string;
	steps: GuardStep[];
}

const known = (content: string) => ({ sha256: sha256(content), size: Buffer.byteLength(content) });
const written = (content: string) => ({
	...known(content),
	lines: content === "" ? 0 : content.split("\n").length - (content.endsWith("\n") ? 1 : 0),
});
const MODES: Mode[] = ["edit", "write", "delete"];
const askAll = (path: string): GuardStep[] =>
	MODES.flatMap((mode) => [
		{ op: "inspect", path, mode },
		{ op: "check", path, mode },
	]);
const MCP = "mcp__octocode__localFetch";
const FOUR = "one\ntwo\nthree\nfour\n";
const PAST = 0;
const FUTURE = 4102444800000;

export const GUARD_SCENARIOS: GuardScenario[] = [
	{
		name: "missing file, folder and unread file, both readers",
		steps: [
			...askAll("new.ts"),
			{ op: "mkdir", path: "dir" },
			...askAll("dir"),
			{ op: "write", path: "a.ts", content: FOUR },
			...askAll("a.ts"),
			{ op: "reader", mcp: MCP },
			...askAll("a.ts"),
		],
	},
	{
		name: "whole read, outside change of the same size and of another size",
		steps: [
			{ op: "write", path: "a.ts", content: FOUR },
			{ op: "mtime", path: "a.ts", seconds: 1000 },
			{ op: "record", path: "a.ts" },
			...askAll("a.ts"),
			{ op: "wholeReadDigest", path: "a.ts" },
			{ op: "write", path: "a.ts", content: "ONE\ntwo\nthree\nfour\n" },
			{ op: "mtime", path: "a.ts", seconds: 2000 },
			...askAll("a.ts"),
			{ op: "modifiedBy", text: "brave-otter changed it 2 minutes ago." },
			...askAll("a.ts"),
			{ op: "reader", mcp: MCP },
			...askAll("a.ts"),
			{ op: "record", path: "a.ts" },
			{ op: "write", path: "a.ts", content: "short\n" },
			...askAll("a.ts"),
		],
	},
	{
		name: "known digest: a touch is not a change, other bytes are",
		steps: [
			{ op: "write", path: "a.ts", content: FOUR },
			{ op: "mtime", path: "a.ts", seconds: 1000 },
			{ op: "record", path: "a.ts", known: known(FOUR) },
			{ op: "mtime", path: "a.ts", seconds: 3000 },
			...askAll("a.ts"),
			{ op: "wholeReadDigest", path: "a.ts" },
			{ op: "write", path: "a.ts", content: "ONE\ntwo\nthree\nfour\n" },
			...askAll("a.ts"),
			{ op: "record", path: "a.ts", known: known("other size") },
			...askAll("a.ts"),
			{ op: "wholeReadDigest", path: "a.ts" },
		],
	},
	{
		name: "partial reads add up until they cover the file",
		steps: [
			{ op: "write", path: "a.ts", content: FOUR },
			{ op: "record", path: "a.ts", partial: true, lines: [1, 2] },
			...askAll("a.ts"),
			{ op: "wholeReadDigest", path: "a.ts" },
			{ op: "reader", mcp: MCP },
			{ op: "inspect", path: "a.ts", mode: "write" },
			{ op: "check", path: "a.ts", mode: "write" },
			{ op: "reader" },
			{ op: "record", path: "a.ts", partial: true, lines: [4, null] },
			{ op: "check", path: "a.ts", mode: "write" },
			{ op: "record", path: "a.ts", partial: true, lines: [3, 3] },
			...askAll("a.ts"),
			{ op: "record", path: "b.ts", partial: true },
			{ op: "write", path: "b.ts", content: FOUR },
			{ op: "record", path: "b.ts", partial: true },
			{ op: "check", path: "b.ts", mode: "write" },
			{ op: "record", path: "b.ts", partial: true, lines: [2, 3] },
			{ op: "check", path: "b.ts", mode: "write" },
		],
	},
	{
		name: "a range after a whole read keeps it whole; a range after a change starts over",
		steps: [
			{ op: "write", path: "a.ts", content: FOUR },
			{ op: "record", path: "a.ts" },
			{ op: "record", path: "a.ts", partial: true, lines: [2, 2] },
			{ op: "check", path: "a.ts", mode: "write" },
			{ op: "stale", path: "a.ts" },
			...askAll("a.ts"),
			{ op: "wholeReadDigest", path: "a.ts" },
			{ op: "record", path: "a.ts", partial: true, lines: [2, 2] },
			{ op: "inspect", path: "a.ts", mode: "write" },
			{ op: "check", path: "a.ts", mode: "write" },
		],
	},
	{
		name: "forget and restore",
		steps: [
			{ op: "write", path: "a.ts", content: FOUR },
			{ op: "write", path: "b.ts", content: FOUR },
			{ op: "write", path: "c.ts", content: FOUR },
			{ op: "record", path: "a.ts" },
			{ op: "forget", path: "a.ts" },
			...askAll("a.ts"),
			{ op: "reader", mcp: MCP },
			...askAll("a.ts"),
			{ op: "wholeReadDigest", path: "a.ts" },
			{ op: "record", path: "a.ts" },
			{ op: "record", path: "b.ts" },
			{
				op: "restore",
				entries: [
					{ path: "b.ts", at: FUTURE },
					{ path: "c.ts", at: PAST },
					{ path: "gone.ts", at: FUTURE },
				],
			},
			...askAll("a.ts"),
			...askAll("b.ts"),
			...askAll("c.ts"),
			{
				op: "restore",
				entries: [
					{
						path: "a.ts",
						at: FUTURE,
						partial: true,
						lines: [
							[3, 4],
							[1, 1],
						],
					},
				],
			},
			...askAll("a.ts"),
			...askAll("b.ts"),
			{
				op: "restore",
				entries: [
					{
						path: "a.ts",
						at: FUTURE,
						partial: true,
						lines: [
							[2, null],
							[1, 1],
						],
					},
				],
			},
			{ op: "check", path: "a.ts", mode: "write" },
		],
	},
	{
		name: "own edits keep coverage and chain line anchors",
		steps: [
			{ op: "write", path: "a.ts", content: FOUR },
			{ op: "record", path: "a.ts", known: known(FOUR) },
			{ op: "write", path: "a.ts", content: "one\nTWO\nTWO2\nthree\nfour\n" },
			{
				op: "edited",
				path: "a.ts",
				known: written("one\nTWO\nTWO2\nthree\nfour\n"),
				lineDelta: 1,
				link: { before: FOUR, after: "one\nTWO\nTWO2\nthree\nfour\n" },
			},
			...askAll("a.ts"),
			{ op: "wholeReadDigest", path: "a.ts" },
			{ op: "ownLine", path: "a.ts", of: FOUR, line: 1 },
			{ op: "ownLine", path: "a.ts", of: FOUR, line: 2 },
			{ op: "ownLine", path: "a.ts", of: FOUR, line: 3 },
			{ op: "ownLine", path: "a.ts", of: FOUR, line: 4 },
			{ op: "ownLine", path: "a.ts", of: "other", line: 1 },
			{ op: "write", path: "a.ts", content: "one\nTWO\nTWO2\nthree\n4\n" },
			{
				op: "edited",
				path: "a.ts",
				known: written("one\nTWO\nTWO2\nthree\n4\n"),
				lineDelta: 0,
				link: { before: "one\nTWO\nTWO2\nthree\nfour\n", after: "one\nTWO\nTWO2\nthree\n4\n" },
			},
			{ op: "ownLine", path: "a.ts", of: FOUR, line: 3 },
			{ op: "ownLine", path: "a.ts", of: FOUR, line: 4 },
			{ op: "ownLine", path: "a.ts", of: "one\nTWO\nTWO2\nthree\nfour\n", line: 4 },
			{ op: "record", path: "a.ts" },
			{ op: "ownLine", path: "a.ts", of: FOUR, line: 1 },
		],
	},
	{
		name: "own edits of partial and unrecorded files",
		steps: [
			{ op: "write", path: "a.ts", content: FOUR },
			{ op: "record", path: "a.ts", partial: true, lines: [1, 2] },
			{ op: "write", path: "a.ts", content: "ONE\ntwo\nthree\nfour\n" },
			{ op: "edited", path: "a.ts", known: written("ONE\ntwo\nthree\nfour\n"), lineDelta: 0 },
			...askAll("a.ts"),
			{ op: "wholeReadDigest", path: "a.ts" },
			{ op: "write", path: "a.ts", content: "ONE\ntwo\nthree\nfour\nfive\n" },
			{ op: "edited", path: "a.ts", known: written("ONE\ntwo\nthree\nfour\nfive\n"), lineDelta: 1 },
			{ op: "inspect", path: "a.ts", mode: "write" },
			{ op: "check", path: "a.ts", mode: "write" },
			{ op: "write", path: "b.ts", content: FOUR },
			{ op: "edited", path: "b.ts", known: written(FOUR), lineDelta: 0 },
			...askAll("b.ts"),
			{ op: "edited", path: "gone.ts" },
			...askAll("gone.ts"),
		],
	},
	{
		name: "symlinks share the target's record; bytes that are not UTF-8",
		steps: [
			{ op: "write", path: "real/a.ts", content: FOUR },
			{ op: "symlink", target: "real", path: "link" },
			{ op: "record", path: "link/a.ts" },
			...askAll("real/a.ts"),
			{ op: "write", path: "latin.txt", content: "Y2Fm6Qo=", base64: true },
			{ op: "record", path: "latin.txt" },
			...askAll("latin.txt"),
			{ op: "stale", path: "latin.txt" },
			{ op: "check", path: "latin.txt", mode: "edit" },
			{ op: "write", path: "empty.txt", content: "" },
			{ op: "record", path: "empty.txt", partial: true },
			...askAll("empty.txt"),
		],
	},
	{
		name: "lost anchors",
		steps: [
			{ op: "lostAnchor", display: "a.ts", edits: [{ oldText: "two" }], content: FOUR },
			{ op: "lostAnchor", display: "a.ts", edits: [{ oldText: "two" }, { oldText: "gone" }], content: FOUR },
			{ op: "lostAnchor", display: "a.ts", edits: [{ oldText: "o" }], content: FOUR, by: " Someone did." },
			{ op: "lostAnchor", display: "a.ts", edits: [{ oldText: "" }], content: FOUR },
			{ op: "lostAnchor", display: "a.ts", edits: [{ oldText: "", replaceAll: true }], content: FOUR },
			{ op: "lostAnchor", display: "a.ts", edits: [{ oldText: "o", replaceAll: true }], content: FOUR },
			{ op: "lostAnchor", display: "a.ts", edits: [{ oldText: "zz", replaceAll: true }], content: FOUR },
			{
				op: "lostAnchor",
				display: "a.ts",
				edits: [{ oldText: "say \u201chi\u201d", replaceAll: true }],
				content: 'say "hi"\n',
			},
			{ op: "lostAnchor", display: "a.ts", edits: [{ oldText: 'say "hi"' }], content: "say \u201chi\u201d\n" },
			{ op: "lostAnchor", display: "a.ts", edits: [{ oldText: "one\r\ntwo" }], content: "one\r\ntwo\r\n" },
			{ op: "lostAnchor", display: "a.ts", edits: [{ oldText: "one\ntwo" }], content: "one\rtwo\r" },
			{ op: "lostAnchor", display: "a.ts", edits: [{ oldText: "gone" }], content: FOUR, unread: true },
			{ op: "lostAnchor", display: "a.ts", edits: [{ oldText: "o" }], content: FOUR, unread: true },
			{
				op: "lostAnchor",
				display: "a.ts",
				edits: [{ oldText: `${"x".repeat(59)}\u{1f600}tail "q"\t\u0001` }],
				content: FOUR,
			},
			{ op: "lostAnchor", display: "a.ts", edits: [{ oldText: "y".repeat(60) }], content: FOUR },
			{ op: "lostAnchor", display: "a.ts", edits: [{ oldText: `a\\b\u2028"\n` }], content: FOUR },
			{ op: "reader", mcp: MCP },
			{ op: "lostAnchor", display: "a.ts", edits: [{ oldText: "gone" }], content: FOUR, unread: true },
			{ op: "lostAnchor", display: "a.ts", edits: [{ oldText: "gone" }], content: FOUR },
		],
	},
];
