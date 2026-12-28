import { PERMISSION_ENV, READ_ONLY_ENV, SUBAGENT_ENV } from "@octocodeai/octocode-common/env";
import { describe, expect, it } from "vitest";
import type { ToolCallEvent } from "../../src/core/features/index.ts";
import { Permission } from "../../src/octocode/permission/ask.ts";
import { permissionGate } from "../../src/octocode/permission/gate.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

const bash = (command: string, extra: Partial<ToolCallEvent> = {}): ToolCallEvent => ({
	type: "tool_call",
	toolCallId: "call-1",
	toolName: "bash",
	input: { command },
	...extra,
});

const READ_ONLY_ROLE = { [SUBAGENT_ENV]: "1", [READ_ONLY_ENV]: "1" };

/** The gate in `mode`, the refusals it reported, and the reports an early call holds back. */
function gated(options: { mode?: string; answers?: string[]; env?: NodeJS.ProcessEnv } = {}) {
	const { mode = "workspace", answers } = options;
	const permission = new Permission({ api: fakeHost().api, env: { [PERMISSION_ENV]: mode }, isSubagent: false });
	const ctx = fakeCtx({ cwd: tmp(), hasUI: answers !== undefined, ui: { selects: answers ?? [] } });
	permission.start(ctx);
	const denied: unknown[] = [];
	const parked: Array<() => void> = [];
	const gate = permissionGate({
		permission,
		provenance: { check: () => undefined },
		powershell: async () => false,
		denied: (denial) => void denied.push(denial),
		early: { park: (_id, record) => void parked.push(record) },
		env: options.env ?? {},
	});
	return { gate, ctx, denied, parked };
}

describe("the permission gate reports a refusal once", () => {
	it("when the user denies the call, with the text the model reads", async () => {
		const { gate, ctx, denied } = gated({ answers: ["Deny"] });
		const verdict = await gate(bash("git reset --hard"), ctx);
		expect(verdict).toMatchObject({ block: true });
		expect(denied).toEqual([
			{ toolName: "bash", toolCallId: "call-1", input: { command: "git reset --hard" }, reason: verdict?.reason },
		]);
	});

	it("when no one can be asked", async () => {
		const { gate, ctx, denied } = gated();
		expect(await gate(bash("git reset --hard"), ctx)).toMatchObject({ block: true });
		expect(denied).toHaveLength(1);
	});

	it("when a read-only role refuses it before any question", async () => {
		const { gate, ctx, denied } = gated({ mode: "full", env: READ_ONLY_ROLE });
		expect(await gate(bash("touch x"), ctx)).toMatchObject({ block: true });
		expect(denied).toHaveLength(1);
	});

	it("and says nothing of a call that runs", async () => {
		const { gate, ctx, denied } = gated({ answers: ["Allow once"] });
		expect(await gate(bash("ls"), ctx)).toBeUndefined();
		expect(await gate(bash("git reset --hard"), ctx)).toBeUndefined();
		expect(denied).toEqual([]);
	});

	it("for an early call only when it is committed", async () => {
		const { gate, ctx, denied, parked } = gated({ mode: "full", env: READ_ONLY_ROLE });
		expect(await gate(bash("touch x", { early: true }), ctx)).toMatchObject({ block: true });
		expect(denied).toEqual([]);
		for (const record of parked) record();
		expect(denied).toHaveLength(1);
	});
});
