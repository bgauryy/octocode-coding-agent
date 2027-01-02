import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ApplicationEvent } from "@octocodeai/octocode-contracts";
import type { AgentSessionEvent } from "../src/core/agent-session.ts";
import { ApplicationAssets } from "../src/core/application/assets.ts";
import { normalizeApplicationMessage } from "../src/core/application/normalize.ts";
import { createApplicationState } from "../src/core/application/state.ts";
import { ApplicationTranscript } from "../src/core/application/transcript.ts";
import { TranscriptStream } from "../src/core/application/transcript-stream.ts";

type Block = { type: string; text?: string; thinking?: string; annotations?: object[] };

/** A provider's partial message, extended in place, with each piece reported as pi-ai providers report it. */
function provider(transcript: ApplicationTranscript, published: ApplicationEvent[]) {
	const partial = { role: "assistant", content: [] as Block[], stopReason: "stop", usage: { output: 0 } };
	const send = (event: object) =>
		transcript.message(event as Extract<AgentSessionEvent, { type: "message_update" }>, (out) => {
			published.push(out);
		});
	const update = (assistantMessageEvent: object) =>
		send({ type: "message_update", message: partial, assistantMessageEvent: { ...assistantMessageEvent, partial } });
	return {
		partial,
		start: () => send({ type: "message_start", message: partial }),
		open(type: "text" | "thinking") {
			partial.content.push(type === "text" ? { type, text: "" } : { type, thinking: "" });
			update({ type: `${type}_start`, contentIndex: partial.content.length - 1 });
		},
		delta(index: number, delta: string) {
			const block = partial.content[index];
			if (block.type === "text") block.text += delta;
			else block.thinking += delta;
			partial.usage = { output: partial.usage.output + 1 };
			update({ type: `${block.type}_delta`, contentIndex: index, delta });
		},
		annotate(index: number) {
			(partial.content[index].annotations ??= []).push({ type: "url_citation", url: "https://example.com" });
			update({ type: "content_update", contentIndex: index });
		},
	};
}

describe("transcript streaming", () => {
	it("extends streamed blocks per token exactly as normalizing the whole partial message would", () => {
		const transcript = new ApplicationTranscript(createApplicationState("s"));
		const published: ApplicationEvent[] = [];
		const p = provider(transcript, published);
		const puts = vi.spyOn(transcript.assets, "put");
		p.start();
		p.open("thinking");
		p.open("text");
		const id = published[0].type === "message.started" ? published[0].message.id : "";
		// Each block passes the preview size; pieces include a surrogate pair split across deltas.
		const pieces = Array.from({ length: 3000 }, (_, i) => (i === 700 ? ["\uD83D", "\uDE00 "] : [`w${i} `])).flat();
		for (const [i, piece] of pieces.entries()) {
			p.delta(i % 3 === 0 ? 0 : 1, piece);
			if (i === 900) p.annotate(1);
			const shown = transcript.messages.get(id)!;
			const expected = normalizeApplicationMessage(
				{ ...p.partial, stopReason: "pending" },
				id,
				new ApplicationAssets({ memory: true }),
			);
			expect(shown).toEqual({ ...expected, complete: false, status: "streaming", order: shown.order });
			const last = published.at(-1)!;
			expect(last.type === "message.delta" && last.content).toEqual(expected.content);
		}
		for (const [index, block] of transcript.messages.get(id)!.content!.entries()) {
			const raw = p.partial.content[index];
			expect(block.type === "text" || block.type === "thinking" ? block.full : undefined).toBeDefined();
			if (block.type === "text" || block.type === "thinking")
				expect(transcript.assets.get(block.full!.id)?.data).toBe(raw.text ?? raw.thinking);
		}
		// Whole-text assets are written whole only when a block first needs one or a delta splits a character.
		expect(puts.mock.calls.filter(([, mime]) => mime === "text/plain").length).toBeLessThan(10);
	});

	it("keeps an earlier streamed snapshot unchanged by later deltas (structural sharing is immutable)", () => {
		const transcript = new ApplicationTranscript(createApplicationState("s"));
		const published: ApplicationEvent[] = [];
		const p = provider(transcript, published);
		p.start();
		p.open("thinking");
		p.open("text");
		const id = published[0].type === "message.started" ? published[0].message.id : "";
		const pieces = Array.from({ length: 2000 }, (_, i) => `w${i} `);
		for (const [i, piece] of pieces.entries()) p.delta(i % 3 === 0 ? 0 : 1, piece);
		// Retain the whole displayed snapshot and its content array at this point.
		const early = transcript.messages.get(id)!;
		const earlyContent = early.content;
		const earlyExpected = normalizeApplicationMessage(
			{ ...p.partial, stopReason: "pending" },
			id,
			new ApplicationAssets({ memory: true }),
		);
		const frozen = structuredClone(early);
		// Many more deltas on the same blocks; only the changed block's tail should differ in the live message.
		for (const i of pieces.keys()) p.delta(i % 3 === 0 ? 0 : 1, `x${i} `);
		const live = transcript.messages.get(id)!;
		expect(live).not.toBe(early);
		expect(live.content).not.toBe(earlyContent);
		// The retained snapshot is byte-for-byte what it was before the later deltas: structural sharing built new
		// objects and never mutated the earlier message in place.
		expect(early).toEqual(frozen);
		expect(early).toEqual({ ...earlyExpected, complete: false, status: "streaming", order: early.order });
	});

	it("streams >60 KB multi-block assistant messages via extend() with zero disk writes during message_update", () => {
		const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "transcript-stream-60kb-"));
		const transcript = new ApplicationTranscript(createApplicationState("s"), () => ({
			sessionManager: undefined as never,
		}));
		// Point the transcript's asset spill directory at tempRoot so any premature writeFileSync creates a temp dir.
		Object.assign(transcript, { assets: new ApplicationAssets({ tempDir: () => tempRoot }) });
		Object.assign(transcript, { stream: new TranscriptStream(transcript.assets) });
		try {
			const published: ApplicationEvent[] = [];
			const p = provider(transcript, published);
			const extendSpy = vi.spyOn(TranscriptStream.prototype, "extend");
			const normalizeSpy = vi.spyOn(transcript, "normalize");

			p.start();
			// Open 18 blocks of 5 KB each (90 KB raw, >60 KB even after 4 KB block previews) to cross MESSAGE_CHARS.
			for (let blockIndex = 0; blockIndex < 18; blockIndex++) {
				p.open(blockIndex % 2 === 0 ? "thinking" : "text");
				normalizeSpy.mockClear();
				extendSpy.mockClear();
				for (let chunk = 0; chunk < 50; chunk++) {
					p.delta(blockIndex, `chunk-${blockIndex}-${chunk}-${"x".repeat(85)} `);
				}
				// Every single delta in the block must succeed via TranscriptStream.extend() with zero whole normalizes.
				expect(normalizeSpy).not.toHaveBeenCalled();
				expect(extendSpy.mock.results.every((r) => r.value !== undefined)).toBe(true);
				// Zero asset spill directories or files written synchronously during message_update!
				expect(fs.readdirSync(tempRoot)).toEqual([]);
			}

			const id = published[0].type === "message.started" ? published[0].message.id : "";
			const midStream = transcript.messages.get(id)!;
			expect(midStream.full).toBeUndefined();
			expect(midStream.status).toBe("streaming");

			// Settle the message: whole-message ${id}:full materializes once on message_end.
			transcript.message({ type: "message_end", message: p.partial } as never, (out) => {
				published.push(out);
			});
			const settled = transcript.messages.get(id)!;
			expect(settled.complete).toBe(true);
			expect(settled.text).toBe("[Full message available]");
			expect(settled.full).toBeDefined();
			expect(fs.readdirSync(tempRoot).length).toBeGreaterThan(0);
		} finally {
			transcript.clear();
			fs.rmSync(tempRoot, { recursive: true, force: true });
			vi.restoreAllMocks();
		}
	});

	it("projects narration-channel thinking blocks as text while streaming and after completion without altering wire history", () => {
		const thinkingSig = Buffer.from(
			"\x08\x04\x12\x18\x0a\x10\x08$\x18\x028\x01B\x08thinking\x12\x04abcd",
			"latin1",
		).toString("base64");
		const narrationSig = Buffer.from(
			"\x08\x04\x12\x19\x0a\x11\x08$\x18\x028\x01B\x09narration\x12\x04efgh",
			"latin1",
		).toString("base64");
		const transcript = new ApplicationTranscript(createApplicationState("s"));
		const published: ApplicationEvent[] = [];
		const p = provider(transcript, published);

		p.start();
		p.open("thinking");
		p.delta(0, "Internal reasoning step.");
		(p.partial.content[0] as Record<string, unknown>).thinkingSignature = thinkingSig;
		transcript.message(
			{
				type: "message_update",
				message: p.partial,
				assistantMessageEvent: { type: "thinking_end", contentIndex: 0, partial: p.partial },
			} as never,
			(out: ApplicationEvent) => {
				published.push(out);
			},
		);

		// Second thinking block opens before its own signature arrives: immediately projected & streamed as text.
		p.open("thinking");
		p.delta(1, "20.4.0 is published ");
		p.delta(1, "to npm as latest.");
		const id = published[0].type === "message.started" ? published[0].message.id : "";
		const streamingMsg = transcript.messages.get(id)!;
		expect(streamingMsg.content?.map((b) => b.type)).toEqual(["thinking", "text"]);
		expect(streamingMsg.content?.[1]).toMatchObject({ type: "text", text: "20.4.0 is published to npm as latest." });
		const lastDelta = published.findLast((e) => e.type === "message.delta");
		expect(lastDelta).toMatchObject({ type: "message.delta", delta: "to npm as latest." });

		// Settle with B\x09narration signature; raw wire block stays type="thinking".
		(p.partial.content[1] as Record<string, unknown>).thinkingSignature = narrationSig;
		transcript.message({ type: "message_end", message: p.partial } as never, (out: ApplicationEvent) => {
			published.push(out);
		});
		const settled = transcript.messages.get(id)!;
		expect(settled.content?.map((b) => b.type)).toEqual(["thinking", "text"]);
		expect(settled.content?.[1]).toMatchObject({ type: "text", text: "20.4.0 is published to npm as latest." });
		expect(p.partial.content[1].type).toBe("thinking");
	});
});
