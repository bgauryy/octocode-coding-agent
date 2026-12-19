import { describe, expect, it } from "vitest";
import type { Args } from "../src/cli/args.ts";
import { buildSessionOptions } from "../src/main/session-options.ts";

const runtime = { getAvailable: () => [], find: () => undefined } as never;
const settings = { getDefaultProvider: () => undefined, getDefaultModel: () => undefined } as never;
const errors = (parsed: Partial<Args>) =>
	buildSessionOptions(parsed as Args, [], false, runtime, settings)
		.diagnostics.filter((diagnostic) => diagnostic.type === "error")
		.map((diagnostic) => diagnostic.message);

describe("--provider without --model", () => {
	it("is an error when it would choose the session's model", () => {
		expect(errors({ provider: "anthropic", messages: [], fileArgs: [] })).toEqual([
			expect.stringContaining("--provider requires --model"),
		]);
	});

	it("filters --list-models, as providers.md shows, without an error", () => {
		expect(errors({ provider: "anthropic", listModels: "claude", messages: [], fileArgs: [] })).toEqual([]);
		expect(errors({ provider: "anthropic", listModels: true, messages: [], fileArgs: [] })).toEqual([]);
	});
});

describe("a saved default outside the shortcut list", () => {
	const model = (provider: string, id: string) => ({ provider, id }) as never;
	const first = model("alpha", "one");
	const saved = model("beta", "two");
	const build = (available: unknown[], authed: boolean) => {
		const runtime = {
			getModel: (provider: string, id: string) => (provider === "beta" && id === "two" ? saved : undefined),
			hasConfiguredAuth: () => authed,
			getAvailableSnapshot: () => available,
			getProvider: () => ({}),
			isProviderDisabled: () => false,
			getPlanDisabledReason: () => undefined,
			isModelHidden: () => false,
			getProviderBilling: () => "metered",
		} as never;
		const settings = {
			getDefaultProvider: () => "beta",
			getDefaultModel: () => "two",
			getProviderModels: () => ({}),
		} as never;
		return buildSessionOptions({ messages: [], fileArgs: [] } as never, [{ model: first }], false, runtime, settings);
	};

	it("starts the session when usable and joins the cycling list", () => {
		const { options, diagnostics } = build([first, saved], true);
		expect(options.model).toBe(saved);
		expect(options.scopedModels?.map((entry) => entry.model)).toEqual([first, saved]);
		expect(diagnostics).toEqual([]);
	});

	it("is named in a warning when unusable, and the first shortcut model starts", () => {
		const { options, diagnostics } = build([first], false);
		expect(options.model).toBe(first);
		expect(diagnostics).toEqual([
			{ type: "warning", message: expect.stringContaining("Saved default beta/two not used: no credentials") },
		]);
	});
});
