import { Duplex } from "node:stream";
import { describe, expect, it } from "vitest";
import { TERMINAL_BRIDGE_PROTOCOL_VERSION, TERMINAL_CLIENT_NAME } from "@octocodeai/octocode-contracts";
import { adoptClient, MAX_CLIENT_LINE_CHARS, TransportClosedError } from "../src/modes/rust-tui/transport.ts";

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("terminal input pressure", () => {
	it("leaves excess input in the stream until its consumer catches up, then delivers every frame in order", async () => {
		const channel = new Duplex({
			read() {},
			write(_chunk, _encoding, done) {
				done();
			},
		});
		const client = adoptClient({ channel });
		try {
			channel.push(
				`${JSON.stringify({ type: "hello", protocol: TERMINAL_BRIDGE_PROTOCOL_VERSION, client: TERMINAL_CLIENT_NAME })}\n`,
			);
			await client.hello;
			const count = 2_000;
			for (let start = 0; start < count; start += 50) {
				channel.push(
					Array.from(
						{ length: 50 },
						(_, offset) => JSON.stringify({ type: "resync", reason: `${start + offset}:${"x".repeat(1024)}` }) + "\n",
					).join(""),
				);
				await turn();
			}
			expect(channel.readableLength).toBeGreaterThan(0);
			const frames = client.frames[Symbol.asyncIterator]();
			for (let index = 0; index < count; index++) {
				const next = await frames.next();
				expect(next.done).toBe(false);
				expect(next.value).toMatchObject({ type: "resync", reason: `${index}:${"x".repeat(1024)}` });
			}
		} finally {
			client.kill();
			await client.exited;
		}
	});

	it("ends a consumer and releases paused input when killed", async () => {
		const channel = new Duplex({
			read() {},
			write(_chunk, _encoding, done) {
				done();
			},
		});
		const client = adoptClient({ channel });
		channel.push(
			`${JSON.stringify({ type: "hello", protocol: TERMINAL_BRIDGE_PROTOCOL_VERSION, client: TERMINAL_CLIENT_NAME })}\n`,
		);
		await client.hello;
		const frames = client.frames[Symbol.asyncIterator]();
		const next = frames.next();
		client.kill();
		expect(await next).toEqual({ value: undefined, done: true });
		await client.exited;
		expect(channel.destroyed).toBe(true);
	});

	it("delivers the tail of a full queue and a final line without a newline before EOF", async () => {
		const channel = new Duplex({
			read() {},
			write(_chunk, _encoding, done) {
				done();
			},
		});
		const client = adoptClient({ channel });
		channel.push(
			`${JSON.stringify({ type: "hello", protocol: TERMINAL_BRIDGE_PROTOCOL_VERSION, client: TERMINAL_CLIENT_NAME })}\n`,
		);
		await client.hello;
		channel.push(
			Array.from({ length: 1000 }, (_, index) => JSON.stringify({ type: "resync", reason: String(index) })).join("\n"),
		);
		channel.push(null);
		const reasons: string[] = [];
		for await (const frame of client.frames) if (frame.type === "resync") reasons.push(frame.reason);
		expect(reasons).toEqual(Array.from({ length: 1000 }, (_, index) => String(index)));
		expect(client.closed).toBe(true);
	});

	it("fails an oversized line and settles a pending read", async () => {
		const channel = new Duplex({
			read() {},
			write(_chunk, _encoding, done) {
				done();
			},
		});
		const client = adoptClient({ channel });
		channel.push(
			`${JSON.stringify({ type: "hello", protocol: TERMINAL_BRIDGE_PROTOCOL_VERSION, client: TERMINAL_CLIENT_NAME })}\n`,
		);
		await client.hello;
		const next = client.frames[Symbol.asyncIterator]().next();
		const failed = expect(next).rejects.toThrow(/exceeds/);
		channel.push("x".repeat(MAX_CLIENT_LINE_CHARS + 1));
		await failed;
		await client.exited;
		expect(channel.destroyed).toBe(true);
	});

	it("shares a single drain while the peer stops reading and releases it on close", async () => {
		const channel = new Duplex({ writableHighWaterMark: 1, read() {}, write() {} });
		const client = adoptClient({ channel });
		channel.push(
			`${JSON.stringify({ type: "hello", protocol: TERMINAL_BRIDGE_PROTOCOL_VERSION, client: TERMINAL_CLIENT_NAME })}\n`,
		);
		await client.hello;
		const sends = Array.from({ length: 1000 }, () => client.send({ type: "notify", sequence: "notice" }));
		expect(new Set(sends).size).toBe(1);
		expect(channel.listenerCount("drain")).toBe(1);
		client.kill();
		await Promise.all(sends);
		expect(channel.listenerCount("drain")).toBe(0);
	});

	it("disconnects a peer whose unread output exceeds the bound", async () => {
		const channel = new Duplex({ writableHighWaterMark: 1, read() {}, write() {} });
		const client = adoptClient({ channel });
		channel.push(
			`${JSON.stringify({ type: "hello", protocol: TERMINAL_BRIDGE_PROTOCOL_VERSION, client: TERMINAL_CLIENT_NAME })}\n`,
		);
		await client.hello;
		const frame = { type: "notify" as const, sequence: "x".repeat(1024 * 1024) };
		const sends: Promise<void>[] = [];
		try {
			expect(() => {
				for (let index = 0; index < 70; index++) sends.push(client.send(frame));
			}).toThrow(TransportClosedError);
			expect(client.closed).toBe(true);
			await Promise.all(sends);
		} finally {
			client.kill();
		}
	});

	it("rejects a single oversized output before retaining it in an empty stream", async () => {
		const channel = new Duplex({ read() {}, write() {} });
		const client = adoptClient({ channel });
		try {
			expect(() => client.send({ type: "notify", sequence: "x".repeat(64 * 1024 * 1024) })).toThrow(
				TransportClosedError,
			);
			expect(channel.writableLength).toBe(0);
			expect(client.closed).toBe(true);
			await client.exited;
		} finally {
			client.kill();
		}
	});
});
