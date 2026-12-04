import path from "node:path";
import { fauxAssistantMessage } from "@octocodeai/octocode-ai";
import { afterEach, describe, expect, it } from "vitest";
import { SubagentRouter } from "../../src/octocode/subagents/executor.ts";
import type { SubagentExecutor } from "../../src/octocode/subagents/pool/rust-pool-types.ts";
import type { SubagentOutcome } from "../../src/octocode/subagents/process/outcome.ts";
import type { ChildRun } from "../../src/octocode/subagents/process/run-phase.ts";
import type { AgentProfile } from "../../src/octocode/subagents/profiles.ts";
import { reportOutcome } from "../../src/octocode/subagents/report-outcome.ts";
import { hostRuns, type PooledChild, pooledChild } from "./run-host/pool-harness.ts";

const STANDARD_CLI = { command: process.execPath, prefix: [path.resolve(process.cwd(), "src/cli.ts")] };
const USAGE = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 };
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

const RESEARCHER: AgentProfile = {
	name: "researcher",
	description: "Read-only codebase investigator",
	prompt: "Investigate and report.",
	readOnly: true,
};

function makeRun(overrides: Partial<ChildRun> = {}): ChildRun {
	return {
		task: "inspect",
		args: [],
		cwd: process.cwd(),
		profile: RESEARCHER,
		identity: { id: "guard-1" },
		onProgress: () => undefined,
		...overrides,
	};
}

function stub(kind: SubagentExecutor["kind"]): SubagentExecutor & { calls: number } {
	return {
		kind,
		calls: 0,
		available: () => true,
		async execute(): Promise<SubagentOutcome> {
			this.calls += 1;
			return { text: `handled-by-${kind}`, outcome: "done", usage: { ...USAGE, cost: ZERO_COST } };
		},
	};
}

const HOOKED: ReadonlyArray<[string, Partial<ChildRun>]> = [
	["identity hooks decisions", { identity: { id: "h1", hooks: "decisions" } }],
	["identity hooks all", { identity: { id: "h2", hooks: "all" } }],
	["profile hooks all (childHookMode)", { profile: { ...RESEARCHER, hooks: "all" } }],
	["profile hooks decisions (childHookMode)", { profile: { ...RESEARCHER, hooks: "decisions" } }],
];

describe("hooked runs", () => {
	for (const [label, overrides] of HOOKED) {
		it(`the router sends the run to the pool: its own session runs the hooks (${label})`, async () => {
			const rust = stub("rust-pool");
			const proc = stub("process");
			const router = new SubagentRouter({ mode: "auto", env: {}, rustPool: rust, processExecutor: proc });
			expect(router.select(makeRun(overrides), STANDARD_CLI).kind).toBe("rust-pool");
			await router.execute(makeRun(overrides));
			expect([rust.calls, proc.calls]).toEqual([1, 0]);
		});
	}
});

describe("pooled settles report the outcome a process child reports", () => {
	const TEXTS = [
		"Done with the audit, but blocked by missing access.",
		"Report: partial\nChecked two of three modules.",
		"Findings below.\n\noutcome: blocked",
		"No outcome word here.",
	];

	it("expects the shared parser to read these texts distinctly", () => {
		expect(reportOutcome(TEXTS[0])).toBeUndefined();
		expect(reportOutcome(TEXTS[1])).toEqual({ status: "partial", source: "first" });
		expect(reportOutcome(TEXTS[2])).toEqual({ status: "blocked", source: "last" });
		expect(reportOutcome(TEXTS[3])).toBeUndefined();
	});

	const open: PooledChild[] = [];
	afterEach(async () => {
		for (const each of open.splice(0)) {
			await each.pool.close();
			each.prepared.cleanup();
		}
	});

	it.runIf(hostRuns)(
		"a run in the runtime reports the same outcome and source for each text",
		async () => {
			for (const text of TEXTS) {
				const child = await pooledChild("implementer");
				open.push(child);
				// A report that names no outcome is asked for the word once, as a process child's is; an answer that names none
				// either is recorded as partial.
				const expected = reportOutcome(text) ?? { status: "partial", source: "asked" };
				child.faux.setResponses([() => fauxAssistantMessage(text), () => fauxAssistantMessage(text)]);
				const outcome = await child.execute();
				expect(outcome.outcome).toBe(expected.status);
				expect(outcome.outcomeSource).toBe(expected.source);
			}
		},
		120_000,
	);
});
