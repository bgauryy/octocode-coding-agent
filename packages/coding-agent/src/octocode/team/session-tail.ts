import fs from "node:fs";
import path from "node:path";
import { clip } from "@octocodeai/octocode-common/clip";
import { asRecord } from "@octocodeai/octocode-contracts/guards";
import { readTailRecords } from "../../core/session-manager/tail-reader.ts";
import type { FileEntry } from "../../core/session-manager/types.ts";
import { formatAgo } from "../shared/format.ts";

export interface RecentCall {
	name: string;
	args: string;
	at: number | undefined;
	/** Compact single-line preview of the tool's result when completed. */
	output?: string;
	/** Whether the tool result reported an error. */
	isError?: boolean;
}

export interface RecentThought {
	/** Multi-line readable thinking snippet (`∴` reasoning block). */
	text: string;
	at: number | undefined;
}

export interface SessionInspection {
	sessionFile?: string;
	recentCalls: RecentCall[];
	thinking: RecentThought[];
	/** Latest assistant text output preview from the session tail. */
	lastOutput?: string;
	/** Prompt + output tokens of the latest assistant turn in the session tail. */
	contextTokens?: number;
}

const DEFAULT_CALL_LIMIT = 5;
const DEFAULT_THOUGHT_LIMIT = 3;
const ARG_CHARS = 48;
const ARGS_SHOWN = 2;
const OUTPUT_CHARS = 110;
const MAX_THOUGHT_LINES = 6;
const MAX_THOUGHT_CHARS = 600;
const MAX_OUTPUT_LINES = 5;
const MAX_LAST_OUTPUT_CHARS = 450;

function num(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function cleanLine(value: string, maxChars: number): string {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: strip terminal escapes from previews
	const plain = value
		.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
		.replace(/[\x00-\x1f\x7f]+/g, " ")
		.trim();
	return clip(plain.replace(/\s+/g, " "), maxChars);
}

function cleanMultiline(raw: string, maxLines: number, maxChars: number): string {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: strip control chars while keeping newlines
	const normalized = raw
		.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
		.replace(/\r\n?/g, "\n")
		.trim();
	if (!normalized) return "";
	const lines = normalized
		.split("\n")
		.map((line) => line.replace(/[\t ]+/g, " ").trim())
		.filter((line, idx, arr) => line !== "" || (idx > 0 && arr[idx - 1] !== ""));
	const joined = lines.slice(0, maxLines).join("\n");
	if (joined.length > maxChars) return `${joined.slice(0, maxChars - 1).trimEnd()}…`;
	return lines.length > maxLines ? `${joined}…` : joined;
}

function argValue(value: unknown): string {
	if (typeof value === "string") return clip(value.replace(/\s+/g, " ").trim(), ARG_CHARS);
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	if (Array.isArray(value)) return `[${value.length}]`;
	if (value && typeof value === "object") return "{…}";
	return "";
}

function argSummary(args: Record<string, unknown>): string {
	const entries = Object.entries(args).filter(([, value]) => value !== undefined && value !== null && value !== "");
	const shown = entries
		.slice(0, ARGS_SHOWN)
		.map(([key, value]) => `${key}=${argValue(value)}`)
		.filter(Boolean);
	if (entries.length > ARGS_SHOWN) shown.push(`+${entries.length - ARGS_SHOWN}`);
	return shown.join(" ");
}

function parseAt(timestamp: string): number | undefined {
	const ms = Date.parse(timestamp);
	return Number.isFinite(ms) ? ms : undefined;
}

function contentBlocks(content: unknown): Array<Record<string, unknown>> {
	if (typeof content === "string") return [{ type: "text", text: content }];
	return Array.isArray(content) ? content.map(asRecord) : [];
}

function resultPreview(message: Record<string, unknown>): { output?: string; isError?: boolean } {
	const isError = message.isError === true;
	const parts: string[] = [];
	for (const block of contentBlocks(message.content)) {
		if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
			parts.push(block.text.trim());
		}
	}
	const raw = parts.join("\n");
	if (!raw) return isError ? { isError: true } : {};
	const meaningful =
		raw
			.split("\n")
			.map((line) => line.trim())
			.find((line) => line.length > 0 && line !== "{" && line !== "[") ?? raw;
	const output = cleanLine(meaningful, OUTPUT_CHARS);
	return { ...(output ? { output } : {}), ...(isError ? { isError: true } : {}) };
}

function countToolCalls(records: readonly FileEntry[]): number {
	let count = 0;
	for (const record of records) {
		if (record.type !== "message") continue;
		const msg = asRecord(record.message);
		if (msg.role !== "assistant") continue;
		for (const block of contentBlocks(msg.content)) {
			if (block.type === "toolCall") count += 1;
		}
	}
	return count;
}

/** Resolves a session's `.jsonl` file inside `transcriptsDir` (`<timestamp>_<sessionId>.jsonl` or `<sessionId>.jsonl`). */
export function findTranscriptFile(
	transcriptsDir: string | undefined,
	sessionId: string | undefined,
): string | undefined {
	if (!transcriptsDir || !sessionId) return undefined;
	try {
		const suffix = `_${sessionId}.jsonl`;
		const direct = `${sessionId}.jsonl`;
		const match = fs.readdirSync(transcriptsDir).find((entry) => entry === direct || entry.endsWith(suffix));
		return match ? path.join(transcriptsDir, match) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Inspects the tail of a subagent's session JSONL file for deep-down visibility: recent tool calls paired with their
 * `toolResult` output previews, recent multi-line `thinking` blocks, latest assistant output text, and latest context size.
 */
export function inspectSessionTail(
	sessionFile: string,
	options: { callLimit?: number; thoughtLimit?: number } = {},
): SessionInspection {
	const callLimit = Math.max(0, options.callLimit ?? DEFAULT_CALL_LIMIT);
	const thoughtLimit = Math.max(0, options.thoughtLimit ?? DEFAULT_THOUGHT_LIMIT);
	let records: FileEntry[];
	try {
		const wantedCalls = Math.max(callLimit, 1);
		records = readTailRecords(sessionFile, (tail) => countToolCalls(tail) >= wantedCalls);
	} catch {
		return { recentCalls: [], thinking: [] };
	}

	const resultsByCallId = new Map<string, { output?: string; isError?: boolean }>();
	for (const record of records) {
		if (record.type !== "message") continue;
		const msg = asRecord(record.message);
		if (msg.role === "toolResult" && typeof msg.toolCallId === "string" && msg.toolCallId) {
			resultsByCallId.set(msg.toolCallId, resultPreview(msg));
		}
	}

	const recentCalls: RecentCall[] = [];
	const thinking: RecentThought[] = [];
	let lastOutput: string | undefined;
	let contextTokens: number | undefined;

	for (let i = records.length - 1; i >= 0; i -= 1) {
		const record = records[i];
		if (!record || record.type !== "message") continue;
		const msg = asRecord(record.message);
		if (msg.role !== "assistant") continue;
		const at = parseAt(record.timestamp);

		if (contextTokens === undefined && msg.usage && typeof msg.usage === "object") {
			const usage = asRecord(msg.usage);
			const prompt = num(usage.input) + num(usage.cacheRead) + num(usage.cacheWrite);
			if (prompt > 0) contextTokens = prompt + num(usage.output);
		}

		const blocks = contentBlocks(msg.content);
		if (lastOutput === undefined) {
			const texts = blocks
				.filter((b) => b.type === "text" && typeof b.text === "string" && b.text.trim())
				.map((b) => String(b.text));
			if (texts.length > 0) {
				const cleaned = cleanMultiline(texts.join("\n\n"), MAX_OUTPUT_LINES, MAX_LAST_OUTPUT_CHARS);
				if (cleaned) lastOutput = cleaned;
			}
		}

		for (let j = blocks.length - 1; j >= 0; j -= 1) {
			const part = blocks[j];
			if (!part) continue;
			if (part.type === "toolCall" && recentCalls.length < callLimit) {
				const callId = typeof part.id === "string" ? part.id : "";
				const outcome = callId ? resultsByCallId.get(callId) : undefined;
				recentCalls.push({
					name: typeof part.name === "string" && part.name ? part.name : "tool",
					args: argSummary(asRecord(part.arguments)),
					at,
					...(outcome?.output ? { output: outcome.output } : {}),
					...(outcome?.isError ? { isError: true } : {}),
				});
			} else if (part.type === "thinking" && thinking.length < thoughtLimit && typeof part.thinking === "string") {
				const cleaned = cleanMultiline(part.thinking, MAX_THOUGHT_LINES, MAX_THOUGHT_CHARS);
				if (cleaned) thinking.push({ text: cleaned, at });
			}
		}

		if (
			recentCalls.length >= callLimit &&
			thinking.length >= thoughtLimit &&
			lastOutput !== undefined &&
			contextTokens !== undefined
		) {
			break;
		}
	}

	return {
		sessionFile,
		recentCalls,
		thinking,
		...(lastOutput ? { lastOutput } : {}),
		...(contextTokens !== undefined ? { contextTokens } : {}),
	};
}

/** Resolves `(transcriptsDir, sessionId)` and inspects the session tail. */
export function inspectTranscript(
	transcriptsDir: string | undefined,
	sessionId: string | undefined,
	options: { callLimit?: number; thoughtLimit?: number } = {},
): SessionInspection {
	const file = findTranscriptFile(transcriptsDir, sessionId);
	if (!file) return { recentCalls: [], thinking: [] };
	return inspectSessionTail(file, options);
}

/** The latest `limit` tool calls at the end of a subagent's session in `transcriptsDir`, newest first. */
export function recentCalls(transcriptsDir: string, sessionId: string, limit = DEFAULT_CALL_LIMIT): RecentCall[] {
	if (limit <= 0) return [];
	return inspectTranscript(transcriptsDir, sessionId, { callLimit: limit, thoughtLimit: 0 }).recentCalls;
}

/** Formats `RecentCall[]` with relative age and optional output preview for `/agents <name>`. */
export function recentCallLines(calls: readonly RecentCall[], now: number): string[] {
	return calls.map((call) => {
		const age = call.at !== undefined ? ` (${formatAgo(Math.max(0, now - call.at))})` : "";
		const head = `${call.name}${call.args ? ` ${call.args}` : ""}${age}`;
		if (!call.output) return head;
		return `${head} → ${call.isError ? "✗ " : "✓ "}${call.output}`;
	});
}
