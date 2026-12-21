import { TerminalFooterStateSchema, TerminalHostFrameSchema } from "@octocodeai/octocode-contracts";
import { readFileSync } from "node:fs";
import { Value } from "typebox/value";
import { describe, expect, it } from "vitest";
import {
	agentResult,
	createAgentTallyStore,
	mergeReadyNotice,
	noteAgentResult,
	setMergeReady,
	tallyCounts,
} from "../../src/octocode/shared/agent-tally.ts";
import { SessionTally } from "../../src/octocode/ui/footer/session-tally.ts";

const outcome = (type: string, path: string, diff: string, beforeDigest: string | null = "d") => ({
	ok: true,
	type,
	path,
	diff,
	receipt: { beforeDigest },
});
const change = (...outcomes: unknown[]) => ({
	toolName: "file",
	input: {},
	isError: false,
	details: { outcomes },
});

describe("session tally", () => {
	it("counts files net, with the lines added and removed", () => {
		const tally = new SessionTally();
		tally.tool(change(outcome("write", "new.ts", "+a\n+b", null), outcome("edit", "old.ts", "-x\n+y")));
		tally.tool(change(outcome("edit", "new.ts", "+c")));
		tally.tool(change(outcome("delete", "gone.ts", "-1\n-2\n-3")));
		expect(tally.state().changes).toEqual({ added: 1, modified: 1, deleted: 1, plus: 4, minus: 4 });
	});

	it("does not count a file created and deleted again, and ignores failed calls", () => {
		const tally = new SessionTally();
		tally.tool(change(outcome("write", "tmp.ts", "+a", null)));
		tally.tool(change(outcome("delete", "tmp.ts", "-a")));
		tally.tool({ ...change(outcome("edit", "x.ts", "+z")), isError: true });
		expect(tally.state().changes).toBeUndefined();
	});

	it("keeps plus and minus net: an edited file deleted again counts only the lines it had", () => {
		const tally = new SessionTally();
		tally.tool(change(outcome("write", "tmp.ts", "+a\n+b", null)));
		tally.tool(change(outcome("edit", "old.ts", "-x\n+y\n+z")));
		// old.ts had 3 lines, +2 -1 made it 4; deleting removes those 4.
		tally.tool(change(outcome("delete", "old.ts", "-1\n-2\n-3\n-4")));
		expect(tally.state().changes).toEqual({ added: 1, modified: 0, deleted: 1, plus: 2, minus: 3 });
		tally.tool(change(outcome("delete", "tmp.ts", "-a\n-b")));
		expect(tally.state().changes).toEqual({ added: 0, modified: 0, deleted: 1, plus: 0, minus: 3 });
	});

	it("counts distinct sources and saved reports", () => {
		const tally = new SessionTally();
		const call = (toolName: string, input: unknown, details?: unknown) =>
			tally.tool({ toolName, input, details, isError: false });
		call("web", { url: "https://a.dev" });
		expect(call("web", { url: "https://a.dev" })).toBe(false);
		call("web", { query: "rust" });
		call("read", { path: "a.ts" });
		expect(call("read", { path: `${process.cwd()}/a.ts` })).toBe(false);
		expect(call("read", { path: "./sub/../a.ts" })).toBe(false);
		call("mcp__docs__search", {});
		expect(call("mcp__docs__search", { q: "again" })).toBe(false);
		call("mcp__octocode__localFetch", { path: "b.ts" });
		call("agent", {}, { reportArtifact: { sha256: "0".repeat(64), path: "/s/report-1.md" } });
		call("agent", {}, { reportArtifact: { sha256: "1".repeat(64), path: "/s/report-2.md" } });
		expect(tally.state()).toMatchObject({
			sources: { web: 2, files: 1, mcp: 2 },
			outputs: { count: 2, last: "report-2.md" },
		});
		tally.reset();
		expect(tally.state()).toEqual({});
	});
});

describe("agent tally", () => {
	it("counts the latest end of each child, including stopped ones", () => {
		const store = createAgentTallyStore();
		noteAgentResult(store, "a", "done");
		noteAgentResult(store, "b", "failed");
		noteAgentResult(store, "c", "stopped");
		noteAgentResult(store, "d", "blocked");
		noteAgentResult(store, "b", "done");
		setMergeReady(store, ["x", "y"]);
		expect(tallyCounts(store.getState())).toEqual({ done: 3, stopped: 1, failed: 0, mergeReady: 2 });
		expect(agentResult("stopped")).toBe("stopped");
	});

	it("words the merge-ready notice once per child, with the command", () => {
		expect(mergeReadyNotice("ab12", "done")).toBe(
			"◈ ab12 finished · unmerged branch (/agents merge ab12 · /agents discard ab12)",
		);
		expect(mergeReadyNotice("ab12", "failed")).toContain("▲ ab12 failed · partial commits saved");
	});
});

describe("footer wire", () => {
	const state = {
		usage: { input: 0, cacheRead: 0, output: 0, cost: 0, unpriced: false },
		outputs: { count: 3, last: "report.md" },
		sources: { web: 1, files: 2, mcp: 3 },
		agents: { live: 1, done: 2, failed: 0, mergeReady: 1 },
		changes: { added: 1, modified: 2, deleted: 0, plus: 88, minus: 12 },
	};

	it("accepts the new fields and refuses a negative count", () => {
		expect(Value.Check(TerminalFooterStateSchema, state)).toBe(true);
		expect(Value.Check(TerminalFooterStateSchema, { ...state, agents: { ...state.agents, failed: -1 } })).toBe(false);
		expect(Value.Check(TerminalFooterStateSchema, { ...state, changes: { added: 1 } })).toBe(false);
	});

	it("the Rust fixture's footer frame is a valid host frame carrying them", () => {
		const file = new URL("../../../../crates/octocode-tui/fixtures/wire/host.ndjson", import.meta.url);
		const frames = readFileSync(file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		const footer = frames.find((frame) => frame.type === "host.footer" && frame.state.agents);
		expect(footer).toBeDefined();
		expect(Value.Check(TerminalHostFrameSchema, footer)).toBe(true);
	});
});

describe("footer state carries only what the wire allows", () => {
	it("a single changed file gives a state the footer schema accepts", () => {
		const tally = new SessionTally();
		tally.tool(change(outcome("edit", "/work/a.ts", "+a\n-b")));
		const { changes } = tally.state();
		expect(
			Value.Check(TerminalFooterStateSchema, {
				usage: { input: 0, cacheRead: 0, output: 0, cost: 0, unpriced: false },
				changes,
			}),
		).toBe(true);
	});

	it("names the one file for the turn line when given a folder", () => {
		const tally = new SessionTally();
		tally.tool(change(outcome("edit", "/work/a.ts", "+a\n-b")));
		expect(tally.state("/work").changes?.only).toEqual({ path: "a.ts", plus: 1, minus: 1 });
	});
});
