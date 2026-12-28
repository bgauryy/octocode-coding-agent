import type { AnthropicNextSteps } from "./anthropic-next-steps.ts";
import { parseJsonWithRepair } from "../../utils/json-parse.ts";

const DELTA_PREFIX = '{"type":"content_block_delta","index":';
const DELTA_BODIES = [
	',"delta":{"type":"text_delta","text":"',
	',"delta":{"type":"thinking_delta","thinking":"',
	',"delta":{"type":"input_json_delta","partial_json":"',
	',"delta":{"type":"signature_delta","signature":"',
] as const;

/**
 * True when `data` is a single-line, strictly valid RFC 8259 JSON `content_block_delta` frame with no extra fields.
 * Such frames cannot carry `message_start`, `message_delta`, `message_stop`, `usage`, or `promptFeedback`, and need no
 * JSON repair or normalization.
 */
export function isCleanAnthropicDelta(data: string): boolean {
	if (!data.startsWith(DELTA_PREFIX) || !data.endsWith('"}}')) return false;
	let pos = DELTA_PREFIX.length;
	const firstDigit = data.charCodeAt(pos);
	if (firstDigit === 0x30) {
		pos += 1;
	} else if (firstDigit >= 0x31 && firstDigit <= 0x39) {
		pos += 1;
		while (pos < data.length) {
			const digit = data.charCodeAt(pos);
			if (digit < 0x30 || digit > 0x39) break;
			pos += 1;
		}
	} else {
		return false;
	}
	let bodyStart = -1;
	for (const header of DELTA_BODIES) {
		if (data.startsWith(header, pos)) {
			bodyStart = pos + header.length;
			break;
		}
	}
	if (bodyStart < 0) return false;
	const bodyEnd = data.length - 3;
	if (bodyEnd < bodyStart) return false;
	for (let i = bodyStart; i < bodyEnd; i++) {
		const code = data.charCodeAt(i);
		if (code < 0x20 || code === 0x22) return false;
		if (code === 0x5c) {
			if (i + 1 >= bodyEnd) return false;
			const esc = data.charCodeAt(++i);
			if (esc === 0x75) {
				if (i + 4 >= bodyEnd) return false;
				for (let k = 1; k <= 4; k++) {
					const hex = data.charCodeAt(i + k);
					if (!((hex >= 0x30 && hex <= 0x39) || (hex >= 0x41 && hex <= 0x46) || (hex >= 0x61 && hex <= 0x66)))
						return false;
				}
				i += 4;
			} else if (
				esc !== 0x22 &&
				esc !== 0x5c &&
				esc !== 0x2f &&
				esc !== 0x62 &&
				esc !== 0x66 &&
				esc !== 0x6e &&
				esc !== 0x72 &&
				esc !== 0x74
			) {
				return false;
			}
		}
	}
	return true;
}

export function repairAnthropicSse(response: Response, steps?: AnthropicNextSteps): Response {
	if (!response.ok || !response.body) return response;
	let pending = "";
	let stopped = false;
	let outputTokens = 0;
	/** Repairs the data of one event; `data` is its data lines joined with "\n", as the SSE spec reads them. */
	const repair = (
		data: string,
		prefix: string,
		end: string,
		original: string | undefined,
		errorEvent: boolean,
	): string => {
		if (!steps && original !== undefined && isCleanAnthropicDelta(data)) return original;
		let parsed: Record<string, unknown>;
		let repaired = false;
		try {
			parsed = JSON.parse(data);
		} catch {
			try {
				parsed = parseJsonWithRepair(data);
			} catch (error) {
				// oxlint-disable-next-line eslint/preserve-caught-error -- SyntaxError can quote private input in its message.
				if (steps && error instanceof SyntaxError) throw new Error("Could not parse Anthropic SSE event");
				throw error;
			}
			repaired = true;
		}
		if (steps) {
			// Some gateways signal an error only in the SSE header or the error field.
			// Apply the same privacy check before transport can quote the original data.
			if (parsed?.type !== "error" && (errorEvent || parsed?.error != null))
				steps.visible({ type: "error", data: parsed });
			if (!steps.visible(parsed)) return "";
			repaired = true;
		}
		if (parsed.type === "message_stop") stopped = true;
		const usage = (
			parsed.type === "message_start" ? (parsed.message as { usage?: { output_tokens?: number } })?.usage : parsed.usage
		) as { output_tokens?: number } | undefined;
		if (typeof usage?.output_tokens === "number") outputTokens = usage.output_tokens;
		if (parsed.type === "message_delta" && !("usage" in parsed)) {
			parsed.usage = { output_tokens: outputTokens };
			repaired = true;
		}
		return repaired || original === undefined ? prefix + JSON.stringify(parsed) + end : original;
	};
	const dataOf = (value: string): { text: string; prefix: string; end: string } => {
		const end = value.endsWith("\r\n") ? "\r\n" : value.endsWith("\n") ? "\n" : "";
		const prefix = value.startsWith("data: ") ? "data: " : "data:";
		return { text: value.slice(prefix.length, value.length - end.length), prefix, end };
	};
	/** Lines of the event being read, held until its blank line so multi-line data is parsed as one value. */
	let block: string[] = [];
	const flushBlock = (): string => {
		const lines = block;
		block = [];
		let first = -1;
		let last = -1;
		let dataCount = 0;
		let errorEvent = false;
		for (let i = 0; i < lines.length; i++) {
			if (steps && lines[i].startsWith("event:")) errorEvent = lines[i].slice(6).trim() === "error";
			if (lines[i].startsWith("data:")) {
				if (first < 0) first = i;
				last = i;
				dataCount += 1;
			}
		}
		if (first < 0) return lines.join("");
		const head = dataOf(lines[first]);
		if (dataCount === 1) {
			const repaired = repair(head.text, head.prefix, head.end, lines[first], errorEvent);
			if (!repaired) return "";
			if (repaired !== lines[first]) lines[first] = repaired;
			return lines.join("");
		}
		const parts: string[] = [];
		for (let i = first; i <= last; i++) {
			if (lines[i].startsWith("data:")) parts.push(i === first ? head.text : dataOf(lines[i]).text);
		}
		const repaired = repair(parts.join("\n"), head.prefix, head.end, undefined, errorEvent);
		if (!repaired) return "";
		const out: string[] = [];
		for (let i = 0; i < lines.length; i++) {
			if (!lines[i].startsWith("data:")) out.push(lines[i]);
			else if (i === last) out.push(repaired);
		}
		return out.join("");
	};
	const line = (value: string): string => {
		if (value.trim()) {
			block.push(value);
			return "";
		}
		return flushBlock() + value;
	};
	const body = response.body
		.pipeThrough(new TextDecoderStream())
		.pipeThrough(
			new TransformStream<string, string>({
				transform(chunk, controller) {
					pending += chunk;
					let cursor = 0;
					let end: number;
					let emitted = "";
					while ((end = pending.indexOf("\n", cursor)) >= 0) {
						const next = pending.slice(cursor, end + 1);
						cursor = end + 1;
						const out = line(next);
						if (out) emitted += out;
						if (stopped && !next.trim()) {
							pending = "";
							if (emitted) controller.enqueue(emitted);
							controller.terminate();
							return;
						}
					}
					if (cursor > 0) pending = pending.slice(cursor);
					if (emitted) controller.enqueue(emitted);
					if (pending.length > 4 * 1024 * 1024) throw new Error("Anthropic SSE data line exceeds 4 MiB");
				},
				flush(controller) {
					if (pending) block.push(pending);
					const rest = flushBlock();
					if (rest) controller.enqueue(rest);
				},
			}),
		)
		.pipeThrough(new TextEncoderStream());
	return new Response(body, response);
}
