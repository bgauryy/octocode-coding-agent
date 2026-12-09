// Per-delta cost of a streamed assistant message on the host: end to end through the Rust runtime with the faux
// provider, and the TypeScript side of the two host-port crossings each delta makes (the `model.stream` chunk to the
// runtime, the `message_update` event back).
//   MEASURE_BENCH=1 yarn vitest run test/application-delta-cost.bench.test.ts --disableConsoleIntercept
// `BENCH_KB` sets the message sizes (default 5,20,100); `BENCH_OUT` appends the result as one JSON line.
import { appendFileSync } from "node:fs";
import os from "node:os";
import { parseHostChunkPayload, parseHostRuntimeFrame } from "@octocodeai/octocode-contracts/host-ports";
import { afterEach, describe, expect, it } from "vitest";
import type { AssistantMessage, AssistantMessageEvent } from "@octocodeai/octocode-ai";
import { getApplicationPort } from "../src/core/application/index.ts";
import { ApplicationService } from "../src/core/application/service.ts";
import { SlimFeed } from "../src/core/application/service/slim-feed.ts";
import { loadRustCoreNapi } from "../src/core/rust-core/napi-bridge.ts";
import { createApplicationFrame } from "../src/core/application/service/frames.ts";
import { frameLine } from "../src/modes/rust-tui/transport.ts";
import { modelStreamChunk } from "../src/core/runtime-agent/turn-ports.ts";
import { createBridgeRuntime, fauxReply } from "./rust-tui-bridge-runtime.ts";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const sizes = (process.env.BENCH_KB ?? "5,20,100").split(",").map(Number);
/** One faux token is four characters: 16 characters a delta. */
const TOKEN_SIZE = 4;
const PIECE = TOKEN_SIZE * 4;
const text = (kb: number) =>
	"The quick brown fox jumps over the lazy dog. ".repeat(Math.ceil((kb * 1024) / 45)).slice(0, kb * 1024);

/** One prompt through the real session and Rust runtime, with one connected view encoding every frame. */
async function endToEnd(kb: number) {
	const env = await createBridgeRuntime({ pace: { tokensPerSecond: 0, tokenSize: TOKEN_SIZE } });
	cleanups.push(env.cleanup);
	const session = env.runtime.session;
	const connection = getApplicationPort(session).connect({ sessionId: session.sessionId, origin: "terminal" });
	let frames = 0;
	let bytes = 0;
	let resyncs = 0;
	const reading = (async () => {
		for await (const frame of connection) {
			frames++;
			if (frame.type === "resync") resyncs++;
			// The line the terminal client gets: deltas pass the renderers unchanged.
			bytes += frameLine(frame).length;
		}
	})();
	// A warm-up turn: module loading and the runtime's first run are not per-delta cost.
	env.faux.setResponses([fauxReply("warm up")]);
	await session.prompt("warm up");
	await session.waitForIdle();
	const body = text(kb);
	env.faux.setResponses([fauxReply(body)]);
	const [f0, b0] = [frames, bytes];
	const c0 = process.cpuUsage();
	const t0 = performance.now();
	await session.prompt("go");
	await session.waitForIdle();
	const wallMs = performance.now() - t0;
	const cpu = process.cpuUsage(c0);
	const last = session.messages.at(-1) as AssistantMessage;
	expect(last.content).toEqual([{ type: "text", text: body }]);
	connection.close?.();
	void reading.catch(() => undefined);
	const deltas = Math.ceil(body.length / PIECE);
	return {
		row: "end to end (faux → Rust runtime → session → view)",
		kb,
		deltas,
		wallMs: Math.round(wallMs),
		cpuMs: Math.round((cpu.user + cpu.system) / 1000),
		wallUsPerDelta: +((wallMs * 1000) / deltas).toFixed(1),
		cpuUsPerDelta: +((cpu.user + cpu.system) / deltas).toFixed(1),
		frames: frames - f0,
		resyncs,
		frameBytes: bytes - b0,
	};
}

/**
 * The TypeScript side of one delta's crossings, on the payloads the host builds: the chunk is checked and serialized,
 * and the event the runtime sends back for it (`stream.rs`: the delta event, and its `partial` when the chunk had one)
 * is parsed and checked. The Rust side comes on top and is in the end-to-end row.
 */
function crossings(kb: number) {
	const block = { type: "text" as const, text: "" };
	const partial = {
		role: "assistant",
		content: [block],
		api: "faux",
		provider: "faux",
		model: "faux-1",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 1,
	} as AssistantMessage;
	const body = text(kb);
	const deltas = Math.ceil(body.length / PIECE);
	let chunkBytes = 0;
	const t0 = process.hrtime.bigint();
	for (let i = 0; i < deltas; i++) {
		const delta = body.slice(i * PIECE, (i + 1) * PIECE);
		block.text += delta;
		const event = { type: "text_delta", contentIndex: 0, delta, partial } as AssistantMessageEvent;
		const chunk = modelStreamChunk(event);
		if (!parseHostChunkPayload("model.stream", chunk).ok) throw new Error("chunk");
		const out = JSON.stringify({ type: "host_chunk", callId: "c", payload: chunk });
		chunkBytes += out.length;
		const back = JSON.parse(out).payload.event;
		const line = JSON.stringify({
			type: "host_call",
			callId: "e",
			runId: "r",
			port: "event",
			payload: { event: { type: "message_update", assistantMessageEvent: back }, ack: true },
		});
		if (!parseHostRuntimeFrame(JSON.parse(line)).ok) throw new Error("frame");
	}
	const ns = Number(process.hrtime.bigint() - t0);
	return {
		row: "host-port crossings, TypeScript side",
		kb,
		deltas,
		usPerDelta: +(ns / deltas / 1000).toFixed(1),
		chunkBytesPerDelta: Math.round(chunkBytes / deltas),
	};
}

/** The terminal client's line for one delta frame: serialized again, against the frame's own encoding. */
function terminalLine() {
	const count = 20_000;
	const frames = Array.from({ length: count }, (_, sequence) =>
		createApplicationFrame({ sessionId: "bench", epoch: "e", sequence }, {
			type: "event",
			event: { type: "message.delta", messageId: "m", index: 0, delta: "The quick brown ", length: sequence * 16 },
		} as never),
	);
	const time = (line: (frame: (typeof frames)[number]) => string) => {
		const t0 = process.hrtime.bigint();
		let bytes = 0;
		for (const frame of frames) bytes += line(frame).length;
		return { us: +(Number(process.hrtime.bigint() - t0) / count / 1000).toFixed(2), bytes: Math.round(bytes / count) };
	};
	time(frameLine);
	const again = time((frame) => `${JSON.stringify(frame)}\n`);
	const reused = time(frameLine);
	return { row: "terminal line per delta frame", stringifyUs: again.us, reusedUs: reused.us, bytes: reused.bytes };
}

const PROJECTION_STREAM = { role: "assistant", stopReason: "stop", timestamp: 1 };

/** The session event a streamed text delta is, with the partial message the session holds (shared, growing). */
function deltaEvents(kb: number) {
	const body = text(kb);
	const block = { type: "text", text: "" };
	const partial = { ...PROJECTION_STREAM, content: [block] };
	const deltas = Math.ceil(body.length / PIECE);
	const events = (function* () {
		for (let i = 0; i < deltas; i++) {
			const delta = body.slice(i * PIECE, (i + 1) * PIECE);
			block.text += delta;
			yield {
				type: "message_update",
				message: partial,
				assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta, partial },
			};
		}
	})();
	const start = [
		{ type: "message_start", message: partial },
		{
			type: "message_update",
			message: partial,
			assistantMessageEvent: { type: "text_start", contentIndex: 0, partial },
		},
	];
	return { deltas, events, start };
}

/** TypeScript projection of one streamed message: events in, the encoded line a connected view writes out. */
function projectionTypeScript(kb: number) {
	let receive: ((event: unknown) => void) | undefined;
	const session = {
		sessionId: "bench",
		messages: [] as unknown[],
		isStreaming: false,
		subscribe(listener: typeof receive) {
			receive = listener;
			return () => void (receive = undefined);
		},
		featureHost: { getMessageRenderer: () => undefined },
	};
	const service = new ApplicationService(session as never);
	const connection = service.connect({ sessionId: "bench", origin: "terminal" } as never) as AsyncIterable<never>;
	const iterator = connection[Symbol.asyncIterator]();
	const { deltas, events, start } = deltaEvents(kb);
	for (const event of start) receive?.(event);
	return { deltas, events, receive: (event: unknown) => receive?.(event), iterator, service };
}

async function projectionTs(kb: number) {
	const { deltas, events, receive, iterator, service } = projectionTypeScript(kb);
	let bytes = 0;
	let pending = iterator.next();
	const drain = async () => {
		for (;;) {
			const next = await Promise.race([pending, new Promise<"empty">((done) => setImmediate(() => done("empty")))]);
			if (next === "empty" || next.done) return;
			bytes += frameLine(next.value).length;
			pending = iterator.next();
		}
	};
	await drain();
	const t0 = process.hrtime.bigint();
	for (const event of events) {
		receive(event);
		await drain();
	}
	const ns = Number(process.hrtime.bigint() - t0);
	service.dispose();
	return {
		row: "projection per delta, TypeScript (receive + encoded line)",
		kb,
		deltas,
		usPerDelta: +(ns / deltas / 1000).toFixed(1),
		bytesPerDelta: Math.round(bytes / deltas),
	};
}

/** Rust projection: the events as the host sends them (`SlimFeed`), stringified, received, frames counted. */
function projectionRust(kb: number) {
	const addon = loadRustCoreNapi();
	if (!addon?.ApplicationProjection) throw new Error("addon has no ApplicationProjection (yarn build:rust)");
	const projection = new addon.ApplicationProjection("bench", "epoch", false);
	projection.listen(false);
	projection.connect();
	const feed = new SlimFeed();
	const { deltas, events, start } = deltaEvents(kb);
	for (const event of start) projection.receive(JSON.stringify(feed.next(event)));
	let bytes = 0;
	const t0 = process.hrtime.bigint();
	for (const event of events) {
		const step = projection.receive(JSON.stringify(feed.next(event)));
		for (const frame of step.frames) bytes += frame.line.length + 1;
	}
	const ns = Number(process.hrtime.bigint() - t0);
	return {
		row: "projection per delta, Rust (feed + stringify + receive + frames)",
		kb,
		deltas,
		usPerDelta: +(ns / deltas / 1000).toFixed(1),
		bytesPerDelta: Math.round(bytes / deltas),
	};
}

describe("delta frames of a streamed message", () => {
	it("joins the deltas of a window into frames, without a resync", async () => {
		const row = await endToEnd(20);
		expect(row.frames).toBeLessThanOrEqual(row.deltas / 2);
		expect(row.resyncs).toBe(0);
	}, 60_000);
});

describe.skipIf(!process.env.MEASURE_BENCH)("per-delta cost of a streamed message", () => {
	it("reports end-to-end and crossing cost by message size", async () => {
		const rows: object[] = [];
		for (const kb of sizes) crossings(kb); // warm-up
		for (const kb of sizes) rows.push(crossings(kb));
		rows.push(terminalLine());
		if (process.env.BENCH_PROJECTION) {
			for (const kb of sizes) await projectionTs(kb); // warm-up
			for (const kb of sizes) rows.push(await projectionTs(kb));
			for (const kb of sizes) projectionRust(kb); // warm-up
			for (const kb of sizes) rows.push(projectionRust(kb));
			if (process.env.BENCH_PROJECTION === "only") return console.log(JSON.stringify(rows, null, 1));
		}
		for (const kb of sizes) rows.push(await endToEnd(kb));
		const result = { node: process.version, load1: +os.loadavg()[0].toFixed(1), cpus: os.cpus().length, rows };
		console.log(JSON.stringify(result, null, 1));
		if (process.env.BENCH_OUT)
			appendFileSync(process.env.BENCH_OUT, `${JSON.stringify({ label: process.env.BENCH_LABEL, ...result })}\n`);
	}, 600_000);
});
