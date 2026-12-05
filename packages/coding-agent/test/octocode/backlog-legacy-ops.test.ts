import { Value } from "typebox/value";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import octocode from "../../src/octocode/index.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

let saved: NodeJS.ProcessEnv;
beforeEach(() => {
	saved = { ...process.env };
	process.env.OCTOCODE_HOME = tmp();
	for (const key of ["OCTOCODE_SUBAGENT", "OCTOCODE_BROWSER_VISIBLE", "OCTOCODE_READ_ONLY"]) delete process.env[key];
});
afterEach(() => {
	process.env = saved;
});

describe("backlog operations", () => {
	it("refuse the operations that moved to backlogPlan or were removed, in validation", async () => {
		const fake = fakeHost();
		Object.assign(fake.api.session, { getName: () => undefined });
		await octocode(fake.api);
		const ctx = fakeCtx({ cwd: tmp(), hasUI: true });
		Object.assign(ctx.ui, { onTerminalInput: () => () => undefined });
		await fake.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
		const tool = fake.api.tools.getAll().find((candidate: { name: string }) => candidate.name === "backlog") as
			| { validationParameters?: object; parameters: object }
			| undefined;
		const schema = tool?.validationParameters ?? tool?.parameters ?? {};
		expect(Value.Check(schema, { op: "get", id: "B1", reason: "r" })).toBe(true);
		for (const op of ["list", "add", "update"])
			expect(Value.Check(schema, { op, id: "B1", reason: "r" }), op).toBe(false);
	});
});
