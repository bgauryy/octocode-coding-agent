/** Split a leading UTF-8 byte order mark from decoded text. */
export function splitBom(content: string): { bom: string; text: string } {
	return content.startsWith("\uFEFF") ? { bom: "\uFEFF", text: content.slice(1) } : { bom: "", text: content };
}

/** Remove a leading UTF-8 byte order mark from decoded text. */
export function stripBom(content: string): string {
	return splitBom(content).text;
}

/**
 * The one text cut: the head (or, with `tail`, the end) of `text` within `max` UTF-8 bytes, or UTF-16 code units with
 * `chars`. A character is never cut in half: neither a multi-byte UTF-8 sequence nor a surrogate pair.
 */
export function cutText(
	text: string,
	max: number,
	{ chars = false, tail = false }: { chars?: boolean; tail?: boolean } = {},
): string {
	const limit = Math.max(0, Math.floor(max));
	if (chars) {
		if (text.length <= limit) return text;
		if (tail) {
			let start = text.length - limit;
			if (isLowSurrogate(text.charCodeAt(start))) start++;
			return text.slice(start);
		}
		let end = limit;
		if (end > 0 && isHighSurrogate(text.charCodeAt(end - 1))) end--;
		return text.slice(0, end);
	}
	const bytes = Buffer.from(text, "utf8");
	if (bytes.length <= limit) return text;
	// UTF-8 continuation bytes are 10xxxxxx: a cut moves off them to the nearest character boundary inside the budget.
	const continuation = (index: number) => (bytes[index] & 0xc0) === 0x80;
	if (tail) {
		let start = bytes.length - limit;
		while (start < bytes.length && continuation(start)) start++;
		return bytes.subarray(start).toString("utf8");
	}
	let end = limit;
	while (end > 0 && continuation(end)) end--;
	return bytes.subarray(0, end).toString("utf8");
}

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

const SOURCE_HEADERS = /^(?:\[src [^\]\n]*\] t[0-4](?:\r?\n| |$))+/;
const FIRST_ORIGIN = /^\[src ([^\]\s:]+)(?::([^\]\s]*))?/;

/** Who sent a text, as its first source header names it: `system:monitor` is `{ kind: "system", id: "monitor" }`. */
export interface TextOrigin {
	kind: string;
	id: string;
}

/**
 * What a person reads of a text the event loop wrapped: the body without its leading `[src <origin>] t<0-4>` headers
 * (which the model reads), and the origin the first header names. The only parser of those headers; `withoutSourceHeader`
 * and every display path call it. Text without a header comes back unchanged with no origin.
 */
export function displayOf(text: string): { origin: TextOrigin | undefined; body: string } {
	const match = SOURCE_HEADERS.exec(text);
	if (!match) return { origin: undefined, body: text };
	const named = FIRST_ORIGIN.exec(match[0]);
	return {
		origin: named ? { kind: named[1] ?? "", id: named[2] ?? "" } : undefined,
		body: text.slice(match[0].length),
	};
}

/** Remove the event loop's leading source headers, including when a session listing joined text blocks with spaces. */
export function withoutSourceHeader(text: string): string {
	return displayOf(text).body;
}
