import type { AgentTool } from "@octocodeai/octocode-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@octocodeai/octocode-ai";
import { Type } from "typebox";
import { expect, it } from "vitest";
import type { FeatureSetup } from "../../src/core/features/index.ts";
import { registerLoopGuard } from "../../src/octocode/loop-guard.ts";
import { LOOP_HALT_AT } from "./loop-counts.ts";
import { Permission } from "../../src/octocode/permission/ask.ts";
import { PERMISSION_ENV } from "@octocodeai/octocode-common/env";
import { registerToolGates, type ToolGatesOptions } from "../../src/octocode/tool-gates.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";
import { createHarness, getMessageText } from "../suite/harness.ts";
import { testFeatures } from "../helpers/features.ts";

/** The loop guard with its `loop` step run on `tool_call`, as the pipeline runs it first (`tool-gates.ts`). */
function loopGuard(api: FeatureSetup): void {
	const loop = registerLoopGuard(api);
	api.bus.on("tool_call", (event, ctx) => loop(event, ctx));
}

it.each(["invalid", "unknown", "valid"])("settles a real session after repeated %s calls", async (kind) => {
	const tool: AgentTool = {
		name: "sample",
		label: "Sample",
		description: "Sample",
		parameters: Type.Object({ text: Type.String() }),
		execute: async () => ({ content: [{ type: "text", text: "same" }], details: {} }),
	};
	const harness = await createHarness({
		tools: [tool],
		features: testFeatures([loopGuard]),
		settings: { retry: { enabled: false } },
	});
	await harness.session.bindFeatures({});
	harness.setResponses(
		Array.from({ length: LOOP_HALT_AT + 3 }, () =>
			fauxAssistantMessage(
				[fauxToolCall(kind === "unknown" ? "missing" : "sample", kind === "valid" ? { text: "same" } : {})],
				{ stopReason: "toolUse" },
			),
		),
	);
	try {
		await harness.session.prompt("Run the sample");
		expect(harness.session.isIdle).toBe(true);
		const results = harness.session.messages.filter((message) => message.role === "toolResult");
		expect(results).toHaveLength(LOOP_HALT_AT + 1);
		expect((results.at(-1) as { isError?: boolean }).isError).toBe(true);
		expect(getMessageText(results.at(-1)!)).not.toBe("");
		// What print mode's exit code and RPC's outcome read.
		expect(harness.session.lastRunOutcome?.status).not.toBe("completed");
		expect(harness.session.lastRunOutcome?.errorMessage).toBe("Stopped by the loop guard.");
	} finally {
		harness.cleanup();
	}
});

it("ends a repetitive text stream and accepts a fresh prompt", async () => {
	const harness = await createHarness({ features: testFeatures([loopGuard]), settings: { retry: { enabled: false } } });
	await harness.session.bindFeatures({});
	const repeated = "Should use the Octocode tools. ".repeat(160);
	harness.setResponses([fauxAssistantMessage(repeated), fauxAssistantMessage("Finished checking the catalog.")]);
	try {
		await harness.session.prompt("Check the catalog");
		expect(harness.session.lastRunOutcome?.errorMessage).toBe("Loop guard stopped repeated assistant text.");
		await harness.session.prompt("Continue");
		expect(getMessageText(harness.session.messages.at(-1))).toBe("Finished checking the catalog.");
		expect(harness.session.lastRunOutcome?.status).toBe("completed");
	} finally {
		harness.cleanup();
	}
});

it("runs the loop guard as the audited first step of the tool_call pipeline", async () => {
	const fake = fakeHost();
	const ctx = fakeCtx({ cwd: "/repo" });
	const permission = new Permission({ api: fake.api, env: { [PERMISSION_ENV]: "full" }, isSubagent: false });
	permission.start(ctx);
	let hookRuns = 0;
	registerToolGates(fake.api, {
		loop: registerLoopGuard(fake.api),
		permission,
		provenance: { check: () => undefined },
		collab: { reservationGate: async () => undefined },
		hooks: {
			preToolUse: async () => {
				hookRuns++;
				return undefined;
			},
			hasPreToolUse: () => false,
		},
		sourcePolicy: { refresh: async () => undefined },
		activity: { checking: () => undefined },
		localReads: new Map(),
	} as unknown as ToolGatesOptions);
	const input = { query: "same" };
	const call = async (id: string) => {
		await fake.fire("tool_execution_start", { toolCallId: id, toolName: "sample", args: input }, ctx);
		const verdict = (await fake.fire("tool_call", { toolCallId: id, toolName: "sample", input }, ctx)) as
			| { block?: boolean; terminate?: boolean; reason?: string }
			| undefined;
		const content = [{ type: "text", text: verdict?.reason ?? "same" }];
		if (!verdict?.block) await fake.fire("tool_result", { toolCallId: id, content, isError: false }, ctx);
		const message = { role: "toolResult", toolCallId: id, toolName: "sample", content, isError: Boolean(verdict) };
		await fake.fire("message_end", { message }, ctx);
		return verdict;
	};
	for (let i = 1; i <= LOOP_HALT_AT; i++) expect(await call(`c${i}`)).toBeUndefined();
	const refused = await call("halt");
	expect(refused).toMatchObject({
		block: true,
		terminate: true,
		reason: expect.any(String),
	});
	// No later step ran for the refused call, and the refusal is in the permission audit (`/permissions log`).
	expect(hookRuns).toBe(LOOP_HALT_AT);
	expect(fake.entries.map((entry) => entry.data)).toContainEqual(
		expect.objectContaining({ allowed: false, via: "invariant", note: expect.any(String) }),
	);
});
