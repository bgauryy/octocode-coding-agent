import { isRecord } from "@octocodeai/octocode-contracts/guards";

const PROVIDER_HINT_KEYS = new Set([
	"baseUrl",
	"host",
	"url",
	"endpoint",
	"api",
	"type",
	"apiKey",
	"models",
	"modelOverrides",
	"defaults",
	"headers",
	"authHeader",
]);

/** Skip past a JSON string literal starting at `quoteIdx` (`"`), returning the index of the closing `"` or -1. */
function skipString(text: string, quoteIdx: number): number {
	for (let i = quoteIdx + 1; i < text.length; i++) {
		const ch = text[i];
		if (ch === "\\") {
			i++;
			continue;
		}
		if (ch === '"') return i;
	}
	return -1;
}

/** Find matching closing brace/bracket starting at `openIdx` (`{` or `[`), ignoring strings; -1 if unbalanced. */
function findBalancedEnd(text: string, openIdx: number): number {
	const stack: string[] = [];
	for (let i = openIdx; i < text.length; i++) {
		const ch = text[i];
		if (ch === '"') {
			const end = skipString(text, i);
			if (end < 0) return -1;
			i = end;
			continue;
		}
		if (ch === "{") stack.push("}");
		else if (ch === "[") stack.push("]");
		else if (ch === "}" || ch === "]") {
			const expected = stack.pop();
			if (ch !== expected) return -1;
			if (stack.length === 0) return i;
		}
	}
	return -1;
}

/**
 * Best-effort structural recovery when `JSON.parse` fails on a hand-edited `models.json` (for example, one missing
 * brace inside a single provider's `models` array). Extracts every self-contained `"<providerId>": { ... }` object
 * inside `"providers": { ... }` that parses cleanly and carries recognizable provider fields. Never returns values in
 * diagnostics; returns `undefined` if no complete valid provider object can be recovered.
 */
export function salvageProvidersFromMalformedJson(stripped: string): Record<string, unknown> | undefined {
	const providersMatch = /"providers"\s*:\s*\{/g.exec(stripped);
	if (!providersMatch) return undefined;
	const bodyStart = providersMatch.index + providersMatch[0].length;

	const recovered: Record<string, unknown> = {};
	const keyPattern = /"((?:\\.|[^"\\])+)"\s*:\s*\{/g;
	keyPattern.lastIndex = bodyStart;

	let match: RegExpExecArray | null;
	while ((match = keyPattern.exec(stripped)) !== null) {
		const rawKey = match[1];
		const braceStart = match.index + match[0].length - 1;
		const braceEnd = findBalancedEnd(stripped, braceStart);
		if (braceEnd < 0) continue;
		const slice = stripped.slice(braceStart, braceEnd + 1);
		let parsed: unknown;
		try {
			parsed = JSON.parse(slice);
		} catch {
			continue;
		}
		if (!isRecord(parsed)) continue;
		const keys = Object.keys(parsed);
		if (!keys.some((k) => PROVIDER_HINT_KEYS.has(k))) continue;
		let key: string;
		try {
			key = JSON.parse(`"${rawKey}"`) as string;
		} catch {
			continue;
		}
		if (!key || Object.hasOwn(recovered, key)) continue;
		recovered[key] = parsed;
		keyPattern.lastIndex = braceEnd + 1;
	}

	return Object.keys(recovered).length > 0 ? recovered : undefined;
}
