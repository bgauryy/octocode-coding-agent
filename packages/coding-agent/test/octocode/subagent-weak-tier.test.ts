import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ENV_AGENT_DIR } from "../../src/config.ts";
import { MODELS_DEV_ENV } from "../../src/core/model-catalog/index-store.ts";
import type { ModelRef } from "../../src/octocode/subagents/model.ts";
import { describeModels } from "../../src/octocode/subagents/models-command.ts";
import type { AgentProfile } from "../../src/octocode/subagents/profiles.ts";
import { WEAK_TIER_NOTICE_ID, WeakTierWatch } from "../../src/octocode/subagents/routing-watch.ts";
import { registerTurnSetup } from "../../src/octocode/turn.ts";
import { fakeHost, meteredBilling } from "./fake-host.ts";

const model = (id: string, input: number, reasoning: boolean): ModelRef => ({
	provider: "p",
	id,
	cost: { input, output: input * 4 },
	contextWindow: 200_000,
	reasoning,
});
const big = model("big", 10, true);
const flash = model("flash", 0.1, false);
const thinker = model("thinker", 0.1, true);
const researcher = { name: "researcher", description: "Reads", model: "small:medium" } as AgentProfile;
const profiles = new Map([["researcher", researcher]]);
const none = () => false;

const listing = (available: ModelRef[], small: string) =>
	describeModels(
		available,
		big,
		profiles,
		undefined,
		() => undefined,
		() => true,
		none,
		{ small },
	);

describe("weak-tier warning in the routes listing", () => {
	it("warns when the setting pins a model with no reasoning and a profile asks medium", () => {
		const text = listing([big, flash], "p/flash:off");
		expect(text).toContain("Weak routes");
		expect(text).toContain("subagents.models.small runs p/flash at off, not medium (asked by profile researcher)");
		expect(text).toContain("has no reasoning");
		expect(text).toContain("set `reasoning: true` for it in models.json");
		// Removing :off cannot make a model without reasoning think.
		expect(text).not.toContain("remove the `:off` suffix");
		expect(text).toContain("choose another model");
	});

	it("suggests removing the :off suffix only for a model that reasons", () => {
		const reasoner = { ...thinker, id: "reasoner", reasoning: true, thinkingLevelMap: { medium: null } } as ModelRef;
		const text = listing([big, reasoner], "p/reasoner:off");
		if (text.includes("Weak routes")) expect(text).toContain("remove the `:off` suffix");
	});

	it("gives one sentence for a route asked several levels", () => {
		const high = { name: "writer", description: "Writes", model: "small:high" } as AgentProfile;
		const text = describeModels(
			[big, flash],
			big,
			new Map([
				["researcher", researcher],
				["writer", high],
			]),
			undefined,
			() => undefined,
			() => true,
			none,
			{ small: "p/flash:off" },
		);
		expect(text.match(/subagents\.models\.small runs p\/flash/g)).toHaveLength(1);
		expect(text).toContain("at off, not medium or high (asked by profile researcher, profile writer)");
	});

	it("warns for an unsuffixed setting on a model with no reasoning", () => {
		expect(listing([big, flash], "p/flash")).toContain("subagents.models.small runs p/flash at off, not medium");
	});

	it("stays silent when the levels agree", () => {
		expect(listing([big, thinker], "p/thinker")).not.toContain("Weak routes");
		// The profile's own level outranks the setting's :off on a model that can think.
		expect(listing([big, thinker], "p/thinker:off")).not.toContain("Weak routes");
	});
});

describe("the first prompt's weak-tier notice", () => {
	let dir: string;
	const saved = { agent: process.env[ENV_AGENT_DIR], dev: process.env[MODELS_DEV_ENV] };
	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "octocode-weak-tier-"));
		process.env[ENV_AGENT_DIR] = dir;
		process.env[MODELS_DEV_ENV] = "0";
	});
	afterEach(() => {
		for (const [key, value] of [
			[ENV_AGENT_DIR, saved.agent],
			[MODELS_DEV_ENV, saved.dev],
		] as const)
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		fs.rmSync(dir, { recursive: true, force: true });
	});

	const session = (small: string) => {
		fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ subagents: { models: { small } } }));
		const fake = fakeHost();
		for (const name of ["bash", "file", "agent"]) fake.tools.set(name, { name });
		fake.api.tools.setActive(["bash", "file", "agent"]);
		registerTurnSetup(fake.api, { isSubagent: false, profiles: () => profiles });
		const ctx = {
			hasUI: true,
			model: big,
			modelRegistry: {
				...meteredBilling,
				getProviderKind: () => "API key",
				getAvailable: () => [big, flash, thinker],
				getAll: () => [big, flash, thinker],
				isModelHidden: () => false,
			},
		};
		return async () => {
			const event = { systemPromptOptions: { sections: {} as Record<string, string>, baseSections: {} } };
			const results = (await fake.emit("before_agent_start", event, ctx)) as Array<
				{ message?: { customType: string; content: string; display: boolean } } | undefined
			>;
			return {
				sections: JSON.stringify(event.systemPromptOptions.sections),
				weak: results.flatMap((result) =>
					result?.message?.customType === WEAK_TIER_NOTICE_ID ? [result.message] : [],
				),
			};
		};
	};

	it("is one dim transcript message per session, naming the setting, levels and a fix, and leaves the prompt alone", async () => {
		const start = session("p/flash:off");
		const first = await start();
		expect(first.weak).toHaveLength(1);
		expect(first.weak[0].display).toBe(true);
		expect(first.weak[0].content).toContain("subagents.models.small runs p/flash at off, not medium");
		expect(first.weak[0].content).toContain("Fix:");
		expect((await start()).weak).toHaveLength(0);
		// The prompt is the same as a session whose setting agrees with the model.
		expect(first.sections).not.toContain("octocode-weak-tier");
		expect(first.sections).not.toContain("Weak routes");
	});

	it("says nothing when the levels agree", async () => {
		expect((await session("p/thinker")()).weak).toHaveLength(0);
	});
});

describe("weak-tier notice watch", () => {
	it("does not spend its one telling on a prompt where nothing was weak", () => {
		const watch = new WeakTierWatch();
		const weak = [
			{
				origin: "subagents.models.small",
				model: "p/flash",
				asked: ["medium"],
				applied: "off",
				askedBy: ["researcher"],
				why: "has no reasoning",
				fix: "choose another model",
			},
		] as never;
		expect(watch.notice([])).toBeUndefined();
		expect(watch.notice(weak)).toContain("p/flash");
		expect(watch.notice(weak)).toBeUndefined();
	});
});
