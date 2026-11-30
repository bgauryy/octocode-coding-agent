import { describe, expect, it } from "vitest";
import { type ModelRef, registryBilling, routeModel, routeSource } from "../../src/octocode/subagents/model.ts";

const m = (provider: string, id: string, input: number, output: number): ModelRef => ({
	provider,
	id,
	cost: { input, output },
	contextWindow: 200_000,
	input: ["text"],
});

const parent = m("anthropic", "opus", 5, 25);
const kimi = m("kimi-coding", "kimi-k2", 1, 4);
const qwen = m("qwen-token-plan", "qwen-coder", 1.2, 5);
const router = m("openrouter", "router-coder", 0.2, 0.8);
const plans = new Set(["kimi-coding", "qwen-token-plan"]);
const billing = (allowMetered?: boolean) => ({
	plan: (provider: string) => plans.has(provider),
	...(allowMetered === undefined ? {} : { allowPlanToMeteredEscalation: allowMetered }),
});

describe("a plan-billed child's fallback models", () => {
	const available = [parent, kimi, qwen, router];

	it("never lists a metered model after a plan-billed one", () => {
		const route = routeModel({ preferred: "small", available, parent, billing: billing() });
		expect(route).toMatchObject({ model: "kimi-coding/kimi-k2" });
		expect("error" in route ? [] : route.fallbackModels).toEqual(["qwen-token-plan/qwen-coder"]);
	});

	it("lists metered models again when allowPlanToMeteredEscalation is on", () => {
		const route = routeModel({ preferred: "small", available, parent, billing: billing(true) });
		const list = "error" in route ? [] : (route.fallbackModels ?? []);
		expect(list).toContain("openrouter/router-coder");
	});

	it("keeps metered fallbacks for a metered first choice", () => {
		const route = routeModel({
			preferred: "small",
			available: [parent, router, m("openai", "mini", 0.3, 1)],
			parent,
			billing: billing(),
		});
		expect("error" in route ? [] : route.fallbackModels).toEqual(["openai/mini"]);
	});
});

describe("a child of a plan-billed parent", () => {
	it("stays on plan billing while a cheaper per-token model is configured", () => {
		const planParent = m("kimi-coding", "kimi-k2", 2, 8);
		for (const preferred of ["small", "medium"]) {
			const route = routeModel({ preferred, available: [planParent, router], parent: planParent, billing: billing() });
			const chosen = "error" in route ? undefined : route.model;
			expect(chosen?.startsWith("openrouter/"), `${preferred}: ${chosen}`).not.toBe(true);
		}
	});
});

describe("bare model ids", () => {
	const azure = m("azure", "gpt-5.5", 2, 8);
	const openai = m("kimi-coding", "gpt-5.5", 2, 8);
	const available = [azure, router, openai, parent];

	it("a configured bare id prefers the plan-billed provider and says it was ambiguous", () => {
		const route = routeModel({
			preferred: "small",
			available,
			parent,
			configured: { small: "gpt-5.5" },
			billing: billing(),
		});
		expect(route).toMatchObject({ model: "kimi-coding/gpt-5.5", setting: "subagents.models.small" });
		expect(routeSource(route as never)).toContain("gpt-5.5 matches azure/gpt-5.5, kimi-coding/gpt-5.5");
	});

	it("a profile's bare id does the same", () => {
		const route = routeModel({ preferred: "gpt-5.5", available, parent, billing: billing() });
		expect(route).toMatchObject({ model: "kimi-coding/gpt-5.5" });
		expect(routeSource(route as never)).toContain("matches");
	});

	it("an unambiguous bare id carries no note", () => {
		const route = routeModel({ preferred: "router-coder", available, parent, billing: billing() });
		expect(route).toMatchObject({ model: "openrouter/router-coder" });
		expect(routeSource(route as never)).toBe("");
	});

	it("registryBilling carries the escalation switch", () => {
		expect(registryBilling(undefined, false, true).allowPlanToMeteredEscalation).toBe(true);
	});
});
