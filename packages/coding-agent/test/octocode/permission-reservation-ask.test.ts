import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ToolCallEvent } from "../../src/core/features/index.ts";
import { Permission } from "../../src/octocode/permission/ask.ts";
import { permissionGate } from "../../src/octocode/permission/gate.ts";
import { opaqueRunnerAsk } from "../../src/octocode/team/tools/held-text.ts";
import { PERMISSION_ENV } from "@octocodeai/octocode-common/env";
import { fakeCtx, fakeHost } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

const call = (command: string) =>
	({ type: "tool_call", toolCallId: "t1", toolName: "bash", input: { command } }) as ToolCallEvent;

/** What the reservation gate hands on for a script run while `holders` hold reservations. */
const held = (...holders: string[]) => opaqueRunnerAsk({ holders, text: `${holders[0]} holds packages/a/src/x.ts` });

function setup(mode: "workspace" | "full", answer: (choices: string[]) => string | undefined) {
	const cwd = tmp();
	fs.mkdirSync(path.join(cwd, ".git"));
	const fake = fakeHost();
	const permission = new Permission({ api: fake.api, env: { [PERMISSION_ENV]: mode }, isSubagent: false });
	const ctx = fakeCtx({ cwd, hasUI: true });
	permission.start(ctx);
	const asked: string[][] = [];
	ctx.ui.select = async (_title: string, choices: string[]) => {
		asked.push(choices);
		return answer(choices);
	};
	const gate = permissionGate({ permission, provenance: { check: () => undefined }, powershell: async () => false });
	return { ctx, gate, asked };
}

const forSession = (choices: string[]) => choices.find((choice) => choice.includes("for this session"));

describe("a script run while another agent holds a reservation", () => {
	it("asks once per holder: a yes for the session answers that holder's later runs", async () => {
		const { ctx, gate, asked } = setup("workspace", forSession);
		expect(await gate(call("yarn test"), ctx, held("peer-1"))).toBeUndefined();
		expect(asked).toHaveLength(1);
		expect(await gate(call("npx vitest run"), ctx, held("peer-1"))).toBeUndefined();
		expect(asked).toHaveLength(1);
		// Another holder is asked about on its own.
		expect(await gate(call("yarn test"), ctx, held("peer-2"))).toBeUndefined();
		expect(asked).toHaveLength(2);
	});

	it("asks again when a holder the yes did not cover joins one it did", async () => {
		const { ctx, gate, asked } = setup("workspace", forSession);
		expect(await gate(call("yarn test"), ctx, held("peer-1"))).toBeUndefined();
		expect(await gate(call("yarn test"), ctx, held("peer-1", "peer-3"))).toBeUndefined();
		expect(asked).toHaveLength(2);
		// The same holders, in any order, are covered.
		expect(await gate(call("yarn test"), ctx, held("peer-3", "peer-1"))).toBeUndefined();
		expect(asked).toHaveLength(2);
	});

	it("runs in full without asking, while a hook's ask still asks there", async () => {
		const { ctx, gate, asked } = setup("full", () => "Deny");
		expect(await gate(call("yarn test"), ctx, held("peer-1"))).toBeUndefined();
		expect(asked).toHaveLength(0);
		expect(await gate(call("yarn test"), ctx, { ask: "Hook says check this" })).toMatchObject({ block: true });
		expect(asked).toHaveLength(1);
	});
});
