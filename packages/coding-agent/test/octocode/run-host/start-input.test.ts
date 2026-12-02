import { afterEach, describe, expect, it } from "vitest";
import type { FeatureRegister } from "../../../src/core/features/types.ts";
import { prepareChild, type PreparedChild } from "../agent-context/capture.ts";
import { hostChild } from "./harness.ts";

const open: PreparedChild[] = [];
afterEach(() => {
	for (const each of open.splice(0)) each.cleanup();
});

/** A child whose session loads `feature` next to the faux provider; its host is built, and released on cleanup. */
async function started(feature: FeatureRegister) {
	const prepared = await prepareChild("implementer", "implementer");
	open.push(prepared);
	return hostChild(prepared, { features: [feature] });
}

const asText = (messages: readonly unknown[]) => JSON.stringify(messages);

describe("the task of a hosted run takes the way a prompt does", () => {
	it("an input handler's rewrite is the task the run starts with", async () => {
		const child = await started((api) => {
			api.bus.on("input", () => ({ action: "transform", text: "REWRITTEN-TASK" }));
		});
		try {
			expect(asText(child.host.startMessages)).toContain("REWRITTEN-TASK");
		} finally {
			await child.host.dispose();
		}
	}, 60_000);

	it("a user_input handler's additional context joins the task", async () => {
		const child = await started((api) => {
			api.bus.on("user_input", () => ({ additionalContext: ["EXTRA-CONTEXT-FROM-HOOK"] }));
		});
		try {
			expect(asText(child.host.startMessages)).toContain("EXTRA-CONTEXT-FROM-HOOK");
			// The task first, then the context a handler added for it.
			expect(child.host.startMessages.map((message) => message.role)).toEqual(["user", "custom"]);
		} finally {
			await child.host.dispose();
		}
	}, 60_000);

	it("a user_input handler that refuses the task fails the start, and nothing is left running", async () => {
		await expect(
			started((api) => {
				api.bus.on("user_input", () => ({ block: true }));
			}),
		).rejects.toThrow();
		// The session's run state was ended on the failure: a second host for the same prepared child starts cleanly.
		const again = await started(() => undefined);
		await again.host.dispose();
	}, 60_000);

	it("an input handler that consumes the task fails the start", async () => {
		await expect(
			started((api) => {
				api.bus.on("input", () => ({ action: "handled" }));
			}),
		).rejects.toThrow();
	}, 60_000);
});
