import type * as ChildProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { Duplex } from "node:stream";
import { TERMINAL_BRIDGE_PROTOCOL_VERSION, TERMINAL_CLIENT_NAME } from "@octocodeai/octocode-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { spawnClient } from "../src/modes/rust-tui/transport.ts";

/**
 * The moment a real client cannot be made to hit on demand: the channel is already destroyed, and its close has not
 * been delivered yet, when a line the host must refuse is read. The child here is a stand-in whose fd 3 the test holds.
 */

const spawned = vi.hoisted(() => ({ child: undefined as unknown }));
vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof ChildProcess>()),
	spawn: () => spawned.child,
}));

afterEach(() => {
	spawned.child = undefined;
});

/** A child that never exits on its own, with `channel` as its fd 3. */
function childWith(channel: Duplex) {
	return Object.assign(new EventEmitter(), {
		stdio: [null, null, null, channel],
		exitCode: null,
		signalCode: null,
		pid: 4242,
		kill: () => true,
	});
}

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
		spawned.child = childWith(channel);
		const client = spawnClient("octocode-tui", []);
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
