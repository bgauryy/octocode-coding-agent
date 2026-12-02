import { Value } from "typebox/value";
import { describe, expect, it } from "vitest";
import { ApplicationCursorSchema } from "../src/application.ts";
import { ApplicationModelOptionSchema, ApplicationUsageSchema } from "../src/application-model.ts";
import { ApplicationPhaseSchema } from "../src/application-phase.ts";

/** Each application number the Rust client decodes as an unsigned integer is a whole number in its type's range. */

const usage = { metered: 0, planEstimate: 0, unpriced: 0 };
const option = { provider: "p", id: "m", name: "M", billing: "metered" };
const SAFE = Number.MAX_SAFE_INTEGER;

describe("application numbers match the client's integer types", () => {
	it.each(["unpriced", "contextWindow", "compactAt"])(
		"usage.%s is a whole number from 0 to the safe maximum",
		(field) => {
			for (const value of [0, 1, SAFE])
				expect(Value.Check(ApplicationUsageSchema, { ...usage, [field]: value })).toBe(true);
			for (const value of [-1, 1.5, SAFE + 2]) {
				expect(Value.Check(ApplicationUsageSchema, { ...usage, [field]: value })).toBe(false);
			}
		},
	);

	it("a model option's window is bounded the same way", () => {
		expect(Value.Check(ApplicationModelOptionSchema, { ...option, contextWindow: SAFE })).toBe(true);
		expect(Value.Check(ApplicationModelOptionSchema, { ...option, contextWindow: SAFE + 2 })).toBe(false);
		expect(Value.Check(ApplicationModelOptionSchema, { ...option, contextWindow: -1 })).toBe(false);
	});

	it("the cursor sequence is bounded", () => {
		const cursor = { sessionId: "s", epoch: "e" };
		expect(Value.Check(ApplicationCursorSchema, { ...cursor, sequence: SAFE })).toBe(true);
		expect(Value.Check(ApplicationCursorSchema, { ...cursor, sequence: SAFE + 2 })).toBe(false);
		expect(Value.Check(ApplicationCursorSchema, { ...cursor, sequence: -1 })).toBe(false);
	});

	it("the live counters are whole and bounded", () => {
		const waiting = { state: "waiting", agents: 1, queued: 0, bash: 0, external: 0 };
		expect(Value.Check(ApplicationPhaseSchema, waiting)).toBe(true);
		for (const field of ["agents", "queued", "bash", "external"]) {
			for (const value of [-1, 0.5, 4294967296]) {
				expect(Value.Check(ApplicationPhaseSchema, { ...waiting, [field]: value })).toBe(false);
			}
		}
		const timers = { state: "scheduled", id: "t", timers: 1 };
		expect(Value.Check(ApplicationPhaseSchema, timers)).toBe(true);
		for (const value of [0, -1, 1.5, 4294967296]) {
			expect(Value.Check(ApplicationPhaseSchema, { ...timers, timers: value })).toBe(false);
		}
	});
});
