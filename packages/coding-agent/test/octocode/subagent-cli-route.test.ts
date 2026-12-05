import { describe, expect, it } from "vitest";
import { planRun } from "../../src/octocode/subagents/claim.ts";
import { meteredBilling } from "./fake-host.ts";

const models = [
	{ provider: "faux", id: "model", reasoning: true },
	{ provider: "codex-cli", id: "default", api: "external-cli" },
	{ provider: "claude-code", id: "sonnet", api: "external-cli" },
	{ provider: "my-acp", id: "x", api: "external-cli" },
];
const ctx = {
	modelRegistry: { ...meteredBilling, getAvailable: () => models, getProvider: () => undefined } as never,
	model: models[0] as never,
};
const plan = (model: string) => planRun(new Map(), { model }, ctx);

describe("a child on a main-session CLI route", () => {
	it("is refused with the runner to use", () => {
		expect(() => plan("codex-cli/default")).toThrow(/runner: codex/);
		expect(() => plan("claude-code/sonnet")).toThrow(/runner: claude-code/);
		expect(() => plan("my-acp/x")).toThrow(/runner/);
	});

	it("leaves an ordinary model alone", () => {
		expect(plan("faux/model").route.model).toContain("faux/model");
	});
});
