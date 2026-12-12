import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { TaskCallbackFacts, TaskCallbackPlan } from "../src/backlogs.ts";
import type { TeamRouteFacts } from "../src/team.ts";

const dir = fileURLToPath(new URL("../../../crates/octocode-core-contracts/fixtures/coordination/", import.meta.url));
const completed = { result: "Checked", by: "lead", at: 1000 };
const facts = [
	{ state: "todo", nextState: "ongoing", callbacks: { before: [{ prompt: "Read the specification" }], after: [] } },
	{
		state: "done",
		nextState: "done",
		callbacks: { before: [{ prompt: "Read", completed }], after: [{ prompt: "Verify" }] },
		ack: { phase: "after", index: 0, ...completed },
	},
	{
		state: "todo",
		nextState: "todo",
		callbacks: { before: [], after: [] },
		configure: { before: [], after: [{ prompt: "Review" }] },
	},
] satisfies TaskCallbackFacts[];
const plans = [
	{ callbacks: facts[0].callbacks, next: { phase: "before", index: 0, prompt: "Read the specification" } },
	{ callbacks: { before: [{ prompt: "Read", completed }], after: [{ prompt: "Verify", completed }] } },
	{ callbacks: { before: [], after: [{ prompt: "Review" }] } },
] satisfies TaskCallbackPlan[];
const routes = [
	{
		from: "lead",
		parentId: "orchestrator",
		answering: "other-lead",
		members: [
			{ id: "orchestrator" },
			{ id: "lead", parentId: "orchestrator" },
			{ id: "worker", parentId: "lead" },
			{ id: "other-lead", parentId: "orchestrator" },
		],
	},
] satisfies TeamRouteFacts[];

export function coordinationFixtures() {
	return Object.entries({ facts, plans, routes }).map(([name, rows]) => ({
		file: `${dir}${name}.ndjson`,
		content: rows.map((row) => JSON.stringify(row)).join("\n") + "\n",
	}));
}
export function writeCoordinationFixtures() {
	mkdirSync(dir, { recursive: true });
	for (const { file, content } of coordinationFixtures()) writeFileSync(file, content);
}
