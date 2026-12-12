import {
	createInitialSystemMessage,
	getCurrentSystemPrompt,
	planModel,
	type Message,
	type Model,
	type TextContent,
	toToolDeclaration,
	type PromptAttachment,
} from "@octocodeai/octocode-ai";
import type { AgentContext, AgentEvent, AgentMessage, AgentState, AgentTool, QueueMode } from "../types.ts";

/** A run snapshots the transcript and tools while pending tool discovery stays live. */
export function createAgentContext(
	state: Pick<AgentState, "messages" | "tools">,
	pendingToolNames?: AgentContext["pendingToolNames"],
): AgentContext {
	return { messages: state.messages.slice(), tools: state.tools.slice(), pendingToolNames };
}

export function defaultConvertToLlm(messages: AgentMessage[]): Message[] {
	return messages.filter(
		(message) =>
			message.role === "system" ||
			message.role === "user" ||
			message.role === "assistant" ||
			message.role === "toolResult",
	);
}

/** What an agent holds until a model is given, so the loop's types stay non-optional; no provider serves it. */
const DEFAULT_MODEL = {
	id: "unknown",
	name: "unknown",
	api: "unknown",
	provider: "unknown",
	baseUrl: "",
	reasoning: false,
	input: [],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 0,
	maxTokens: 0,
} satisfies Model<any>;

/** Whether `model` is the placeholder an agent was created with because none was given: no model is selected. */
export function isUnsetModel(model: Model<any>): boolean {
	return model === DEFAULT_MODEL;
}

export type MutableAgentState = Omit<
	AgentState,
	"isStreaming" | "streamingMessage" | "pendingToolCalls" | "errorMessage"
> & {
	isStreaming: boolean;
	streamingMessage?: AgentMessage;
	pendingToolCalls: Set<string>;
	errorMessage?: string;
};

/** Initial state for {@link Agent}. `systemPrompt` and `tools` become the leading system message unless `messages` already starts with one. */
export type AgentInitialState = Partial<
	Omit<AgentState, "pendingToolCalls" | "isStreaming" | "streamingMessage" | "errorMessage">
>;

export function createMutableAgentState(initialState?: AgentInitialState): MutableAgentState {
	let tools = initialState?.tools?.slice() ?? [];
	let messages = initialState?.messages?.slice() ?? [];
	const initialMessage = createInitialSystemMessage(initialState?.systemPrompt, tools.map(toToolDeclaration));
	if (messages[0]?.role !== "system" && initialMessage) messages.unshift(initialMessage);

	return {
		get systemPrompt() {
			return getCurrentSystemPrompt(messages);
		},
		model: initialState?.model ?? DEFAULT_MODEL,
		thinkingLevel: initialState?.thinkingLevel ?? "off",
		get tools() {
			return tools;
		},
		set tools(nextTools: AgentTool<any>[]) {
			tools = nextTools.slice();
		},
		get messages() {
			return messages;
		},
		set messages(nextMessages: AgentMessage[]) {
			messages = nextMessages.slice();
		},
		isStreaming: false,
		streamingMessage: undefined,
		pendingToolCalls: new Set<string>(),
		errorMessage: undefined,
	};
}

export class PendingMessageQueue {
	private messages: (AgentMessage | undefined)[] = [];
	private head = 0;
	/** Membership checks prune queued custom messages; scanning the ordered queue made that prune quadratic. */
	private readonly members = new Map<AgentMessage, number>();
	/** Messages that drain with the next queued message in this set, whatever the mode. */
	private readonly together = new WeakSet<AgentMessage>();
	public mode: QueueMode;

	constructor(mode: QueueMode) {
		this.mode = mode;
	}

	enqueue(message: AgentMessage, options?: { together?: boolean }): void {
		if (options?.together) this.together.add(message);
		this.messages.push(message);
		this.remember(message);
	}

	hasItems(): boolean {
		return this.head < this.messages.length;
	}

	/** What the next drain takes: the Rust `queue-drain` decision (`crates/octocode-core-ai/src/policy/queue_drain.rs`). */
	peek(): AgentMessage[] {
		const length = this.messages.length - this.head;
		if (!length) return [];
		let leadingTogether = 0;
		while (leadingTogether < length && this.together.has(this.messages[this.head + leadingTogether]!))
			leadingTogether++;
		const { count } = planModel("queue-drain", { mode: this.mode, length, leadingTogether });
		// Only consumed slots are undefined; active entries stay contiguous through every edit.
		return this.messages.slice(this.head, this.head + count) as AgentMessage[];
	}

	drain(): AgentMessage[] {
		const drained = this.peek();
		for (const message of drained) {
			this.messages[this.head++] = undefined;
			this.forget(message);
		}
		this.compact();
		return drained;
	}

	prepend(messages: readonly AgentMessage[]): void {
		for (const message of messages) this.remember(message);
		if (messages.length <= this.head) {
			this.head -= messages.length;
			for (let n = 0; n < messages.length; n++) this.messages[this.head + n] = messages[n];
		} else {
			this.messages = [...messages, ...this.messages.slice(this.head)];
			this.head = 0;
		}
	}

	clear(): void {
		this.messages = [];
		this.head = 0;
		this.members.clear();
	}

	contains(message: AgentMessage): boolean {
		return this.members.has(message);
	}

	remove(message: AgentMessage): boolean {
		const index = this.messages.indexOf(message, this.head);
		if (index < 0) return false;
		this.forget(message);
		if (index === this.head) {
			this.messages[this.head++] = undefined;
			this.compact();
		} else this.messages.splice(index, 1);
		return true;
	}

	/** Insert before `before` when it is queued here, else at the end. */
	insert(message: AgentMessage, before?: AgentMessage): void {
		const index = before ? this.messages.indexOf(before, this.head) : -1;
		if (index < 0) this.messages.push(message);
		else this.messages.splice(index, 0, message);
		this.remember(message);
	}

	swap(first: AgentMessage, second: AgentMessage): boolean {
		const a = this.messages.indexOf(first, this.head);
		const b = this.messages.indexOf(second, this.head);
		if (a < 0 || b < 0) return false;
		[this.messages[a], this.messages[b]] = [this.messages[b], this.messages[a]];
		return true;
	}

	/** Release consumed bodies immediately; copy survivors only after at least half the backing array was consumed. */
	private compact(): void {
		if (this.head === this.messages.length) this.clear();
		else if (this.head >= 1024 && this.head * 2 >= this.messages.length) {
			this.messages = this.messages.slice(this.head);
			this.head = 0;
		}
	}

	private remember(message: AgentMessage): void {
		this.members.set(message, (this.members.get(message) ?? 0) + 1);
	}
	private forget(message: AgentMessage): void {
		const count = this.members.get(message)!;
		if (count === 1) this.members.delete(message);
		else this.members.set(message, count - 1);
	}
}

/** Turn `prompt()` input into the messages that start a run. */
export function normalizePromptInput(
	input: string | AgentMessage | AgentMessage[],
	images?: PromptAttachment[],
): AgentMessage[] {
	if (Array.isArray(input)) {
		return input;
	}

	if (typeof input !== "string") {
		return [input];
	}

	const content: Array<TextContent | PromptAttachment> = [{ type: "text", text: input }];
	if (images && images.length > 0) {
		content.push(...images);
	}
	return [{ role: "user", content, timestamp: Date.now() }];
}

/** Reduce the agent's runtime-owned state for one loop event. */
export function reduceAgentState(state: MutableAgentState, event: AgentEvent): void {
	switch (event.type) {
		case "message_start":
			state.streamingMessage = event.message;
			break;

		case "message_update":
			state.streamingMessage = event.message;
			break;

		case "message_end":
			state.streamingMessage = undefined;
			state.messages.push(event.message);
			break;

		case "tool_execution_start": {
			const pendingToolCalls = new Set(state.pendingToolCalls);
			pendingToolCalls.add(event.toolCallId);
			state.pendingToolCalls = pendingToolCalls;
			break;
		}

		case "tool_execution_end": {
			const pendingToolCalls = new Set(state.pendingToolCalls);
			pendingToolCalls.delete(event.toolCallId);
			state.pendingToolCalls = pendingToolCalls;
			break;
		}

		case "turn_end":
			if (event.message.role === "assistant" && event.message.errorMessage) {
				state.errorMessage = event.message.errorMessage;
			}
			break;

		case "agent_end":
			state.streamingMessage = undefined;
			break;

		// These events change no runtime-owned state.
		case "agent_start":
		case "turn_start":
		case "tool_execution_update":
			break;
	}
}
