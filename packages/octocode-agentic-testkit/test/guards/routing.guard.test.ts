import "../bundle.ts";
import { randomBytes } from "node:crypto";
import { expect, it } from "vitest";
import { parseSkillListing, runOctocodeAgent, skillToolDescription } from "../../src/adapters/octocode-agent/index.ts";
import type { Responder } from "../../src/gateway.ts";
import { gateway } from "../helpers.ts";
import { requireBundle } from "./support.ts";

// This mock chooses from the actual request. It has no access to the fixture, route oracle or expected answer.
const route: Responder = ({ request, turn }) => {
	const user = JSON.stringify(request.messages.filter((m) => m.role === "user"));
	const replies = JSON.stringify(request.messages.filter((m) => m.role === "tool"));
	const proof = replies.match(/PROOF-[0-9a-f]+/g);
	if (proof) return { text: [...new Set(proof)].join(" ") };
	if (turn >= 2) return { text: "missing evidence" };
	const call = (name: string, args: Record<string, unknown>) => ({ toolCalls: [{ name, args }] });
	if (request.agent === "main" && user.includes("independent reviewer") && request.tools.includes("agent")) {
		return call("agent", {
			profile: "lean",
			model: "testkit/scripted",
			reason: "review",
			goal: "Check left file",
			task: "Read left.txt and report its proof.",
		});
	}
	if (!user.includes("left.txt")) return { text: "Which file?" };
	if (user.includes("trace the local implementation") && turn === 0) {
		const skill = parseSkillListing(skillToolDescription(request.raw)).find(
			(s) => s.name === "octocode-local-research",
		);
		if (skill) return call("skill", { name: skill.name, reason: "trace implementation" });
	}
	return call("bash", { command: user.includes("right.txt") ? "cat left.txt right.txt" : "cat left.txt" });
};
it.for([
	{ prompt: "Read the proof from the file.", expected: [], count: 0 },
	{ prompt: "Read the proofs from left.txt and right.txt.", expected: ["bash"], count: 2 },
	{ prompt: "Read left.txt for the local implementation label.", expected: ["bash"], count: 1 },
	{ prompt: "Please trace the local implementation in left.txt.", expected: ["skill", "bash"], count: 1 },
	{ prompt: "Have an independent reviewer check left.txt.", expected: ["agent", "bash"], count: 1 },
])(
	"routes from the visible request and returns grounded evidence for $prompt",
	async ({ prompt, expected, count }, ctx) => {
		requireBundle(ctx);
		const id = () => "PROOF-" + randomBytes(10).toString("hex");
		const left = id(),
			right = id();
		const gw = await gateway({ responder: route });
		const run = await runOctocodeAgent({
			gatewayUrl: gw.url,
			prompt,
			files: { "left.txt": left + "\n", "right.txt": right + "\n" },
			timeoutMs: 80_000,
		});
		expect(run.exitCode).toBe(0);
		expect(gw.errors).toEqual([]);
		expect(gw.trace.of("model_tool_call").map((e) => e.name)).toEqual(expected);
		expect(gw.trace.of("answer").at(-1)?.data).toBe(count ? [left, right].slice(0, count).join(" ") : "Which file?");
		expect(gw.trace.requests).toHaveLength(expected.length + 1 + Number(expected.includes("agent")));
		if (expected.includes("skill")) expect(gw.trace).toHaveLoadedSkill("octocode-local-research");
		if (expected.includes("agent")) {
			expect(gw.trace).toHaveHandedOff("main", "lean");
			expect(gw.trace).toHaveNoOrphanAgents();
		}
		expect(JSON.stringify(gw.trace.requests[0].messages)).toContain("Batch small reads in one tool call");
	},
);
