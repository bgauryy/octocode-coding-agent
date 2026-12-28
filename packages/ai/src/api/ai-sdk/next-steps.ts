import type { AssistantMessage, Tool } from "../../types.ts";
import type { OpenAICompletionsOptions } from "../openai-completions/types.ts";
import type { CompletionDeltaChoice, DeltaCall } from "./openai-wire-types.ts";

// Keep the completion rule identical across adapters. A recommendation can be
// complete before implementation details are known.
export const nextStepsInstruction = [
	"## Final answer checklist",
	"For trivial replies, exact-output requests, a blocker, another tool call in this message or fewer than three useful next actions, skip suggestions.",
	"Each substantive task has two deliverables:",
	"1. The requested answer in text.",
	"2. A call to the suggest_next_steps tool in the same message, after the answer. This is a required part of responding, including for questions that need no files or commands. It gives the person at the terminal three choices for what to ask next. Each opens a draft. Nothing runs. Use the tool even if the answer itself is concise. Choose three specific next actions building on your answer, with different outcomes. Rank by usefulness and keep them out of the answer text.",
	"Before you start your answer, choose the three actions. Write the full answer. Then make the tool call. Stop immediately after the call.",
].join("\n");

// A terminal annotation is a wire declaration only. The SDK and executable tool registry never see it.
export const nextStepsDeclaration = {
	type: "function",
	function: {
		name: "suggest_next_steps",
		description: nextStepsInstruction,
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["steps"],
			properties: {
				steps: {
					type: "array",
					minItems: 3,
					maxItems: 3,
					description: "Use the user's language. Respect all constraints. Do not repeat completed work.",
					items: {
						type: "object",
						additionalProperties: false,
						required: ["label", "prompt", "reason"],
						properties: {
							label: {
								type: "string",
								minLength: 1,
								maxLength: 40,
								description: "Short action title, aim for 24 characters.",
							},
							prompt: {
								type: "string",
								minLength: 1,
								maxLength: 240,
								description:
									"A complete, standalone user message. Use plain words. Avoid slashes, backslashes, at signs and dollar signs. No commands, file paths, secrets or implied permission.",
							},
							reason: {
								type: "string",
								minLength: 1,
								maxLength: 140,
								description: "One sentence connecting the benefit to this answer.",
							},
						},
					},
				},
			},
		},
	},
};
const NAME = nextStepsDeclaration.function.name;
export const MAX_NEXT_STEPS_BYTES = 8192;

interface PendingCall {
	id?: string;
	type?: string;
	name: string;
	publicIndex?: number;
}

interface Choice {
	// null marks an index reused by two IDs. Further deltas need their own ID to be safe.
	calls: Map<number, PendingCall | null>;
	ids: Map<string, PendingCall>;
	publicCount: number;
}

/**
 * Before SDK conversion, separate this request's optional annotation from the indexed tool stream. A name may
 * arrive in fragments. Keep only its unfinished prefix and up to 8 KiB of arguments for one possible annotation.
 * The moment any real call appears, forget the candidate but keep filtering its remaining fragments.
 */
export class NextStepsStream {
	private readonly choices = new Map<number, Choice>();
	private readonly encoder = new TextEncoder();
	private raw: string | undefined = "";
	private bytes = 0;
	private finished = false;
	private sawPrivate = false;

	private readonly sink: NonNullable<OpenAICompletionsOptions["nextSteps"]>;

	private constructor(sink: NonNullable<OpenAICompletionsOptions["nextSteps"]>) {
		this.sink = sink;
	}

	static attach(body: Record<string, unknown>, options: OpenAICompletionsOptions, declared: readonly Tool[]) {
		if (
			!options.nextSteps ||
			(options.toolChoice && options.toolChoice !== "auto") ||
			options.samplingParams?.tools !== undefined ||
			options.samplingParams?.tool_choice !== undefined ||
			// A prefix can be the whole name of a real tool or a fragment of this one, and vice versa.
			declared.some((tool) => tool.name.startsWith(NAME) || NAME.startsWith(tool.name))
		)
			return undefined;
		// Request hooks and cache marking may mutate this copy. Never reuse it on another request.
		body.tools = [...(Array.isArray(body.tools) ? body.tools : []), structuredClone(nextStepsDeclaration)];
		return new NextStepsStream(options.nextSteps);
	}

	filter(choices: CompletionDeltaChoice[] | undefined): void {
		if (!Array.isArray(choices)) return;
		for (const [position, choice] of choices.entries()) {
			const index = choice.index ?? position;
			if (index !== 0 || this.finished) this.raw = undefined;
			const state: Choice = this.choices.get(index) ?? { calls: new Map(), ids: new Map(), publicCount: 0 };
			this.choices.set(index, state);
			const delta = choice.delta;
			if (Array.isArray(delta?.tool_calls)) {
				const visible = delta.tool_calls.filter((call) => this.visible(state, call, call.index ?? 0));
				if (visible.length) delta.tool_calls = visible;
				else delete delta.tool_calls;
			}
			if (choice.finish_reason) {
				if (choice.finish_reason === "tool_calls" && state.calls.size && !state.publicCount)
					choice.finish_reason = "stop";
				if (index === 0) this.finished = choice.finish_reason === "stop";
			}
		}
	}

	private identify(choice: Choice, call: DeltaCall, index: number): PendingCall {
		const named = call.function?.name ?? call.custom?.name;
		const known = call.id ? choice.ids.get(call.id) : undefined;
		let entry = choice.calls.get(index);
		// Some gateways reuse or omit indices. A fresh named header with a distinct ID is a separate
		// call. Never let its arguments fall through to the previously visible tool at the same index.
		if (known) entry = known;
		else if (entry && named && call.id && entry.id && call.id !== entry.id) {
			choice.calls.set(index, null);
			entry = null;
		}
		if (entry === null && !(call.id && named)) throw new Error("Ambiguous streamed tool call index");
		if (!entry) {
			if (choice.calls.size) this.raw = undefined;
			entry = { name: "" };
			if (!choice.calls.has(index)) choice.calls.set(index, entry);
		}
		if (
			named &&
			named !== entry.name &&
			(entry.name === NAME || (entry.publicIndex !== undefined && NAME.startsWith(named)))
		)
			throw new Error("Conflicting streamed tool call names");
		if (entry.name === NAME && named === NAME && call.id) this.raw = undefined;
		entry.id ??= call.id;
		entry.type ??= call.type;
		if (call.id) choice.ids.set(call.id, entry);
		return entry;
	}

	private visible(choice: Choice, call: DeltaCall, index: number): boolean {
		const entry = this.identify(choice, call, index);
		if (entry.publicIndex !== undefined) {
			call.index = entry.publicIndex;
			return true;
		}
		const part = call.function;
		if (entry.name !== NAME) {
			entry.name += part?.name ?? call.custom?.name ?? "";
			if (!NAME.startsWith(entry.name)) {
				this.raw = undefined;
				entry.publicIndex = choice.publicCount++;
				call.index = entry.publicIndex;
				if (entry.id) call.id = entry.id;
				if (entry.type) call.type = entry.type;
				if (part) part.name = entry.name;
				return true;
			}
		}
		this.sawPrivate = true;
		if (call.custom) this.raw = undefined;
		if (this.raw !== undefined && part?.arguments !== undefined) {
			const fragment = part.arguments;
			if (
				typeof fragment !== "string" ||
				fragment.length > MAX_NEXT_STEPS_BYTES ||
				(this.bytes += this.encoder.encode(fragment).length) > MAX_NEXT_STEPS_BYTES
			)
				this.raw = undefined;
			else this.raw += fragment;
		}
		return false;
	}

	/** Some servers echo the failing tool envelope in an SSE error. Do not pass its data to observers or history. */
	checkError(data: string): void {
		if (data.includes(NAME) || data.includes('"steps"') || this.sawPrivate)
			throw new Error("The provider reported a stream error while returning a tool call.");
	}

	/** Called once, after the SDK verifies the full stream including abort, truncation and late errors. */
	publish(output: AssistantMessage, apiKey: string | undefined): void {
		const call = this.choices.get(0)?.calls.values().next().value;
		if (
			!this.finished ||
			!this.raw ||
			call?.name !== NAME ||
			output.stopReason !== "stop" ||
			!hasNextStepsAnswer(output)
		)
			return;
		publishNextSteps(this.raw, this.sink, apiKey);
	}
}

// Count only user-facing answer text. The terminal projection can include
// reasoning and other metadata even when the actual reply is a single word.
export function hasNextStepsAnswer(output: Pick<AssistantMessage, "content">): boolean {
	const text = output.content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("");
	return text.trim().length >= 12;
}

export function publishNextSteps(
	raw: string,
	sink: NonNullable<OpenAICompletionsOptions["nextSteps"]>,
	apiKey: string | undefined,
): void {
	// Credentials are available only here. Decode escapes before checking. Rust owns the field contract.
	try {
		const args: unknown = JSON.parse(raw);
		if (apiKey && JSON.stringify(args).includes(JSON.stringify(apiKey).slice(1, -1))) return;
	} catch (error) {
		if (error instanceof SyntaxError) return;
		throw error;
	}
	sink.receive(raw);
}
