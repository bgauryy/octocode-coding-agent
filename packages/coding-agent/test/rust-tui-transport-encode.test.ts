import type { TerminalHostFrame } from "@octocodeai/octocode-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApplicationFrame } from "../src/core/application/service/frames.ts";
import { frameLine } from "../src/modes/rust-tui/transport.ts";

afterEach(() => vi.restoreAllMocks());

const cursor = { sessionId: "s", epoch: "e", sequence: 4 };

describe("a frame's line to the terminal client", () => {
	it("reuses the JSON an application frame was encoded with, byte for byte", () => {
		const frame = createApplicationFrame(cursor, {
			type: "event",
			event: { type: "message.delta", messageId: "m1", delta: "Hello" },
		} as never);
		const expected = `${JSON.stringify(frame)}\n`;
		const stringify = vi.spyOn(JSON, "stringify");
		expect(frameLine(frame as TerminalHostFrame)).toBe(expected);
		expect(stringify).not.toHaveBeenCalled();
	});

	it("serializes any other frame", () => {
		const frame = { type: "ui.dismiss", id: "tui-1" } as TerminalHostFrame;
		expect(frameLine(frame)).toBe(`${JSON.stringify(frame)}\n`);
		// A copy of an application frame (a custom renderer drew it) is not the encoded one.
		const encoded = createApplicationFrame(cursor, {
			type: "event",
			event: { type: "message.delta", messageId: "m1", delta: "x" },
		} as never);
		const drawn = { ...encoded, at: 1 } as TerminalHostFrame;
		expect(frameLine(drawn)).toBe(`${JSON.stringify(drawn)}\n`);
	});
});
