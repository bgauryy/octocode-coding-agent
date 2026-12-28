import type { AssistantMessage, Tool } from "../../types.ts";
import type { AnthropicOptions } from "../anthropic-messages/types.ts";
import {
	hasNextStepsAnswer,
	MAX_NEXT_STEPS_BYTES,
	nextStepsDeclaration,
	nextStepsInstruction,
	publishNextSteps,
} from "./next-steps.ts";

const { name, parameters } = nextStepsDeclaration.function;

/** Anthropic names each tool at block start. Remove the entire private block before the SDK,
 * raw observers and early tool dispatch, keeping public block indices contiguous. */
export class AnthropicNextSteps {
	private readonly blocks = new Map<number, number | null>();
	private readonly encoder = new TextEncoder();
	private count = 0;
	private privateCount = 0;
	private realTool = false;
	private closed = false;
	private finished = false;
	private ended = false;
	private raw: string | undefined = "";
	private bytes = 0;

	static attach(body: Record<string, unknown>, options: AnthropicOptions, tools: readonly Tool[]) {
		if (
			!options.nextSteps ||
			(options.toolChoice && options.toolChoice !== "auto") ||
			(body.tool_choice && (body.tool_choice as { type?: string }).type !== "auto") ||
			!Array.isArray(body.tools) ||
			!body.tools.length ||
			tools.some((tool) => tool.name === name) ||
			body.tools.some((tool) => tool.name === name)
		)
			return;
		body.tools.push({
			name,
			description:
				"Required final UI block for substantive answers. Write the complete answer first, then offer three distinct follow-up messages. Ends the turn without executing anything.",
			input_schema: structuredClone(parameters),
		});
		// Only this outgoing terminal request carries the final-block convention. A tool
		// description alone is often ignored once the model has written its answer.
		const instruction = { type: "text", text: nextStepsInstruction };
		const previous = typeof body.system === "string" ? [{ type: "text", text: body.system }] : body.system;
		body.system = [...(Array.isArray(previous) ? previous : []), instruction];
		// A managed effort update may follow the last user or tool-result message.
		// Keep the reminder on the serialized request only, after any cache markers.
		// The session's user message, public transcript and future turns are unchanged.
		const last = Array.isArray(body.messages)
			? body.messages.findLast((message) => message.role !== "system")
			: undefined;
		if (last?.role === "user" && Array.isArray(last.content)) {
			last.content = [
				...last.content,
				{
					type: "text",
					text: "\n\n<terminal>After your answer, please call suggest_next_steps with three options for what to ask you next.</terminal>",
				},
			];
		}
		return new AnthropicNextSteps();
	}

	private append(fragment: unknown): void {
		if (this.raw === undefined) return;
		if (
			typeof fragment !== "string" ||
			fragment.length > MAX_NEXT_STEPS_BYTES ||
			(this.bytes += this.encoder.encode(fragment).length) > MAX_NEXT_STEPS_BYTES
		)
			this.raw = undefined;
		else this.raw += fragment;
	}

	visible(frame: Record<string, unknown>): boolean {
		if (frame.type === "error" && (this.privateCount || JSON.stringify(frame).includes(name)))
			throw new Error("The provider reported a stream error while returning a tool call.");
		if (frame.type === "message_stop") this.ended = true;
		if (frame.type === "message_delta") {
			const delta = frame.delta as { stop_reason?: string } | undefined;
			if (this.privateCount && !this.realTool && delta?.stop_reason === "tool_use") delta.stop_reason = "end_turn";
			if (delta?.stop_reason) this.finished = delta.stop_reason === "end_turn" && this.closed;
		}
		if (
			frame.type !== "content_block_start" &&
			frame.type !== "content_block_delta" &&
			frame.type !== "content_block_stop"
		)
			return true;
		const index = frame.index as number;
		if (frame.type === "content_block_start") {
			const block = frame.content_block as { type?: string; name?: string; input?: unknown };
			if (this.blocks.has(index)) throw new Error("Duplicate Anthropic content block index");
			if (block.type === "tool_use" && block.name === name) {
				this.blocks.set(index, null);
				if (++this.privateCount > 1) this.raw = undefined;
				if (block.input && Object.keys(block.input).length) this.append(JSON.stringify(block.input));
				return false;
			}
			if (block.type === "tool_use" || block.type === "server_tool_use") this.realTool = true;
			this.blocks.set(index, this.count++);
		}
		const mapped = this.blocks.get(index);
		if (mapped === undefined) throw new Error("Unknown Anthropic content block index");
		if (mapped !== null) {
			frame.index = mapped;
			return true;
		}
		if (this.closed) this.raw = undefined;
		if (frame.type === "content_block_stop") this.closed = true;
		else {
			const delta = frame.delta as { type?: string; partial_json?: unknown } | undefined;
			this.append(delta?.type === "input_json_delta" ? delta.partial_json : undefined);
		}
		return false;
	}

	publish(output: AssistantMessage, options: AnthropicOptions): void {
		if (
			options.nextSteps &&
			this.raw &&
			this.ended &&
			this.finished &&
			!this.realTool &&
			this.privateCount === 1 &&
			output.stopReason === "stop" &&
			hasNextStepsAnswer(output)
		)
			publishNextSteps(this.raw, options.nextSteps, options.apiKey);
	}
}
