import { clipText } from "../shared/util.ts";
import { NOTE_CHARS } from "./limits.ts";

/** Characters reserved for a body when the title needs clipping too. */
const BODY_RESERVE = 80;

/** `prefix`, then the title and the body as JSON strings on one line within `lineMax`; a longer one ends with `pointer`, the call that reads it whole. */
export function quotedLine(
	prefix: string,
	rawTitle: string,
	rawBody: string,
	call: string,
	lineMax = NOTE_CHARS,
	suffix = "",
): string {
	const flat = (text: string) => text.replace(/\s+/g, " ").trim();
	const title = flat(rawTitle);
	const head = `${prefix}${JSON.stringify(title)}`;
	const body = flat(rawBody);
	const line = `${head}${body ? ` — ${JSON.stringify(body)}` : ""}${suffix}`;
	if (line.length <= lineMax) return line;
	const pointer = ` (${call})`;
	const tail = suffix.length + pointer.length + prefix.length < lineMax - 16 ? `${suffix}${pointer}` : pointer;
	const room = lineMax - prefix.length - tail.length;
	// Leave room for the body when an oversized title competes with it. The stored memory stays whole.
	const quotedTitle = boundedQuote(title, body ? room - BODY_RESERVE - 3 : room);
	const quotedBody = body ? ` — ${boundedQuote(body, room - quotedTitle.length - 3)}` : "";
	return `${prefix}${quotedTitle}${quotedBody}${tail}`;
}

/** Clip the text before quoting, counting JSON escapes too, while preserving complete quotes and code points. */
function boundedQuote(text: string, budget: number): string {
	let low = 0;
	let high = Math.min(text.length, Math.max(0, budget - 2));
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		if (JSON.stringify(clipText(text, mid)).length <= budget) low = mid;
		else high = mid - 1;
	}
	return JSON.stringify(clipText(text, low));
}
