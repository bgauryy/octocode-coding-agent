import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSession, AgentSessionEvent } from "../src/core/agent-session.ts";
import { ApplicationCollection } from "../src/core/application/collection.ts";
import { RustApplicationService } from "../src/core/application/rust-service.ts";
import { SlimFeed, withoutPartial } from "../src/core/application/service/slim-feed.ts";
import { acceptApplicationEvent, createApplicationState } from "../src/core/application/state.ts";
import { WarningRegistry } from "../src/core/application/warnings.ts";

const services: RustApplicationService[] = [];
afterEach(() => {
	for (const service of services.splice(0)) service.dispose();
});

function fixture() {
	let receive: ((event: AgentSessionEvent) => void) | undefined;
	const session = {
		sessionId: "rendering-cpu",
		messages: [] as unknown[],
		isStreaming: false,
		subscribe(listener: typeof receive) {
			receive = listener;
			return () => {
				receive = undefined;
			};
		},
	};
	const service = new RustApplicationService(session as unknown as AgentSession);
	services.push(service);
	return { service, emit: (event: unknown) => receive?.(event as AgentSessionEvent) };
}

const message = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });
const delta = (text: string, held: string) => {
	const partial = message(held + text);
	return {
		type: "message_update",
		message: partial,
		assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text, partial },
	};
};

describe("a state view of the Rust service", () => {
	it("tells a state view of every streamed delta while no listener follows events", () => {
		const f = fixture();
		let heard = 0;
		const stop = f.service.stateSource.subscribe(() => heard++);
		f.emit({ type: "message_start", message: message("") });
		const before = heard;
		f.emit(delta("a", ""));
		f.emit(delta("b", "a"));
		expect(heard - before).toBe(2);
		stop();
	});

	it("still hears every delta as an event once a listener follows", () => {
		const f = fixture();
		const types: string[] = [];
		f.emit({ type: "message_start", message: message("") });
		f.service.subscribe((event) => types.push(event.type));
		f.emit(delta("a", ""));
		f.emit(delta("b", "a"));
		expect(types.filter((type) => type === "message.delta")).toHaveLength(2);
	});
});

describe("the update of a streamed message", () => {
	it("crosses without its partial copy when the event carries the message", () => {
		const event = delta("c", "ab");
		const sent = withoutPartial(event) as typeof event;
		expect(JSON.stringify(sent)).not.toContain("partial");
		expect(sent.message).toBe(event.message);
		expect(sent.assistantMessageEvent).toEqual({ type: "text_delta", contentIndex: 0, delta: "c" });
		expect(event.assistantMessageEvent.partial).toBeDefined();
	});

	it("leaves an event without a message, or without a partial, as it is", () => {
		const slim = { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "c" } };
		expect(withoutPartial(slim)).toBe(slim);
		const start = { type: "message_start", message: message("") };
		expect(withoutPartial(start)).toBe(start);
		const feed = new SlimFeed();
		feed.next(start);
		expect(withoutPartial(feed.next(delta("c", "ab")))).toBeDefined();
	});

	it("halves the JSON of a tool call delta", () => {
		const big = { role: "assistant", content: [{ type: "toolCall", arguments: { content: "x".repeat(5000) } }] };
		const event = {
			type: "message_update",
			message: big,
			assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, delta: "x", partial: big },
		};
		expect(JSON.stringify(withoutPartial(event)).length).toBeLessThan(JSON.stringify(event).length * 0.6);
	});
});

describe("warnings", () => {
	it("clears every entry and tells the listeners once", () => {
		const registry = new WarningRegistry();
		registry.report({ id: "a", source: "mcp", severity: "warning", title: "t", detail: [] });
		let calls = 0;
		registry.onChange(() => calls++);
		expect(registry.clear()).toBe(true);
		expect(registry.list()).toEqual([]);
		expect(calls).toBe(1);
		expect(registry.clear()).toBe(false);
		expect(calls).toBe(1);
	});
});

describe("the application state collections", () => {
	it("publishes a delta as a new version without copying the whole map, and a held version never changes", () => {
		const store = createApplicationState("s");
		const collection = new ApplicationCollection(
			() => store.getState().messages,
			(messages) => store.setState({ messages }),
		);
		const entry = (id: string, text: string) => ({ id, role: "assistant", text, complete: true });
		for (let index = 0; index < 500; index++) collection.set(`m${index}`, entry(`m${index}`, `${index}`));
		const held = store.getState().messages;
		const reads = vi.spyOn(Map.prototype, "forEach");
		collection.set("m7", entry("m7", "changed"));
		const copies = reads.mock.calls.length;
		reads.mockRestore();
		const next = store.getState().messages;
		expect(copies).toBe(0);
		expect(next).not.toBe(held);
		expect(held.get("m7")?.text).toBe("7");
		expect(next.get("m7")?.text).toBe("changed");
		expect(next.size).toBe(500);
	});

	it("keeps the maps a lifecycle event does not touch as they are", () => {
		const store = createApplicationState("s");
		const { messages, tools, activities } = store.getState();
		acceptApplicationEvent(store, { type: "run.started", runId: "r" } as never);
		const after = store.getState();
		expect(after.messages).toBe(messages);
		expect(after.tools).toBe(tools);
		expect(after.activities).toBe(activities);
	});
});
