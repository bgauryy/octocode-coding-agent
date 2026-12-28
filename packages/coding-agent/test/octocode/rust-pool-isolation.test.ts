import { AGENT_ROLE_ENV } from "@octocodeai/octocode-common/env";
import { fauxAssistantMessage, fauxToolCall } from "@octocodeai/octocode-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import type { FeatureRegister } from "../../src/core/features/types.ts";
import { currentChildRun } from "../../src/core/rust-core/child-run.ts";
import { hostRuns, type PooledChild, pooledChild, sessionLines } from "./run-host/pool-harness.ts";

const open: PooledChild[] = [];
afterEach(async () => {
	for (const each of open.splice(0)) {
		await each.pool.close();
		each.prepared.cleanup();
	}
});

/** What a child's code sees of its own run, and what the parent's code sees while the child runs. */
interface Seen {
	agent: string | undefined; // the role the environment names
	bound: boolean;
}

describe.runIf(hostRuns)("two pooled children and their parent in one process", () => {
	it("each child's code has its own environment and its own binding to the runtime; the parent's code has neither", async () => {
		const inside: Seen[] = [];
		const parentSaw: Seen[] = [];
		const feature: FeatureRegister = (api) => {
			api.tools.register({
				name: "whoami",
				label: "Who am I",
				description: "Reports the role of the environment the call runs in",
				parameters: Type.Object({}),
				execute: async () => {
					// Across an asynchronous hop: the scope follows the continuation, not the call.
					await new Promise((resolve) => setTimeout(resolve, 20));
					inside.push({ agent: process.env[AGENT_ROLE_ENV], bound: currentChildRun() !== undefined });
					return { content: [{ type: "text", text: process.env[AGENT_ROLE_ENV] ?? "none" }], details: {} };
				},
			});
		};
		const children = await Promise.all([
			pooledChild("implementer", { id: "child-alpha", features: [feature], identity: { role: "role-alpha" } }),
			pooledChild("implementer", { id: "child-beta", features: [feature], identity: { role: "role-beta" } }),
		]);
		open.push(...children);
		for (const child of children) {
			child.run.args = child.run.args.map((arg, at, all) => (all[at - 1] === "--tools" ? `${arg},+whoami` : arg));
			// A progress callback is the parent's code, called from the child's events.
			child.run.onProgress = () =>
				parentSaw.push({ agent: process.env[AGENT_ROLE_ENV], bound: currentChildRun() !== undefined });
			child.faux.setResponses([
				fauxAssistantMessage([fauxToolCall("whoami", {})], { stopReason: "toolUse" }),
				fauxAssistantMessage("Done: finished"),
			]);
		}
		// One scripted model per child, but one file: the children take their replies in turn.
		const outcomes = await Promise.all(children.map((child) => child.execute()));
		expect(outcomes.map((outcome) => outcome.error)).toEqual([undefined, undefined]);

		expect(new Set(inside.map((seen) => seen.agent))).toEqual(new Set(["role-alpha", "role-beta"]));
		expect(inside.every((seen) => seen.bound)).toBe(true);
		// Each child's tool result names its own agent.
		for (const [index, child] of children.entries()) {
			const results = sessionLines(child.sessionFile()!).flatMap((line) =>
				line.type === "message" && line.message.role === "toolResult" ? [JSON.stringify(line.message.content)] : [],
			);
			expect(results.join("")).toContain(index === 0 ? "role-alpha" : "role-beta");
		}
		// The parent's code, called with the children's events, runs as the parent: no child's environment or runtime.
		expect(parentSaw.length).toBeGreaterThan(0);
		expect(parentSaw.every((seen) => !seen.bound && seen.agent !== "role-alpha" && seen.agent !== "role-beta")).toBe(
			true,
		);
		expect(process.env[AGENT_ROLE_ENV] ?? "").not.toMatch(/role-/);
		expect(currentChildRun()).toBeUndefined();
	}, 120_000);
});
