import { Duplex, PassThrough } from "node:stream";
import { TERMINAL_BRIDGE_PROTOCOL_VERSION, TERMINAL_CLIENT_NAME } from "@octocodeai/octocode-contracts";
import { describe, expect, it, vi } from "vitest";
import { adoptClient } from "../src/modes/rust-tui/transport.ts";

/**
 * The moment a real client cannot be made to hit on demand: the channel is already destroyed, and its close has not
 * been delivered yet, when a line the host must refuse is read. The channel here is one the test holds.
 */

describe("the terminal client transport while its channel goes away", () => {
	it("drops the refusal of an unreadable line when the channel is destroyed before its close is seen", async () => {
		const written: string[] = [];
		const channel = new Duplex({
			read() {},
			write(chunk, _encoding, done) {
				written.push(String(chunk));
				done();
			},
		});
		const client = adoptClient({ channel });
		channel.push(
			`${JSON.stringify({
				type: "hello",
				protocol: TERMINAL_BRIDGE_PROTOCOL_VERSION,
				client: TERMINAL_CLIENT_NAME,
			})}\n`,
		);
		await client.hello;

		// While the channel is open, a line that is no frame is answered.
		channel.push("not a frame\n");
		await vi.waitFor(() => expect(written.join("")).toContain("cannot read"));

		// Destroyed, with the close still to be delivered: a line already read is handled in between.
		channel.destroy();
		expect(client.closed).toBe(false);
		expect(() => channel.emit("data", "also not a frame\n")).not.toThrow();

		await vi.waitFor(() => expect(client.closed).toBe(true));
		expect(written).toHaveLength(1);
	});
});

it("drains a clean EOF across multiple frame budgets including an unterminated last line", async () => {
	const channel = new PassThrough();
	const client = adoptClient({ channel });
	const hello = { type: "hello", protocol: TERMINAL_BRIDGE_PROTOCOL_VERSION, client: TERMINAL_CLIENT_NAME };
	const burst = Array.from({ length: 2048 }, (_, i) => ({ type: "resync", reason: `r${i}` }));
	channel.end([hello, ...burst].map((item) => JSON.stringify(item)).join("\n"));
	await client.hello;
	await new Promise<void>((resolve) => setImmediate(resolve));
	const frames = [];
	for await (const frame of client.frames) frames.push(frame);
	expect(frames).toEqual(burst);
	await client.exited;
});
