/**
 * Differential check of the Chat Completions thinking formats. The catalog has models for only some of the eleven
 * formats, so for the rest the plan fixtures were only as trustworthy as the decision they were written from. This
 * test runs every format on synthetic models (and every catalog shape) through two independent paths and requires the
 * request body fields to be identical, key order included:
 *   - `reference`: the thinking block exactly as the adapter wrote it inline before the decisions became plans
 *     (a transcription of that code, operating on a body in place), and
 *   - the plan (`planCompletionsReasoning`), applied the way `applyCompletionsFields` applies it.
 */
import { describe, expect, it } from "vitest";
import { planCompletionsReasoning } from "../../src/api/ai-sdk/completions-plan.ts";
import { getCompat } from "../../src/api/openai-completions/compat.ts";
import type { OpenAICompletionsOptions } from "../../src/api/openai-completions/types.ts";
import { effortLevel, effortValue } from "../../src/models/model-helpers.ts";
import { clampThinkingBudgetToAnswerRoom, thinkingBudgetForLevel } from "../../src/api/simple-options.ts";
import { bedrockRequestEffort } from "../../src/utils/bedrock-models.ts";
import { profileQuirks } from "../../src/utils/provider-profile.ts";
import { completionsReasoningCases } from "./completions-plan-cases.ts";
import { THINKING_FORMATS } from "./openai-plan-models.ts";

type Body = Record<string, any>;

/** The inline thinking code of the adapter before the plan split, verbatim apart from its surroundings. */
function reference(model: any, options: OpenAICompletionsOptions, body: Body): void {
	const compat = getCompat(model);
	const enabled = !!options.reasoningEffort;
	const effort =
		bedrockRequestEffort(model, options.reasoningEffort) ??
		(enabled
			? (effortValue(model, options.reasoningEffort!) ?? effortLevel(model, options.reasoningEffort!))
			: model.thinkingLevelMap?.off === null
				? undefined
				: (model.thinkingLevelMap?.off ?? profileQuirks(model, "host").reasoningOffEffort));
	if (!model.reasoning) return;
	delete body.reasoning_effort;
	if (compat.supportsReasoningEffort && typeof effort === "string") body.reasoning_effort = effort;
	switch (compat.thinkingFormat) {
		case "baseten":
		case "chat-template":
		case "openai":
			break;
		case "zai":
			if (!enabled) delete body.reasoning_effort;
			body.thinking = enabled ? { type: "enabled", clear_thinking: false } : { type: "disabled" };
			break;
		case "deepseek":
			if (enabled || model.thinkingLevelMap?.off !== null) body.thinking = { type: enabled ? "enabled" : "disabled" };
			break;
		case "qwen":
			body.enable_thinking = enabled;
			break;
		case "qwen-chat-template":
			body.chat_template_kwargs = { enable_thinking: enabled, preserve_thinking: true };
			delete body.reasoning_effort;
			break;
		case "openrouter":
			if (enabled || model.thinkingLevelMap?.off !== null) body.reasoning = { effort: effort ?? "none" };
			delete body.reasoning_effort;
			break;
		case "ant-ling":
			if (enabled && typeof model.thinkingLevelMap?.[options.reasoningEffort!] === "string")
				body.reasoning = { effort: model.thinkingLevelMap[options.reasoningEffort!] };
			delete body.reasoning_effort;
			break;
		case "together":
			body.reasoning = { enabled };
			break;
		case "string-thinking":
			if (enabled || model.thinkingLevelMap?.off !== null) body.thinking = effort ?? "none";
			delete body.reasoning_effort;
			break;
	}
	const budget = enabled
		? clampThinkingBudgetToAnswerRoom(
				thinkingBudgetForLevel(options.reasoningEffort!, options.thinkingBudgets),
				options.maxTokens ?? model.maxTokens,
			)
		: undefined;
	const budgetField = compat.thinkingTokenBudgetField;
	if (budgetField && budget !== undefined && budget > 0) body[budgetField] = budget;
	const template =
		compat.thinkingFormat === "baseten"
			? compat.chatTemplateArgs
			: compat.thinkingFormat === "chat-template"
				? compat.chatTemplateKwargs
				: undefined;
	if (template) {
		const values: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(template)) {
			if (typeof value !== "object" || value === null) values[key] = value;
			else if (enabled || !(value as any).omitWhenOff)
				values[key] =
					(value as any).$var === "thinking.enabled"
						? enabled
						: (value as any).$var === "thinking.budget"
							? budget
							: effort;
		}
		if (Object.keys(values).length)
			body[compat.thinkingFormat === "baseten" ? "chat_template_args" : "chat_template_kwargs"] = values;
	}
}

/** The plan applied to a body: the same writes `applyCompletionsFields` makes for the reasoning part. */
function planned(model: any, options: OpenAICompletionsOptions, body: Body): void {
	if (!model.reasoning) return;
	const plan = planCompletionsReasoning(model, options);
	delete body.reasoning_effort;
	if (plan.effort !== undefined) body.reasoning_effort = plan.effort;
	Object.assign(body, plan.set);
}

const initial = (): Body => ({ model: "m", messages: [], reasoning_effort: "sdk", max_tokens: 100, stream: true });

describe("Chat Completions thinking formats: the plan writes what the inline code wrote", () => {
	const cases = completionsReasoningCases().filter((c) => c.source().model.reasoning);

	it("covers every format", () => {
		const formats = new Set(cases.map((c) => getCompat(c.source().model).thinkingFormat));
		expect([...formats].sort()).toEqual([...THINKING_FORMATS].sort());
	});

	it(`agrees on ${cases.length} requests, in body bytes`, () => {
		const different: string[] = [];
		for (const c of cases) {
			const { model, options } = c.source();
			const a = initial();
			const b = initial();
			reference(model, options, a);
			planned(model, options, b);
			if (JSON.stringify(a) !== JSON.stringify(b))
				different.push(`${c.name}\n  want ${JSON.stringify(a)}\n  got  ${JSON.stringify(b)}`);
		}
		expect(different.slice(0, 3)).toEqual([]);
	});

	it("the formats are not vacuous: each one writes its own field", () => {
		const probe = (format: string) => {
			const c = cases.find((x) => x.name.startsWith(`synthetic ${format} effort supported | effort high`))!;
			const { model, options } = c.source();
			const body = initial();
			planned(model, options, body);
			return Object.keys(body).filter((key) => !(key in initial()));
		};
		expect(probe("zai")).toEqual(["thinking"]);
		expect(probe("deepseek")).toEqual(["thinking"]);
		expect(probe("qwen")).toEqual(["enable_thinking"]);
		expect(probe("qwen-chat-template")).toEqual(["chat_template_kwargs"]);
		expect(probe("openrouter")).toEqual(["reasoning"]);
		expect(probe("together")).toEqual(["reasoning"]);
		expect(probe("string-thinking")).toEqual(["thinking"]);
		expect(probe("openai")).toEqual([]);
	});
});
