import { Duplex } from "node:stream";
import type { TerminalHostFrame } from "@octocodeai/octocode-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApplicationFrame } from "../src/core/application/service/frames.ts";
import { BridgeFooter } from "../src/modes/rust-tui/footer.ts";
import { adoptClient, frameLine } from "../src/modes/rust-tui/transport.ts";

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

	it("deduplicates identical HostFooterFrame payloads and writes pre-encoded JSON without re-stringifying", () => {
		const published: TerminalHostFrame[] = [];
		const footer = new BridgeFooter("/work/app", (frame) => published.push(frame));
		try {
			const base = {
				usage: { input: 10, cacheRead: 0, output: 5, cost: 0.01, unpriced: false },
				model: "faux-1",
				running: true,
				activity: "Working",
			};
			footer.setState(base);
			expect(published).toHaveLength(1);
			// Changing only host-owned stripped fields produces identical wire JSON and is dropped.
			footer.setState({ ...base, running: false, activity: "Idle", activitySince: 999 });
			expect(published).toHaveLength(1);
			const stringify = vi.spyOn(JSON, "stringify");
			const line = frameLine(published[0]);
			expect(stringify).not.toHaveBeenCalled();
			expect(JSON.parse(line)).toMatchObject({ type: "host.footer", state: { model: "faux-1" } });
		} finally {
			footer.dispose();
		}
	});

	it("replaces queued latest-wins frames of the same slot while the output channel drains", async () => {
		const written: string[] = [];
		let hold = true;
		let heldCallback: ((error?: Error | null) => void) | undefined;
		const channel = new Duplex({
			writableHighWaterMark: 1,
			read() {},
			write(chunk: Buffer, _encoding, callback) {
				written.push(chunk.toString("utf8"));
				if (hold) {
					heldCallback = callback;
					return;
				}
				callback();
			},
		});
		const client = adoptClient({ channel });
		channel.push(`${JSON.stringify({ type: "hello", protocol: 2, client: "octocode-tui" })}\n`);
		await client.hello;

		const firstWrite = client.send({ type: "host.tick" });
		void client.send({ type: "host.queue", items: [], compacting: false });
		void client.send({ type: "host.queue", items: [], compacting: true });
		void client.send({
			type: "ui.request",
			request: { type: "extension_ui_request", id: "w1", method: "setWidget", widgetKey: "team", widgetLines: ["v1"] },
		});
		void client.send({
			type: "ui.request",
			request: { type: "extension_ui_request", id: "w2", method: "setWidget", widgetKey: "team", widgetLines: ["v2"] },
		});
		void client.send({
			type: "ui.request",
			request: { type: "extension_ui_request", id: "m1", method: "setWorkingMessage", message: "old" },
		});
		const lastWrite = client.send({
			type: "ui.request",
			request: { type: "extension_ui_request", id: "m2", method: "setWorkingMessage", message: "latest" },
		});

		hold = false;
		heldCallback?.();
		await Promise.all([firstWrite, lastWrite]);
		client.kill();

		const frames = written
			.join("")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as TerminalHostFrame);
		expect(frames).toEqual([
			{ type: "host.tick" },
			{ type: "host.queue", items: [], compacting: true },
			{
				type: "ui.request",
				request: {
					type: "extension_ui_request",
					id: "w2",
					method: "setWidget",
					widgetKey: "team",
					widgetLines: ["v2"],
				},
			},
			{
				type: "ui.request",
				request: { type: "extension_ui_request", id: "m2", method: "setWorkingMessage", message: "latest" },
			},
		]);
	});
});
