/** Extracts the single top-level balanced JSON object or array embedded in brief surrounding text, if unambiguous. */
function extractSingleJson(text: string): string | undefined {
	let found: string | undefined;
	let i = 0;
	while (i < text.length) {
		const ch = text[i];
		if (ch !== "{" && ch !== "[") {
			i++;
			continue;
		}
		const close = ch === "{" ? "}" : "]";
		let depth = 0;
		let inString = false;
		let escaped = false;
		let end = -1;
		for (let j = i; j < text.length; j++) {
			const c = text[j];
			if (inString) {
				if (escaped) escaped = false;
				else if (c === "\\") escaped = true;
				else if (c === '"') inString = false;
				continue;
			}
			if (c === '"') inString = true;
			else if (c === ch) depth++;
			else if (c === close) {
				depth--;
				if (depth === 0) {
					end = j;
					break;
				}
			}
		}
		if (end === -1) return undefined;
		if (found !== undefined) return undefined;
		found = text.slice(i, end + 1);
		i = end + 1;
	}
	return found;
}

/** A model reply's JSON value: bare, inside one fenced block (case-insensitive tag), or one unambiguous block in brief prose. */
export function replyObject(text: string): unknown {
	const trimmed = text.trim();
	const fenced = /^\s*```(?:json)?\s*\n?([\s\S]*?)\s*```\s*$/i.exec(trimmed);
	if (fenced) return JSON.parse(fenced[1]);
	try {
		return JSON.parse(trimmed);
	} catch (firstError) {
		const blocks = [...trimmed.matchAll(/```(?:json)?\s*\n?([\s\S]*?)\s*```/gi)];
		if (blocks.length === 1) return JSON.parse(blocks[0][1]);
		if (blocks.length === 0) {
			const extracted = extractSingleJson(trimmed);
			if (extracted !== undefined) return JSON.parse(extracted);
		}
		throw firstError;
	}
}
