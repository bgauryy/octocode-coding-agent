import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TerminalClientFrame, TerminalHostFrame } from "@octocodeai/octocode-contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnClient, TransportClosedError } from "../src/modes/rust-tui/transport.ts";

/**
 * A scripted fd-3 peer standing in for the Rust client: it speaks NDJSON on the fd named by `--ipc-fd`, reports what
 * it found there, echoes each host frame back as `resync{reason: "got:<type>"}`, and leaves on `notify{sequence:"bye"}`.
 */
const PEER = `#!${process.execPath}
import fs from "node:fs";
import net from "node:net";
const [flag, fdText, mode] = process.argv.slice(2);
const fd = Number(fdText);
const socket = new net.Socket({ fd, readable: true, writable: true });
const send = (frame) => socket.write(JSON.stringify(frame) + "\\n");
const hello = { type: "hello", protocol: 2, client: "octocode-tui" };
if (mode === "mismatch") send({ ...hello, protocol: 1 });
else if (mode === "not-hello") send({ type: "resync", reason: "early" });
else if (mode !== "silent") {
	send(hello);
	send({ type: "resync", reason: JSON.stringify({ flag, fd, socket: fs.fstatSync(fd).isSocket() }) });
}
if (mode === "slow") {
	// Not reading until the test says so: the host's sends back up behind the socket. A paused socket and a signal
	// handler keep no process alive, so a timer does until then.
	socket.pause();
	const alive = setInterval(() => {}, 60_000);
	process.once("SIGUSR2", () => {
		clearInterval(alive);
		socket.resume();
	});
	send({ type: "resync", reason: "pid:" + process.pid });
}
let buffer = "";
let answers = 0;
socket.setEncoding("utf8");
socket.on("data", (chunk) => {
	buffer += chunk;
	let newline;
	while ((newline = buffer.indexOf("\\n")) !== -1) {
		const line = buffer.slice(0, newline);
		buffer = buffer.slice(newline + 1);
		const frame = JSON.parse(line);
		send({ type: "resync", reason: line.length < 1000 ? "got:" + line : "got:" + frame.type + ":" + line.length });
		if (frame.type === "notify" && frame.sequence === "bye") {
			// Two bad frames; leave once the host has answered both.
			answers = 2;
			send({ type: "frobnicate", id: "tui-9" });
			send({ type: "focus", focused: "yes" });
		} else if (answers > 0 && --answers === 0) {
			send({ type: "focus", focused: true });
			socket.end(() => process.exit(0));
		}
	}
});
`;

let dir: string;
let peer: string;
beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "rust-tui-transport-"));
	peer = join(dir, "peer.mjs");
	writeFileSync(peer, PEER);
	chmodSync(peer, 0o755);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const reasons = (frames: TerminalClientFrame[]) =>
	frames.map((frame) => (frame.type === "resync" ? frame.reason : frame.type));

describe("terminal client transport", () => {
	it("greets, carries frames both ways over fd 3 and ends when the client leaves", async () => {
		const client = spawnClient(peer, ["echo"]);
		const hello = await client.hello;
		expect(hello).toMatchObject({ type: "hello", protocol: 2, client: "octocode-tui" });

		const frames: TerminalClientFrame[] = [];
		const reading = (async () => {
			for await (const frame of client.frames) frames.push(frame);
		})();
		await client.send({ type: "ui.dismiss", id: "u1" });
		await client.send({ type: "notify", sequence: "bye" });
		expect(await client.exited).toBe(0);
		await reading;

		const seen = reasons(frames);
		// The channel is the inherited fd 3, a socket: no path, nothing to connect to.
		expect(JSON.parse(seen[0] ?? "{}")).toEqual({ flag: "--ipc-fd", fd: 3, socket: true });
		const got = seen.filter((reason) => reason.startsWith("got:")).map((reason) => JSON.parse(reason.slice(4)));
		expect(got.slice(0, 2)).toEqual([
			{ type: "ui.dismiss", id: "u1" },
			{ type: "notify", sequence: "bye" },
		]);
		// The bad frames were answered on the channel, not yielded: an id gets a response, none an error notice.
		expect(got[2]).toEqual({ type: "response", id: "tui-9", ok: false, error: "Unknown frame type frobnicate" });
		expect(got[3]).toMatchObject({
			type: "ui.request",
			request: { method: "notify", notifyType: "error", message: expect.stringContaining('"focus"') },
		});
		expect(frames.at(-1)).toEqual({ type: "focus", focused: true });
		expect(client.closed).toBe(true);
		expect(() => client.send({ type: "ui.dismiss", id: "u2" })).toThrow(TransportClosedError);
	});

	it("refuses a client of another protocol and kills it", async () => {
		const client = spawnClient(peer, ["mismatch"]);
		await expect(client.hello).rejects.toThrow(/protocol 1; this host speaks 2/);
		expect(await client.exited).toBeNull();
		expect(client.closed).toBe(true);
	});

	it("fails the handshake when the first frame is not hello", async () => {
		const client = spawnClient(peer, ["not-hello"]);
		await expect(client.hello).rejects.toThrow(/first frame is resync/);
		await client.exited;
	});

	it("fails the handshake when no hello arrives in time", async () => {
		const client = spawnClient(peer, ["silent"], { helloDeadlineMs: 300 });
		await expect(client.hello).rejects.toThrow(/no hello within 300 ms/);
		expect(await client.exited).toBeNull();
	});

	it("reports a binary that cannot start", async () => {
		const client = spawnClient(join(dir, "missing-binary"), []);
		await expect(client.hello).rejects.toThrow(/ENOENT/);
		expect(await client.exited).toBeNull();
		const frames = client.frames[Symbol.asyncIterator]();
		await expect(frames.next()).rejects.toThrow(/ENOENT/);
	});

	it("holds a sender while the client is not reading, and releases it when it reads", async () => {
		const client = spawnClient(peer, ["slow"]);
		await client.hello;
		const iterator = client.frames[Symbol.asyncIterator]();
		// The peer says which process it is once it stopped reading; it reads again on SIGUSR2.
		let pid: number | undefined;
		while (pid === undefined) {
			const next = await iterator.next();
			if (next.done) throw new Error("The peer left before saying its pid");
			const reason = next.value.type === "resync" ? next.value.reason : "";
			if (reason.startsWith("pid:")) pid = Number(reason.slice(4));
		}
		const frames: TerminalClientFrame[] = [];
		const reading = (async () => {
			for (let next = await iterator.next(); !next.done; next = await iterator.next()) frames.push(next.value);
		})();
		const big: TerminalHostFrame = { type: "notify", sequence: "x".repeat(4 * 1024 * 1024) };
		let released = false;
		const sent = client.send(big).then(() => {
			released = true;
		});
		// Nothing reads the socket until the signal, so the send stays held however many turns the loop takes.
		for (let turn = 0; turn < 3; turn++) await new Promise((resolve) => setImmediate(resolve));
		expect(released).toBe(false);
		process.kill(pid, "SIGUSR2");
		await sent;
		await client.send({ type: "notify", sequence: "bye" });
		expect(await client.exited).toBe(0);
		await reading;
		expect(reasons(frames)).toContain(`got:notify:${JSON.stringify(big).length}`);
	});

	it("has one consumer and stops on kill", async () => {
		const client = spawnClient(peer, ["echo"]);
		await client.hello;
		const iterator = client.frames[Symbol.asyncIterator]();
		expect(() => client.frames[Symbol.asyncIterator]()).toThrow(/one consumer/);
		client.kill();
		expect(client.closed).toBe(true);
		expect(await client.exited).toBeNull();
		// Frames that arrived before the kill are dropped with the channel; the iteration ends.
		let next = await iterator.next();
		while (!next.done) next = await iterator.next();
		expect(next.done).toBe(true);
		client.kill();
	});
});
