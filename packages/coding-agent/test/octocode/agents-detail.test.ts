import { afterEach, describe, expect, it, vi } from "vitest";
import type { Member, Traffic } from "@octocodeai/octocode-contracts/team";
import { agentsCommand } from "../../src/octocode/subagents/command.ts";
import { agentDetail, agentDetailPageText } from "../../src/octocode/subagents/detail/content.ts";
import { findMember } from "../../src/octocode/subagents/detail/lookup.ts";
import { pickAgent } from "../../src/octocode/subagents/detail/page.ts";
import type { Team } from "../../src/octocode/team/session.ts";

const NOW = 10_000_000;
const member = (id: string, extra: Partial<Member> = {}): Member => ({
	id,
	role: "researcher",
	pid: 1,
	status: "working",
	joinedAt: NOW - 125_000,
	updatedAt: NOW - 3_000,
	toolCalls: 12,
	input: 100_000,
	cacheRead: 75_000,
	output: 4_000,
	cost: 0.42,
	unpriced: false,
	...extra,
});
const message = (
	id: number,
	from: string,
	to: string[],
	text: string,
	state: Traffic["state"] = "delivered",
): Traffic => ({
	id,
	from,
	to,
	text,
	at: NOW - 60_000,
	state,
});

describe("agent lookup", () => {
	const members = [member("plucky-eel"), member("plump-owl"), member("sly-shell")];
	it("finds an exact id and a unique prefix", () => {
		expect(findMember(members, "plump-owl")).toEqual({ member: members[1] });
		expect(findMember(members, "sly")).toEqual({ member: members[2] });
	});
	it("lists candidates for an unknown name and for an ambiguous prefix", () => {
		expect(findMember(members, "nobody")).toEqual({
			error: 'No agent "nobody". Agents: plucky-eel, plump-owl, sly-shell',
		});
		const ambiguous = findMember(members, "pl");
		expect("error" in ambiguous && ambiguous.error).toContain("plucky-eel, plump-owl");
	});
});

describe("agent detail", () => {
	const detail = agentDetail({
		member: member("plucky-eel", {
			parentId: "misty-turtle",
			model: "opus",
			goal: `Build the page\n${"x".repeat(300)}`,
			activity: "bash: yarn test",
			locks: ["src/a.ts", "src/b/"],
			branch: "feat/x",
			cwd: "/repo",
			sessionId: "sess-12345678",
		}),
		now: NOW,
		details: { item: { seq: 553, title: "Agent page", why: "", more: 0 }, transcripts: "/logs" },
		traffic: [
			message(2, "misty-turtle", ["plucky-eel"], "start now"),
			message(1, "other", ["third"], "unrelated"),
			message(0, "plucky-eel", ["parent"], "done?", "awaiting reply"),
		],
		reportPath: "/r/report.md",
		inspection: {
			sessionFile: "/logs/sess-12345678.jsonl",
			recentCalls: [
				{ name: "bash", args: "command=yarn test", at: NOW - 5_000, output: "12 passed" },
				{ name: "edit", args: "path=src/a.ts", at: NOW - 15_000, output: "Target not found", isError: true },
			],
			thinking: [
				{
					text: "Checking why the picker dropped effort tags.\nWe can reuse formatRoleBadge across all three surfaces.",
					at: NOW - 8_000,
				},
			],
			lastOutput: "Partial check complete; running final suite.",
			contextTokens: 80_000,
		},
		contextWindow: 200_000,
	});
	const facts = Object.fromEntries(detail.facts);

	it("carries identity summary, vendor/effort, context %, multi-line thinking, tool outputs, messages, and inspect hint", () => {
		expect(detail.summary).toContain("plucky-eel · researcher · anthropic/opus");
		expect(detail.summary).toContain("B553 · ≈$0.42 · ctx 40% (80k/200k) · 75% cached");
		expect(facts.name).toBe("plucky-eel");
		expect(facts.role).toBe("researcher · parent misty-turtle");
		expect(facts.model).toBe("opus");
		expect(facts["vendor / effort"]).toBe("anthropic/opus");
		expect(facts.status).toBe("working");
		expect(facts.elapsed).toContain("seen 3s ago");
		expect(facts.tokens).toContain("75% cached");
		expect(facts.tokens).toContain("ctx 40% (80k/200k)");
		expect(facts.cost).toBe("≈$0.42");
		expect(facts.goal).toContain("x".repeat(300));
		expect(facts.activity).toBe("bash: yarn test");
		expect(facts.thinking).toContain("∴ (8s ago) Checking why the picker dropped effort tags.");
		expect(facts.thinking).toContain("  We can reuse formatRoleBadge across all three surfaces.");
		expect(facts["recent calls"]).toContain("bash command=yarn test (5s ago) → ✓ 12 passed");
		expect(facts["recent calls"]).toContain("edit path=src/a.ts (15s ago) → ✗ Target not found");
		expect(facts["latest output"]).toBe("Partial check complete; running final suite.");
		expect(facts.item).toBe("B553 Agent page");
		expect(facts.worktree).toBe("feat/x · /repo");
		expect(facts.holds).toBe("src/a.ts, src/b/");
		expect(facts.report).toBe("/r/report.md");
		expect(facts.inspect).toContain('archive get sessionId="sess-12345678"');
		expect(facts.inspect).toContain("/messages");
	});
	it("shows only its own messages, with direction and unanswered ask state", () => {
		expect(facts.messages).toContain("#2 from misty-turtle");
		expect(facts.messages).toContain("#0 to parent (1m ago, ⚠ awaiting reply): done?");
		expect(facts.messages).not.toContain("unrelated");
	});
	it("marks a failed run broken and escapes control characters", () => {
		const failed = agentDetail({
			member: member("a", { status: "settled", outcome: "failed", goal: "bad\u001b[31m" }),
			now: NOW,
			traffic: [],
		});
		expect(failed.state).toBe("broken");
		expect(Object.fromEntries(failed.facts).goal).not.toContain("\u001b");
		expect(Object.fromEntries(failed.facts).holds).toBe("no files reserved");
	});
	it("renders aligned text", () => {
		const text = agentDetailPageText(detail);
		expect(text).toMatch(/^name\s+plucky-eel$/m);
		expect(text).toMatch(/^messages\s+#2 from misty-turtle/m);
	});
});

describe("/agents picker and /agents <name> without a UI", () => {
	afterEach(() => vi.restoreAllMocks());
	const team = (members: Member[], traffic: Traffic[] = [message(5, "misty-turtle", ["plucky-eel"], "hello")]) =>
		({
			id: "misty-turtle",
			members: () => members,
			snapshot: () => ({ members, traffic }),
			audit: {
				details: () => new Map([["plucky-eel", { item: { seq: 629, title: "Subagent UX", why: "", more: 0 } }]]),
				recent: () => [],
				resolve: () => undefined,
			},
		}) as unknown as Team;
	const run = async (members: Member[], args: string) => {
		const written: string[] = [];
		vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
			written.push(String(chunk));
			return true;
		});
		const command = agentsCommand(team(members), new Map());
		await command.handler(args, { hasUI: false, cwd: "/", ui: { notify() {} } } as never);
		return written.join("");
	};

	it("prints the detail as text for a prefix", async () => {
		const out = await run([member("plucky-eel", { goal: "do it" })], "pluck");
		expect(out).toContain("plucky-eel");
		expect(out).toContain("goal");
		expect(out).toContain("#5 from misty-turtle");
	});
	it("names the candidates for an unknown agent", async () => {
		const out = await run([member("plucky-eel")], "zzz");
		expect(out).toContain('No agent "zzz". Agents: plucky-eel');
	});
	it("shows vendor/model:effort, item, live thinking/tool activity, and inter-agent messages in /agents picker", async () => {
		const pages: Array<{
			title: string;
			sections: Array<{ heading?: string; rows: Array<{ id: string; detail?: string; badge?: string }> }>;
		}> = [];
		const members = [
			member("plucky-eel", {
				role: "implementer",
				model: "gemini-custom/gemini-4-carbon:medium",
				goal: "Upgrade subagent telemetry",
				activity: "Thinking: Checking message bus",
			}),
		];
		const traffic = [message(9, "plucky-eel", ["misty-turtle"], "Need lock approval", "awaiting reply")];
		await pickAgent(team(members, traffic), {
			hasUI: true,
			mode: "terminal-client",
			cwd: "/",
			ui: {
				notify() {},
				page: async (view: never) => {
					pages.push(view);
					return undefined;
				},
			},
		} as never);
		expect(pages).toHaveLength(1);
		const agentRow = pages[0]?.sections[0]?.rows[0];
		expect(agentRow?.detail).toContain("implementer · gemini/carbon:med");
		expect(agentRow?.detail).toContain("B629 · Upgrade subagent telemetry");
		expect(agentRow?.detail).toContain("∴ Checking message bus");
		expect(agentRow?.detail).toContain("✉ 1 ask");
		const msgSection = pages[0]?.sections[1];
		expect(msgSection?.heading).toContain("Recent inter-agent messages");
		expect(msgSection?.rows[0]?.badge).toBe("awaiting reply");
	});
});
