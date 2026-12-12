import { describe, expect, it } from "vitest";
import { SlimFeed } from "../src/core/application/service/slim-feed.ts";

/** The message as the session holds it: `text` is what the block holds once the delta is applied. */
const message = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });
const delta = (type: string, text: string, held = "ab") => {
	const partial = message(held + text);
	return {
		type: "message_update",
		message: partial,
		assistantMessageEvent: { type, contentIndex: 0, delta: text, partial },
	};
};
const partial = message("ab");

describe("the events the host sends the Rust projection", () => {
	it("sends a text delta of a held assistant message as the update alone", () => {
		const feed = new SlimFeed();
		const start = { type: "message_start", message: partial };
		expect(feed.next(start)).toBe(start);
		expect(feed.next(delta("text_delta", "c"))).toEqual({
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "c" },
		});
		expect(JSON.stringify(feed.next(delta("text_delta", "d", "abc")))).not.toContain("partial");
	});

	it("sends whole what the projection could not follow from the delta", () => {
		const feed = new SlimFeed();
		const first = delta("text_delta", "c");
		expect(feed.next(first)).toBe(first); // nothing held yet
		const start = delta("text_start", "");
		expect(feed.next(start)).toBe(start);
		const tool = delta("toolcall_delta", "{");
		expect(feed.next(tool)).toBe(tool);
		const end = { type: "message_end", message: partial };
		expect(feed.next(end)).toBe(end);
		const after = delta("text_delta", "e");
		expect(feed.next(after)).toBe(after); // the message ended: nothing held
	});

	it("sends whole a delta the message is ahead of, and follows again from the block's start", () => {
		const feed = new SlimFeed();
		feed.next({ type: "message_start", message: message("") });
		const start = delta("text_start", "", "xy"); // the message already holds two units the deltas have yet to bring
		expect(feed.next(start)).toBe(start);
		const ahead = delta("text_delta", "x", "xy");
		expect(feed.next(ahead)).toBe(ahead);
		const next = delta("text_delta", "y", "xyx");
		expect(feed.next(next)).toBe(next);
	});

	it("holds nothing for a message another role streams", () => {
		const feed = new SlimFeed();
		feed.next({ type: "message_start", message: { role: "user" } });
		const update = delta("text_delta", "x");
		expect(feed.next(update)).toBe(update);
	});

	it("counts unchanged argument parses without moving the last shown growth threshold", () => {
		const feed = new SlimFeed();
		const block = { type: "toolCall", id: "c", name: "write", arguments: { content: "" } };
		const source = { role: "assistant", content: [block] };
		const step = (n: number) => ({
			type: "message_update",
			message: source,
			assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, delta: "x".repeat(n) },
		});
		feed.next({ type: "message_start", message: source });
		block.arguments = { content: "x".repeat(8192) };
		expect(feed.next(step(8192))).toHaveProperty("message");
		expect(feed.next(step(2048))).not.toHaveProperty("message");
		block.arguments = { content: "x".repeat(10241) };
		expect(feed.next(step(1))).toHaveProperty("message");
		const end = { type: "message_end", message: source };
		expect(feed.next(end)).toBe(end);
		expect(feed.next(step(1))).toHaveProperty("message");
	});

	it("sends a tool call delta the projection would not show as the update alone, and the growth it would as a whole message", () => {
		const feed = new SlimFeed();
		const call = (size: number) => ({
			type: "message_update",
			message: { role: "assistant", content: [{ type: "toolCall", id: "c", name: "write", arguments: {} }] },
			assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, delta: "x".repeat(size) },
		});
		feed.next({ type: "message_start", message: { role: "assistant", content: [] } });
		// Up to 8 KiB every delta shows.
		const early = call(8192);
		expect(feed.next(early)).toBe(early);
		// Then the call must grow by 2 KiB (or an eighth) to show again.
		expect(feed.next(call(100))).toEqual({
			type: "message_update",
			assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, delta: "x".repeat(100) },
		});
		const grown = call(2000);
		expect(feed.next(grown)).toBe(grown);
	});
});
