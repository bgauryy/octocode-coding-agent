import "../bundle.ts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runOctocodeAgent } from "../../src/adapters/octocode-agent/index.ts";
import type { Responder } from "../../src/gateway.ts";
import { textOf, Trace, type CapturedRequest } from "../../src/trace.ts";
import { gateway, mcp, searchTool } from "../helpers.ts";
import { anthropicHome, gatedProxy, traceRows, writeTrace, type TraceRow } from "./cache-trace.ts";
import { requireBundle } from "./support.ts";
import { position } from "./script-position.ts";

/**
 * Measured on the bundled agent over the Anthropic wire (scripted model, no network), plus ~5%. Raise only with a
 * reviewed reason; the trace JSON in `.octocode/tmp/cache-trace/` shows the measured values.
 */
const CEILING = {
	/** Every tool declared at the top level; an MCP server connecting mid-span is declared at the next span (compaction). */
	none: {
		/** Request 1: tool definitions, system prompt. Thin MCP declarations keep short enums, `maxItems` and `required`
		 * (review CK-013, user decision): tools re-pinned at 43,626 B measured plus 5%. */
		// Our tools plus the bundled MCP tool text.
		toolsBytes: 54_500,
		systemBytes: 31_600,
		/** The MCP server's tool definition, appended after the compaction, and the connect's message-borne `mcps` delta. */
		mcpToolDeltaBytes: 250,
		mcpMessageDeltaBytes: 5_300,
		/** The date rollover: one `environment` section update, no head edit. */
		dateDeltaBytes: 580,
	},
	/** Rare native tools listed, not declared; the connect adds an in-place tool block. */
	changes: {
		/** Every bundled Octocode MCP tool is declared up front (user decision), GitHub and package tools included; richer
		 * thin declarations (CK-013) re-pinned at 42,259 B measured plus 5%. */
		// Our tools plus the bundled MCP tool text.
		toolsBytes: 45_900,
		systemBytes: 33_000,
		mcpToolDeltaBytes: 320,
		mcpMessageDeltaBytes: 6_600,
		dateDeltaBytes: 399,
	},
};
type Transport = keyof typeof CEILING;
type Measured = Record<keyof (typeof CEILING)["none"], number>;
/** Anthropic accepts at most four explicit cache breakpoints per request. */
const MAX_MARKERS = 4;

const FLAGS = ["--mode", "json", "--no-session", "--offline", "--trust", "--model", "testkit/scripted"];
const notes = (lines: number) =>
	Array.from({ length: lines }, (_, i) => `note ${i}: the quick brown fox jumps over the lazy dog`).join("\n");
/** About 44k estimated tokens (the agent counts 2.5 characters per token for the scripted model). */
const FILLER = notes(2000);
/**
 * About 48k estimated tokens: the provider count after T2 (about 38.7k with the current thin declarations) plus this
 * turn passes the 96k window's 86,400 usable tokens, so the agent compacts on its own, and the full window leaves no
 * room for a summary inside the session's request: it is written by the standalone compactor these checks read. The
 * system prompt, tools and this turn alone stay under the kept-context ceiling (`contextWindow - reserveTokens - keepRecentTokens`),
 * which lets T3 stay unsplit (one compactor call) while leaving room for a summary; a much larger turn splits or fails.
 */
const OVERFLOW = notes(2000);
const TURNS = [
	`T1 read a.txt\n${FILLER}`,
	"T2 connect docs and search it",
	`T3 keep these notes\n${OVERFLOW}`,
	"T4 finish",
];

/** The turn marker of the newest scripted user message (`T1`…`T4`) and the assistant replies since it. */
const view = (requests: CapturedRequest[]): Trace => {
	const t = new Trace();
	t.requests.push(...requests);
	return t;
};

describe("cache trace (scripted gateway, real bundle, Anthropic wire)", () => {
	it("the change classifier tells an appended delta from an edit of earlier bytes", () => {
		const req = (system: unknown, tools: unknown[], messages: unknown[]): CapturedRequest =>
			({ index: 0, messages: [], raw: { system, tools, messages } }) as unknown as CapturedRequest;
		const marked = { type: "ephemeral" };
		const t1 = { name: "a", input_schema: { cache_control: "not a marker" } };
		const t2 = { name: "b", cache_control: marked };
		const sys = "<tools>\nx\n</tools>\n<env>\nday 1\n</env>";
		const u1 = { role: "user", content: [{ type: "text", text: "hi", cache_control: marked }] };
		const u2 = { role: "user", content: [{ type: "text", text: "next" }] };
		const rows = traceRows([
			req(sys, [t1], [u1]),
			req(sys, [t1, t2], [u1, u2]),
			req(sys.replace("day 1", "day 2"), [t2, t1], [u2]),
		]);
		expect(rows.map((r) => r.markers)).toEqual([1, 2, 1]);
		// A moved marker is not a change; an appended tool or message is an append.
		expect(rows[1].change).toMatchObject({ tools: { kind: "append", at: "b" }, messages: { kind: "append" } });
		expect(rows[1].firstChanged).toBe("tools:append@b");
		// Reordered tools, an edited section and a rewritten history are edits, located at their first difference.
		expect(rows[2].change).toMatchObject({
			tools: { kind: "edit", at: "b" },
			system: { kind: "edit", at: "env" },
			messages: { kind: "edit", at: "messages[0]" },
		});
	});

	it(
		"transport none: tool round, mid-session MCP connect and compaction keep the prefix and append every change",
		{ timeout: 150_000 },
		async (ctx) => {
			requireBundle(ctx);
			const s = await scenario("none");
			const { main, rows, connect, compacted, rollover } = s;
			const segments = [main.slice(0, connect), main.slice(connect, compacted), main.slice(compacted)];
			for (const seg of segments) {
				expect(seg.length, "each segment has a warm request").toBeGreaterThanOrEqual(2);
				expect(view(seg)).toKeepStablePrefix({ raw: true });
			}
			const [cold] = rows;
			for (const [i, r] of rows.entries()) {
				expect(r.markers, `request ${r.index}: cache markers`).toBeLessThanOrEqual(MAX_MARKERS);
				// The system prompt never changes within the session: section updates travel in messages.
				expect(r.hash.system, `request ${r.index}: system hash`).toBe(cold.hash.system);
				if (i === 0) continue;
				if (i < compacted) expect(r.hash.tools, `request ${r.index}: tools hash`).toBe(cold.hash.tools);
				else if (i > compacted) expect(r.hash.tools, `request ${r.index}: tools hash`).toBe(rows[compacted].hash.tools);
				// Every change other than the compaction is an append: no earlier message is rewritten.
				if (i !== compacted) expect(r.change.messages.kind, `request ${r.index}: messages`).toBe("append");
			}
			// Transport none: the MCP connect keeps the top-level tool list (the server's tools are callable, declared at
			// the next span), so the connect request reads the whole previous prompt from cache.
			const at = rows[connect];
			const before = rows[connect - 1];
			expect(at.change.tools.kind).toBe("same");
			expect(at.change.system.kind).toBe("same");
			expect(at.inlineTools.added).toEqual([]);
			expect(at.cachedTokens ?? 0).toBeGreaterThan(0);
			expect(at.cachedTokens ?? 0).toBeGreaterThanOrEqual((before.promptTokens ?? 0) - 1);
			expectRollover(rows, rollover);
			// The compaction rewrites the messages anyway: the new span declares the server's tool there.
			const post = rows[compacted];
			expect(post.change.tools).toMatchObject({ kind: "append", at: "mcp__docs__search" });
			expect(post.change.system.kind).toBe("same");
			expect(post.change.messages.kind).toBe("edit");
			expectCeilings("none", {
				toolsBytes: cold.bytes.tools,
				systemBytes: cold.bytes.system,
				mcpToolDeltaBytes: post.bytes.tools - rows[compacted - 1].bytes.tools,
				mcpMessageDeltaBytes: at.bytes.messages - before.bytes.messages,
				dateDeltaBytes: dateDelta(rows, rollover),
			});
		},
	);

	it(
		"transport changes: the MCP connect arrives as an in-place tool block and keeps the cached prefix",
		{ timeout: 150_000 },
		async (ctx) => {
			requireBundle(ctx);
			const s = await scenario("changes", { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true });
			const { main, rows, connect, compacted, rollover } = s;
			const segments = [main.slice(0, compacted), main.slice(compacted)];
			for (const seg of segments) {
				expect(seg.length, "each segment has a warm request").toBeGreaterThanOrEqual(2);
				expect(view(seg)).toKeepStablePrefix({ raw: true });
			}
			const [cold] = rows;
			for (const [i, r] of rows.entries()) {
				expect(r.markers, `request ${r.index}: cache markers`).toBeLessThanOrEqual(MAX_MARKERS);
				expect(r.hash.system, `request ${r.index}: system hash`).toBe(cold.hash.system);
				// The top-level tool list never changes: tool changes travel in messages.
				expect(r.hash.tools, `request ${r.index}: tools hash`).toBe(cold.hash.tools);
				if (i > 0 && i !== compacted) expect(r.change.messages.kind, `request ${r.index}: messages`).toBe("append");
			}
			const at = rows[connect];
			const before = rows[connect - 1];
			expect(at.change.tools.kind).toBe("same");
			expect(at.change.system.kind).toBe("same");
			expect(at.change.messages.kind).toBe("append");
			expect(before.inlineTools.added).not.toContain("mcp__docs__search");
			expect(at.inlineTools.added).toContain("mcp__docs__search");
			// The connect request reads the whole previous prompt from cache (gateway estimate: chars / 4, rounded up).
			expect(at.cachedTokens ?? 0).toBeGreaterThan(0);
			expect(at.cachedTokens ?? 0).toBeGreaterThanOrEqual((before.promptTokens ?? 0) - 1);
			expectRollover(rows, rollover);
			expectCompaction(rows[compacted]);
			expectCeilings("changes", {
				toolsBytes: cold.bytes.tools,
				systemBytes: cold.bytes.system,
				mcpToolDeltaBytes: at.inlineTools.bytes - before.inlineTools.bytes,
				mcpMessageDeltaBytes: at.bytes.messages - before.bytes.messages,
				dateDeltaBytes: dateDelta(rows, rollover),
			});
		},
	);
});

describe("cache trace: the summary request shares the session's cached prefix", () => {
	it(
		"a compaction the agent requests is written inside the session's own request, after its cached prefix",
		{ timeout: 150_000 },
		async (ctx) => {
			requireBundle(ctx);
			const { main, shared, standalone } = await sharedSummaryScenario();
			expect(standalone, "no standalone summary request").toEqual([]);
			expect(shared.length, "a summary request inside the session's request").toBeGreaterThanOrEqual(1);
			for (const summary of shared) {
				const live = main.findLast((r) => r.index < summary.index);
				expect(live, "a session request precedes the summary").toBeDefined();
				// The same tools and system prompt as the session's last request, and its messages extended, not rewritten:
				// the summary request reads the whole live prefix from cache.
				const [first, row] = traceRows([live!, summary]);
				expect(row.hash.tools, `summary ${summary.index}: tools hash`).toBe(first.hash.tools);
				expect(row.hash.system, `summary ${summary.index}: system hash`).toBe(first.hash.system);
				expect(row.change.messages.kind, `summary ${summary.index}: messages`).toBe("append");
				expect(row.markers).toBeLessThanOrEqual(MAX_MARKERS);
				expect(view([live!, summary])).toKeepStablePrefix({ raw: true });
				// Gateway estimate (chars / 4, rounded up): the summary request reads every token of the live request.
				expect(row.cachedTokens ?? 0).toBeGreaterThanOrEqual((first.promptTokens ?? 0) - 1);
			}
			// The session's next request keeps the tools and system bytes and replaces the summarized history.
			const last = shared.at(-1)!;
			const next = main.find((r) => r.index > last.index);
			expect(next, "the session goes on after the summary").toBeDefined();
			expectCompaction(traceRows([main.findLast((r) => r.index < last.index)!, next!])[1]);
		},
	);
});

const SUMMARY_REQUEST = /context checkpoint summary/;
const lastUserText = (request: CapturedRequest): string =>
	textOf(request.messages.findLast((m) => m.role === "user")?.content ?? "");

/**
 * T0 a medium message; T1 a large message and a bash round, more than the recent part a compaction keeps; T2 the model
 * calls `compact`, which the agent runs when the reply ends, summarizing T0, and then resumes. The context stays below
 * the automatic threshold, so the window leaves room for the summary inside the session's own request.
 */
async function sharedSummaryScenario(): Promise<{
	main: CapturedRequest[];
	shared: CapturedRequest[];
	standalone: CapturedRequest[];
}> {
	const responder: Responder = ({ request, trace }) => {
		if (request.tools.length === 0 || SUMMARY_REQUEST.test(lastUserText(request))) {
			trace.record({ kind: "compaction", agent: request.agent, span: request.span });
			return { text: "## Summary\nT0 kept notes; T1 read a.txt." };
		}
		const { turn, replies } = position(request);
		if (turn === "T1" && replies === 0)
			return { toolCalls: [{ name: "bash", args: { command: "cat a.txt", reason: "read" } }] };
		if (turn === "T2" && replies === 0) return { toolCalls: [{ name: "compact", args: { focus: "finish T2" } }] };
		if (turn === "T2" && replies === 1) return { text: "T2 compacting" };
		return { text: turn === "T2" ? "resumed" : `${turn} done` };
	};
	const gw = await gateway({ responder });
	const home = anthropicHome({ gatewayUrl: gw.url, contextWindow: 96_000 });
	let run: Awaited<ReturnType<typeof runOctocodeAgent>>;
	try {
		run = await runOctocodeAgent({
			gatewayUrl: gw.url,
			args: [...FLAGS, `T0 keep these notes\n${notes(600)}`, `T1 read a.txt\n${notes(1700)}`],
			prompt: "T2 compact now",
			files: { "a.txt": "AAA\n" },
			env: { OCTOCODE_HOME: home.home },
			timeoutMs: 120_000,
		});
	} finally {
		home.close();
	}
	expect(
		run.exitCode,
		run.stderr.slice(-2000) + JSON.stringify(run.events.filter((event) => event.type === "agent_settled")),
	).toBe(0);
	expect(gw.errors).toEqual([]);
	const all = gw.trace.requests;
	const shared = all.filter((r) => r.tools.length > 0 && SUMMARY_REQUEST.test(lastUserText(r)));
	const standalone = all.filter((r) => r.tools.length === 0);
	const main = all.filter((r) => !shared.includes(r) && !standalone.includes(r));
	const file = writeTrace(process.env.TESTKIT_REPORT_DIR ?? ".octocode/tmp", "shared-summary", {
		scenario: [
			"T0: medium user message",
			"T1: large user message, one bash tool round",
			"T2: the compact tool; the agent compacts when the reply ends and resumes",
		],
		wire: "anthropic-messages (scripted gateway; markers are the agent's own)",
		contextWindow: 96_000,
		main: traceRows(main),
		shared: traceRows(shared),
	});
	console.info(`[guard:cache-trace] ${file}`);
	expect(gw.trace).toHaveCalledTool("compact");
	expect(gw.trace).toHaveCompacted();
	return { main, shared, standalone };
}

const dateDelta = (rows: TraceRow[], i: number): number => rows[i].bytes.messages - rows[i - 1].bytes.messages;

/** A new day appends one message: tools and the head stay byte-identical, so the cached prefix is untouched. */
function expectRollover(rows: TraceRow[], i: number): void {
	const r = rows[i];
	expect(r.hash.tools, "rollover: tools hash").toBe(rows[0].hash.tools);
	expect(r.hash.system, "rollover: system hash").toBe(rows[0].hash.system);
	expect(r.change.tools.kind).toBe("same");
	expect(r.change.system.kind).toBe("same");
	expect(r.change.messages.kind).toBe("append");
}

/** Compaction replaces history but keeps tools and system bytes. */
function expectCompaction(post: TraceRow): void {
	expect(post.change.tools.kind).toBe("same");
	expect(post.change.system.kind).toBe("same");
	expect(post.change.messages.kind).toBe("edit");
}

function expectCeilings(transport: Transport, measured: Measured): void {
	const ceiling = CEILING[transport];
	console.info(`[guard:cache-trace] ${JSON.stringify({ transport, measured, ceiling })}`);
	for (const k of Object.keys(ceiling) as (keyof Measured)[])
		expect(measured[k], `${transport} ${k}: measured ${measured[k]} vs ceiling ${ceiling[k]}`).toBeLessThanOrEqual(
			ceiling[k],
		);
}

interface Scenario {
	main: CapturedRequest[];
	rows: TraceRow[];
	/** Row of the first request after the MCP restart, and of the first request after the compaction. */
	connect: number;
	compacted: number;
	/** Row of the request that carries the date rollover. */
	rollover: number;
}

/**
 * T1 a large message and a bash round; T2 the model restarts the `docs` MCP server (down at startup) and searches it;
 * T3 a large message that overflows the window, so the agent compacts first; T4 a plain answer. One process, one
 * session; the trace lands in `scripted-<transport>.json`.
 */
async function scenario(transport: Transport, compat?: Record<string, unknown>): Promise<Scenario> {
	const proxy = await gatedProxy();
	let docsUrl = "";
	let compactorRequests = 0;
	// The agent's clock crosses midnight when T1 ends (see clock.mjs), so T2's prompt carries a new `Date:`.
	const flag = join(mkdtempSync(join(tmpdir(), "testkit-clock-")), "rollover");
	const tomorrow = new Date();
	tomorrow.setHours(24, 0, 0, 0);
	const rollOver = (): { text: string } => {
		writeFileSync(flag, "");
		return { text: "T1 done" };
	};
	const responder: Responder = ({ request, trace }) => {
		// The summary request carries no tools; every other request is the main conversation.
		if (request.tools.length === 0) {
			compactorRequests++;
			trace.record({ kind: "compaction", agent: request.agent, span: request.span });
			return { text: "## Summary\nT1 read a.txt; T2 connected docs and searched it." };
		}
		const { turn, replies } = position(request);
		if (turn === "T1")
			return replies === 0
				? { toolCalls: [{ name: "bash", args: { command: "cat a.txt", reason: "read" } }] }
				: rollOver();
		if (turn === "T2") {
			if (replies === 0) {
				// The server comes up now: the startup connect failed, the restart reaches it.
				proxy.open(docsUrl);
				return { toolCalls: [{ name: "mcp", args: { intent: "restart", server: "docs", reason: "connect" } }] };
			}
			if (replies === 1) return { toolCalls: [{ name: "mcp__docs__search", args: { query: "cache" } }] };
			return { text: "T2 done" };
		}
		return { text: `${turn} done` };
	};
	const gw = await gateway({ responder });
	const docs = mcp(gw, "docs", [searchTool]);
	docs.tool("search").returns("DOCS-HIT-9");
	docsUrl = await docs.listen();
	// A server that is up at startup: its thin tool puts the deferred-schema line in the `mcps` head from the first request,
	// so the later `docs` connect appends only its member and does not depend on the bundled servers being reachable.
	const anchorUrl = await mcp(gw, "anchor", [searchTool]).listen();
	const home = anthropicHome({
		gatewayUrl: gw.url,
		contextWindow: 96_000,
		mcp: { docs: proxy.url, anchor: anchorUrl },
		compat,
	});
	let run: Awaited<ReturnType<typeof runOctocodeAgent>>;
	try {
		// One process, four user turns in one session: earlier messages go before the adapter's final prompt.
		run = await runOctocodeAgent({
			gatewayUrl: gw.url,
			args: [...FLAGS, ...TURNS.slice(0, -1)],
			prompt: TURNS.at(-1)!,
			files: { "a.txt": "AAA\n" },
			env: {
				OCTOCODE_HOME: home.home,
				TESTKIT_ROLLOVER_FLAG: flag,
				TESTKIT_MIDNIGHT: String(tomorrow.getTime()),
				NODE_OPTIONS: `--import=${fileURLToPath(new URL("./clock.mjs", import.meta.url))}`,
			},
			timeoutMs: 120_000,
		});
	} finally {
		home.close();
		await proxy.close();
	}
	expect(
		run.exitCode,
		run.stderr.slice(-2000) + JSON.stringify(run.events.filter((event) => event.type === "agent_settled")),
	).toBe(0);
	expect(gw.errors).toEqual([]);

	const all = gw.trace.requests;
	const main = all.filter((r) => r.tools.length > 0);
	const compactor = all.filter((r) => r.tools.length === 0);
	const rows = traceRows(main);
	const file = writeTrace(process.env.TESTKIT_REPORT_DIR ?? ".octocode/tmp", transport, {
		transport,
		compat: compat ?? null,
		scenario: [
			"T1: large user message, one bash tool round",
			"T2: MCP server docs (down at startup) restarted by the model mid-session, then one docs search",
			"T3: large user message that overflows the window: automatic compaction before it",
			"T4: plain answer",
		],
		wire: "anthropic-messages (scripted gateway; markers are the agent's own)",
		contextWindow: 96_000,
		ceilings: CEILING[transport],
		main: rows,
		compactor: traceRows(compactor),
	});
	console.info(`[guard:cache-trace] ${file}`);

	// The scenario ran as scripted.
	expect(gw.trace).toHaveCalledTool("bash", { before: "answer" });
	expect(gw.trace).toHaveCalledMcp("docs", "search", { args: { query: "cache" } });
	expect(gw.trace).toHaveCompacted();
	expect(compactorRequests).toBe(1);
	const connect = main.findIndex((r) => {
		const p = position(r);
		return p.turn === "T2" && p.replies === 1;
	});
	const compacted = main.findIndex((r) => r.index > compactor[0].index);
	expect(connect, "a request follows the MCP restart").toBeGreaterThan(0);
	expect(compacted).toBeGreaterThan(connect);
	const rollover = main.findIndex((r) => {
		const p = position(r);
		return p.turn === "T2" && p.replies === 0;
	});
	expect(rollover, "a request follows the date rollover").toBeGreaterThan(0);
	// The clock crossed midnight: T2's prompt carries only the environment section, as a message after the history.
	const day = [tomorrow.getFullYear(), tomorrow.getMonth() + 1, tomorrow.getDate()]
		.map((n, i) => String(n).padStart(i ? 2 : 4, "0"))
		.join("-");
	// Models with mid-conversation system messages get it as a `system` turn, the others as a marked user turn.
	const sent = main[rollover].messages
		.slice(main[rollover - 1].messages.length)
		.map((m) => textOf(m.content))
		.filter((t) => /Updated system prompt section|System update from the harness/.test(t));
	expect(sent).toEqual([expect.stringContaining(`Date: ${day}`)]);
	expect(sent[0]).toMatch(/section "environment(:date)?"/);
	expect(sent[0]).not.toMatch(/<(tools|rules|mcps)>/);
	// The connect sends the server's `mcps` member as a message either way: the family tag stays in the cached head,
	// so the update names the member section and carries only that server's block.
	const added = main[connect].messages.slice(main[connect - 1].messages.length).map((m) => textOf(m.content));
	expect(added.some((t) => t.includes('section "mcps:docs"') && t.includes('<mcp name="docs"'))).toBe(true);
	expect(added.some((t) => t.includes("<mcps>"))).toBe(false);
	return { main, rows, connect, compacted, rollover };
}

describe("cache trace: steps that wait on other work", () => {
	it(
		"foreign backlog write: a second session's edit arrives as one appended event line and changes no layer",
		{ timeout: 120_000 },
		async (ctx) => {
			requireBundle(ctx);
			const root = mkdtempSync(join(tmpdir(), "testkit-foreign-"));
			const workdir = join(root, "workspace");
			let homeDir = "";
			const isForeign = (r: CapturedRequest) =>
				r.messages.some((m) => m.role === "user" && /^F1 /m.test(textOf(m.content)));
			let foreign: Awaited<ReturnType<typeof runOctocodeAgent>> | undefined;
			const gw = await gateway({
				responder: async ({ request }) => {
					const { turn, replies } = position(request);
					if (isForeign(request))
						return replies === 0
							? { toolCalls: [{ name: "backlogPlan", args: { op: "edit", items: [{ id: "B1", priority: "p1" }] } }] }
							: { text: "F1 done" };
					if (turn !== "T1") return { text: `${turn} done` };
					if (replies === 0) {
						const item = { title: "Held", goal: "Result can be checked", why: "Users need it", state: "todo" };
						return { toolCalls: [{ name: "backlogPlan", args: { op: "add", items: [item] } }] };
					}
					if (replies === 1) return { toolCalls: [{ name: "backlog", args: { op: "claim", id: "B1" } }] };
					// The second session shares the home and workspace, so its write is foreign to this one.
					foreign = await runOctocodeAgent({
						gatewayUrl: gw.url,
						args: FLAGS,
						prompt: "F1 raise priority",
						workdir,
						env: { OCTOCODE_HOME: homeDir },
						timeoutMs: 60_000,
					});
					return { text: "T1 done" };
				},
			});
			const live = anthropicHome({ gatewayUrl: gw.url, contextWindow: 96_000 });
			homeDir = live.home;
			let run: Awaited<ReturnType<typeof runOctocodeAgent>>;
			try {
				run = await runOctocodeAgent({
					gatewayUrl: gw.url,
					args: [...FLAGS, "T1 track the task"],
					prompt: "T2 continue",
					workdir,
					env: { OCTOCODE_HOME: live.home },
					timeoutMs: 100_000,
				});
			} finally {
				live.close();
			}
			expect(
				run.exitCode,
				run.stderr.slice(-2000) + JSON.stringify(run.events.filter((event) => event.type === "agent_settled")),
			).toBe(0);
			expect(foreign?.exitCode, foreign?.stderr.slice(-2000)).toBe(0);
			const main = gw.trace.requests.filter((r) => !isForeign(r));
			const t2 = main.findIndex((r) => position(r).turn === "T2");
			expect(t2, "a T2 request exists").toBeGreaterThan(0);
			// Cache markers move between requests, so layers compare through the change classifier, not raw bytes.
			const { change } = traceRows(main)[t2];
			expect(change.system.kind).toBe("same");
			expect(change.tools.kind).toBe("same");
			expect(change.messages.kind).toBe("append");
			const added = main[t2].messages.slice(main[t2 - 1].messages.length).map((m) => textOf(m.content));
			const events = added.filter((t) => t.includes("Backlog changed elsewhere"));
			expect(events, "one event message").toHaveLength(1);
			expect(events[0]).toContain("B1");
			// One event line; the task line that follows it is not an event.
			expect(events[0].split("\n").filter((l) => l.startsWith("Backlog changed elsewhere"))).toHaveLength(1);
		},
	);

	it(
		"idle gap: a warm request bridges a tool that outlasts the cache lifetime and changes no layer",
		{ timeout: 90_000 },
		async (ctx) => {
			requireBundle(ctx);
			const gw = await gateway({
				responder: ({ request }) => {
					const replies = request.messages.filter((m) => m.role === "assistant").length;
					return replies === 0
						? {
								// The gateway reports no cache writes, so the first reply stands in for a request that wrote the
								// prompt: the warmer prices a refresh from the reported cached prefix of the last reply.
								toolCalls: [{ name: "bash", args: { command: "sleep 14", reason: "wait" } }],
								usage: { cachedTokens: 40_000 },
							}
						: { text: "done" };
				},
			});
			// A 20 s lifetime puts the refresh 10 s into the 14 s tool call; prices make a refresh worth sending.
			const home = anthropicHome({
				gatewayUrl: gw.url,
				contextWindow: 96_000,
				model: {
					promptCache: { short: 20, long: 20 },
					cost: { input: 3000, output: 15000, cacheRead: 300, cacheWrite: 3750 },
				},
				settings: { cacheWarming: "streaming" },
			});
			let run: Awaited<ReturnType<typeof runOctocodeAgent>>;
			try {
				run = await runOctocodeAgent({
					gatewayUrl: gw.url,
					args: FLAGS,
					prompt: `T1 wait\n${FILLER}`,
					env: { OCTOCODE_HOME: home.home },
					timeoutMs: 80_000,
				});
			} finally {
				home.close();
			}
			expect(
				run.exitCode,
				run.stderr.slice(-2000) + JSON.stringify(run.events.filter((event) => event.type === "agent_settled")),
			).toBe(0);
			const all = gw.trace.requests;
			type Wire = { max_tokens?: number; system?: unknown; tools?: unknown; messages?: unknown };
			const wire = (r: CapturedRequest) => r.raw as Wire;
			const warm = all.filter((r) => wire(r).max_tokens === 1);
			expect(warm).toHaveLength(1);
			// The warm request replays the first one: same head, tools and messages, only the output cap differs.
			expect(wire(warm[0]).system).toEqual(wire(all[0]).system);
			expect(wire(warm[0]).tools).toEqual(wire(all[0]).tools);
			expect(wire(warm[0]).messages).toEqual(wire(all[0]).messages);
		},
	);
});
