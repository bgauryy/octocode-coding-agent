import { parseJsonWithRepair } from "../../utils/json-parse.ts";

export function repairAnthropicSse(response: Response): Response {
	if (!response.ok || !response.body) return response;
	let pending = "";
	let stopped = false;
	let outputTokens = 0;
	/** Repairs the data of one event; `data` is its data lines joined with "\n", as the SSE spec reads them. */
	const repair = (data: string, prefix: string, end: string, original: string | undefined): string => {
		let parsed: Record<string, unknown>;
		let repaired = false;
		try {
			parsed = JSON.parse(data);
		} catch {
			parsed = parseJsonWithRepair(data);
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
		const first = lines.findIndex((value) => value.startsWith("data:"));
		if (first < 0) return lines.join("");
		const out: string[] = [];
		const parts: string[] = [];
		let last = first;
		lines.forEach((value, index) => {
			if (value.startsWith("data:")) {
				parts.push(dataOf(value).text);
				last = index;
			}
		});
		const head = dataOf(lines[first]!);
		const joined = parts.length > 1 ? parts.join("\n") : head.text;
		const repaired = repair(joined, head.prefix, head.end, parts.length > 1 ? undefined : lines[first]);
		lines.forEach((value, index) => {
			if (!value.startsWith("data:")) out.push(value);
			else if (index === last) out.push(repaired);
		});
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
					let end: number;
					while ((end = pending.indexOf("\n")) >= 0) {
						const next = pending.slice(0, end + 1);
						controller.enqueue(line(next));
						pending = pending.slice(end + 1);
						if (stopped && !next.trim()) {
							pending = "";
							controller.terminate();
							return;
						}
					}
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
