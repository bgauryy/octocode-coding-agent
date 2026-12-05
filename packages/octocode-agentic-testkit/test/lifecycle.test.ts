import { expect, it } from "vitest";
import { inspectLifecycle } from "../src/lifecycle.ts";

const contract = { start: "start", end: "end", activeEvents: ["message", "tool"] };
const events = (...types: string[]) => types.map((type) => ({ type }));

it("accepts consecutive complete runs and metadata outside them", () => {
	expect(
		inspectLifecycle(events("metadata", "start", "tool", "end", "start", "message", "end", "metadata"), contract),
	).toEqual({ starts: 2, completed: 2, violations: [] });
});

it.each([
	[[], ["no-runs"]],
	[["start"], ["unfinished-run"]],
	[["end"], ["unexpected-end", "no-runs"]],
	[["start", "end", "end"], ["unexpected-end"]],
	[["start", "start", "end"], ["nested-start"]],
	[
		["message", "start", "end", "tool"],
		["event-outside-run", "event-outside-run"],
	],
])("rejects invalid event order %j", (types, codes) => {
	expect(inspectLifecycle(events(...types), contract).violations.map((violation) => violation.code)).toEqual(codes);
});

it("reports the event position and the unfinished stream boundary", () => {
	expect(inspectLifecycle(events("tool", "start", "message"), contract).violations).toEqual([
		{ index: 0, code: "event-outside-run" },
		{ index: 3, code: "unfinished-run" },
	]);
});

it("rejects ambiguous lifecycle contracts", () => {
	for (const invalid of [
		{ ...contract, start: "" },
		{ ...contract, end: "start" },
		{ ...contract, activeEvents: ["end"] },
	])
		expect(() => inspectLifecycle([], invalid)).toThrow(/Lifecycle/);
});
