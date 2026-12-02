/**
 * Writes the message fixtures the Rust mirror reads (`crates/octocode-core-contracts/fixtures/messages/*.ndjson`, one
 * message object per line), built through the TypeScript message types. With `OCTOCODE_TEST_UPDATE_WIRE_FIXTURES=1`
 * the files are written; otherwise a file that differs fails.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AssistantMessage, SystemMessage, ToolResultMessage, UserMessage } from "@octocodeai/octocode-ai";
import { describe, expect, it } from "vitest";
import type { CustomMessage } from "../../src/core/messages.ts";

const DIR = join(
	dirname(fileURLToPath(import.meta.url)),
	"../../../../crates/octocode-core-contracts/fixtures/messages",
);
const UPDATE = process.env.OCTOCODE_TEST_UPDATE_WIRE_FIXTURES === "1";
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==";
const T0 = 1764590400000;

const user: UserMessage = {
	role: "user",
	content: [
		{ type: "text", text: "What does this screenshot show?" },
		{ type: "image", data: PNG, mimeType: "image/png" },
	],
	timestamp: T0,
};

const assistant: AssistantMessage = {
	role: "assistant",
	content: [
		{ type: "thinking", thinking: "I should read both files.", thinkingSignature: "EqQBCkYIBxgCKkDsig==" },
		{ type: "text", text: "Reading the two files now.", textSignature: '{"v":1,"id":"msg_01"}' },
		{ type: "toolCall", id: "toolu_01", name: "read", arguments: { path: "src/main.rs" }, thoughtSignature: "sig-a" },
		{ type: "toolCall", id: "toolu_02", name: "bash", arguments: { command: "ls", timeout: 5 } },
	],
	api: "anthropic-messages",
	provider: "anthropic",
	model: "claude-sonnet-4-5",
	responseId: "msg_01XYZ",
	usage: {
		input: 1200,
		output: 85,
		cacheRead: 1000,
		cacheWrite: 20,
		reasoning: 30,
		totalTokens: 2305,
		cost: { input: 0.0036, output: 0.001275, cacheRead: 0.0003, cacheWrite: 0.000075, total: 0.00525 },
	},
	stopReason: "toolUse",
	timestamp: T0 + 1000,
};

const toolResult: ToolResultMessage = {
	role: "toolResult",
	toolCallId: "toolu_01",
	toolName: "read",
	content: [
		{ type: "text", text: "fn main() {}" },
		{ type: "image", data: PNG, mimeType: "image/png" },
	],
	details: { path: "src/main.rs", whole: true },
	structuredContent: { lines: 1, files: ["src/main.rs"] },
	isError: false,
	timestamp: T0 + 2000,
	durationMs: 12,
};

const system: SystemMessage = {
	role: "system",
	content: "You are a research agent.",
	sections: { rules: "<rules>Be brief.</rules>", old: null },
	timestamp: T0 - 1000,
};

const custom: CustomMessage = {
	role: "custom",
	customType: "job-report",
	content: [{ type: "text", text: "verify finished" }],
	display: true,
	details: { exitCode: 0 },
	timestamp: T0 + 3000,
};

const FIXTURES: Record<string, unknown[]> = {
	user: [user],
	assistant: [assistant],
	"tool-result": [toolResult],
	system: [system],
	custom: [custom],
};
const ndjson = (lines: unknown[]) => `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`;

describe("message fixtures for the Rust mirror", () => {
	it("are current", () => {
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
});
