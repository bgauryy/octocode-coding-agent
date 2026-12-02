/**
 * Writes the host port fixtures the Rust mirror reads (`crates/octocode-core-contracts/fixtures/host/`, one file per
 * frame kind and port: `<kind>.<port>.ndjson`, `.` in the port written `-`) and checks every line against the schemas.
 * With `OCTOCODE_TEST_UPDATE_WIRE_FIXTURES=1` the files are written (the `TEST_` prefix survives `setup-env.ts`);
 * otherwise a file that differs fails.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	HOST_PORT_NAMES,
	type HostPortName,
	parseHostChunkPayload,
	parseHostReplyFrame,
	parseHostReplyPayload,
	parseHostRuntimeFrame,
} from "../src/host-ports.ts";

const DIR = join(dirname(fileURLToPath(import.meta.url)), "../../../crates/octocode-core-contracts/fixtures/host");
const UPDATE = process.env.OCTOCODE_TEST_UPDATE_WIRE_FIXTURES === "1";

const call = (callId: string, port: string, payload: unknown) => ({
	type: "host_call",
	callId,
	runId: "run-7f3a",
	port,
	payload,
});
const chunk = (callId: string, payload: unknown) => ({ type: "host_chunk", callId, payload });
const reply = (callId: string, payload: unknown) => ({ type: "host_reply", callId, ok: true, payload });

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==";
const usage = { input: 1200, output: 85, cacheRead: 1000, cacheWrite: 0, totalTokens: 2285 };

/** file -> lines; the kind is the file's first segment, the port the second (`-` for `.`). */
const FIXTURES: Record<string, unknown[]> = {
	"call.echo": [call("c-1", "echo", { ping: [1, 2, 3] }), call("c-2", "echo", null)],
	"call.tool-execute": [
		call("c-3", "tool.execute", { toolCallId: "toolu_01", name: "read", input: { path: "src/main.rs" } }),
		call("c-4", "tool.execute", { toolCallId: "toolu_02", name: "bash", input: { command: "ls" }, early: true }),
	],
	"call.gate-ask": [
		call("c-5", "gate.ask", {
			toolCallId: "toolu_03",
			name: "bash",
			input: { command: "git push --force" },
			kind: "dialog",
			reason: "force push needs approval",
		}),
		call("c-6", "gate.ask", { toolCallId: "toolu_04", name: "write", input: { path: "a.txt" }, kind: "hook" }),
	],
	"call.model-stream": [
		call("c-7", "model.stream", {
			model: { provider: "anthropic", id: "claude-sonnet-4-5", api: "anthropic-messages" },
			systemPrompt: "You are a research agent.",
			messages: [
				{ role: "user", content: "Where is the loop?", timestamp: 1764590400000 },
				{
					role: "assistant",
					content: [{ type: "thinking", thinking: "look", thinkingSignature: "sig==" }],
					provider: "anthropic",
				},
			],
			tools: [
				{ name: "read", description: "Read a file", parameters: { type: "object" }, readOnlyHint: true },
				{
					name: "bash",
					description: "Run a command",
					parameters: { type: "object", properties: {} },
					readOnlyHint: false,
				},
			],
			options: {
				thinking: "high",
				maxTokens: 8192,
				promptCacheKey: "run-7f3a",
				cacheRetention: "short",
				toolChoice: "auto",
			},
		}),
	],
	"call.session-mirror": [
		call("c-8", "session.mirror", { sessionFile: "/tmp/scratch/session/2026_researcher-01.jsonl" }),
	],
	cancel: [{ type: "host_cancel", callId: "c-4" }],
	"chunk.echo": [chunk("c-1", "tick"), chunk("c-1", { n: 2 })],
	"chunk.tool-execute": [
		chunk("c-4", { partial: { content: [{ type: "text", text: "file1\n" }], isError: false } }),
		chunk("c-4", {
			partial: {
				content: [{ type: "text", text: "scanning", providerMeta: { cached: true } }],
				isError: false,
				progress: { progress: 3, total: 10, message: "scanning" },
			},
		}),
	],
	"chunk.model-stream": [
		chunk("c-7", { event: { type: "text_delta", contentIndex: 0, delta: "The loop" } }),
		chunk("c-7", { event: { type: "toolcall_end", contentIndex: 1, toolCall: { type: "toolCall", id: "t1" } } }),
	],
	"reply.echo": [reply("c-1", { ping: [1, 2, 3] }), reply("c-2", null)],
	"reply.tool-execute": [
		reply("c-3", {
			content: [
				{ type: "text", text: "fn main() {}" },
				{ type: "image", data: PNG, mimeType: "image/png", providerMeta: { source: "screenshot" } },
				{ type: "resource", uri: "file:///a", mimeType: "text/plain" },
			],
			details: { truncated: false, lines: 1 },
			structuredContent: { path: "src/main.rs" },
			isError: false,
			usage,
		}),
		reply("c-4", { content: [{ type: "text", text: "exit 1" }], isError: true, terminate: true }),
	],
	"reply.gate-ask": [
		reply("c-5", { allowed: false, reason: "denied by the user" }),
		reply("c-6", { allowed: true, input: { path: "safe/a.txt", content: "redacted" } }),
	],
	"reply.model-stream": [
		reply("c-7", {
			message: {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "look", thinkingSignature: "sig==" },
					{ type: "text", text: "Reading both." },
					{ type: "toolCall", id: "toolu_a", name: "read", arguments: { path: "a.rs" } },
					{ type: "toolCall", id: "toolu_b", name: "read", arguments: { path: "b.rs" } },
				],
				stopReason: "toolUse",
			},
			normalized: {
				text: "Reading both.",
				toolCalls: [
					{ id: "toolu_a", name: "read", arguments: { path: "a.rs" } },
					{ id: "toolu_b", name: "read", arguments: { path: "b.rs" } },
				],
				stopReason: "toolUse",
				usage: { ...usage, cost: 0.0123 },
			},
		}),
		reply("c-9", {
			message: { role: "assistant", content: [], stopReason: "error" },
			normalized: {
				text: "",
				toolCalls: [],
				stopReason: "error",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
				errorKind: "rate_limit",
				errorMessage: "429 Too Many Requests",
				retryAfterMs: 20000,
			},
		}),
	],
	"reply.session-mirror": [reply("c-8", {})],
	"reply.error": [
		{
			type: "host_reply",
			callId: "c-3",
			ok: false,
			error: { message: "tool not registered: read", kind: "unknown_tool" },
		},
		{ type: "host_reply", callId: "c-7", ok: false, error: { message: "aborted" } },
	],
};

const ndjson = (values: readonly unknown[]) => `${values.map((value) => JSON.stringify(value)).join("\n")}\n`;
const errorOf = (parsed: { ok: boolean; error?: string }) => (parsed.ok ? undefined : parsed.error);
const portOf = (file: string): HostPortName | undefined => {
	const segment = file.split(".")[1];
	const port = segment?.replace("-", ".");
	return HOST_PORT_NAMES.find((name) => name === port);
};

describe("host port fixtures", () => {
	it("are current, one file per frame kind and port", () => {
		if (UPDATE) mkdirSync(DIR, { recursive: true });
		for (const [file, lines] of Object.entries(FIXTURES)) {
			const path = join(DIR, `${file}.ndjson`);
			if (UPDATE) {
				writeFileSync(path, ndjson(lines));
				continue;
			}
			expect(existsSync(path), `${file} is missing: run OCTOCODE_TEST_UPDATE_WIRE_FIXTURES=1 on this test`).toBe(true);
			expect(readFileSync(path, "utf8"), `${file} is stale: run OCTOCODE_TEST_UPDATE_WIRE_FIXTURES=1`).toBe(
				ndjson(lines),
			);
		}
		expect(
			readdirSync(DIR)
				.filter((name) => name.endsWith(".ndjson"))
				.sort(),
		).toEqual(
			Object.keys(FIXTURES)
				.map((file) => `${file}.ndjson`)
				.sort(),
		);
	});

	it("validate line by line, and every port has a call, a reply and (where it streams) a chunk fixture", () => {
		const calls = new Set<string>();
		const replies = new Set<string>();
		for (const [file, lines] of Object.entries(FIXTURES)) {
			const kind = file.split(".")[0];
			const port = portOf(file);
			for (const line of lines) {
				const label = `${file}: ${JSON.stringify(line)}`;
				const parsed =
					kind === "call" || kind === "cancel" ? parseHostRuntimeFrame(line) : parseHostReplyFrame(line, port);
				expect(parsed, label).toEqual({ ok: true, value: line });
			}
			if (kind === "call" && port) calls.add(port);
			if (kind === "reply" && port) replies.add(port);
		}
		expect([...calls].sort()).toEqual([...HOST_PORT_NAMES].sort());
		expect([...replies].sort()).toEqual([...HOST_PORT_NAMES].sort());
	});
});

describe("host port parsers", () => {
	const gate = call("c-1", "gate.ask", { toolCallId: "t", name: "bash", input: {}, kind: "dialog" });

	it("refuse an unknown port, a bad payload and an unknown frame with a readable error", () => {
		const unknownPort = parseHostRuntimeFrame(call("c-1", "fs.read", {}));
		expect(errorOf(unknownPort)).toContain("fs.read");
		const badKind = parseHostRuntimeFrame({
			...gate,
			payload: { toolCallId: "t", name: "bash", input: {}, kind: "vote" },
		});
		expect(errorOf(badKind)).toContain("gate.ask");
		expect(parseHostRuntimeFrame({ type: "nope" }).ok).toBe(false);
		expect(parseHostRuntimeFrame(null).ok).toBe(false);
		expect(parseHostReplyFrame({ type: "host_cancel", callId: "c" }).ok).toBe(false);
	});

	it("keep integers whole and unsigned, and frames and payloads closed", () => {
		const request = (options: object) => ({
			model: { provider: "p", id: "m", api: "a" },
			systemPrompt: "",
			messages: [],
			tools: [],
			options,
		});
		for (const maxTokens of [1.5, -1, 0, 2 ** 32])
			expect(parseHostRuntimeFrame(call("c", "model.stream", request({ maxTokens }))).ok, `${maxTokens}`).toBe(false);
		expect(parseHostRuntimeFrame({ ...gate, extra: 1 }).ok).toBe(false);
		expect(parseHostRuntimeFrame(call("", "echo", 1)).ok).toBe(false);
		const normalized = (retryAfterMs: number) => ({
			message: {},
			normalized: { text: "", toolCalls: [], stopReason: "stop", usage: usage, retryAfterMs },
		});
		expect(parseHostReplyPayload("model.stream", normalized(20000)).ok).toBe(true);
		expect(parseHostReplyPayload("model.stream", normalized(1.5)).ok).toBe(false);
		expect(parseHostReplyPayload("model.stream", normalized(-1)).ok).toBe(false);
	});

	it("require a payload on a success reply and an error on a failure", () => {
		expect(parseHostReplyFrame({ type: "host_reply", callId: "c", ok: true }).ok).toBe(false);
		expect(parseHostReplyFrame({ type: "host_reply", callId: "c", ok: false, payload: 1 }).ok).toBe(false);
		expect(parseHostReplyFrame({ type: "host_reply", callId: "c", ok: false, error: {} }).ok).toBe(false);
		expect(parseHostReplyFrame({ type: "host_reply", callId: "c", ok: true, payload: null }).ok).toBe(true);
	});

	it("check a payload against its port's schema and refuse a chunk from a port that streams none", () => {
		const badResult = { content: [{ type: "image", mimeType: "image/png" }], isError: false };
		expect(parseHostReplyPayload("tool.execute", badResult).ok).toBe(false);
		expect(parseHostReplyPayload("tool.execute", { content: [], isError: "no" }).ok).toBe(false);
		expect(parseHostReplyFrame(reply("c", badResult), "tool.execute").ok).toBe(false);
		expect(parseHostReplyFrame(reply("c", badResult)).ok).toBe(true);
		expect(parseHostReplyPayload("gate.ask", { allowed: "yes" }).ok).toBe(false);
		expect(parseHostChunkPayload("gate.ask", {}).ok).toBe(false);
		expect(parseHostReplyFrame(chunk("c", {}), "session.mirror").ok).toBe(false);
		expect(parseHostChunkPayload("tool.execute", { partial: { content: [], isError: false } }).ok).toBe(true);
		expect(parseHostChunkPayload("model.stream", { event: null }).ok).toBe(true);
	});

	it("pass a block of an unknown type through but hold text and image blocks to their shape", () => {
		const result = (block: unknown) => parseHostReplyPayload("tool.execute", { content: [block], isError: false }).ok;
		expect(result({ type: "audio", data: "x", extra: { deep: true } })).toBe(true);
		expect(result({ type: "text" })).toBe(false);
		expect(result({ type: "image", data: "x" })).toBe(false);
	});
});
