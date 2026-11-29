import type { Api, Model } from "../../src/types.ts";

/** Fields a hand-curated correction can change, compared leaf by leaf. */
const FIELDS = [
	"name",
	"reasoning",
	"status",
	"input",
	"cost",
	"contextWindow",
	"maxTokens",
	"thinkingLevelMap",
	"inputLimits",
	"compat",
	"headers",
] as const;

/** Compared as one value: a level map is read whole. */
const WHOLE = new Set<string>(["thinkingLevelMap", "headers"]);

function leaves(value: unknown, path: string, out: Map<string, unknown>): void {
	if (!WHOLE.has(path) && value !== null && typeof value === "object" && !Array.isArray(value)) {
		for (const [key, child] of Object.entries(value)) leaves(child, `${path}.${key}`, out);
		return;
	}
	out.set(path, value);
}

const flat = (model: Model<Api>): Map<string, unknown> => {
	const out = new Map<string, unknown>();
	for (const field of FIELDS) {
		const value = (model as unknown as Record<string, unknown>)[field];
		if (value !== undefined) leaves(value, field, out);
	}
	return out;
};

const show = (value: unknown): string => (value === undefined ? "(unset)" : JSON.stringify(value));

/**
 * What the corrections changed between `before` and `after` (the same models, in the same order): one line per field,
 * `provider/id: field.path: old -> new`. Models a correction added appear as `(added)`. The upstream value stays in
 * the diff so a correction that models.dev has since fixed shows up and can be dropped.
 */
export function diffOverrides(before: readonly Model<Api>[], after: readonly Model<Api>[]): string[] {
	const previous = new Map(before.map((model) => [`${model.provider}/${model.id}`, model]));
	const lines: string[] = [];
	for (const model of after) {
		const key = `${model.provider}/${model.id}`;
		const old = previous.get(key);
		if (!old) {
			lines.push(`${key}: (added)`);
			continue;
		}
		const was = flat(old);
		const now = flat(model);
		for (const path of [...new Set([...was.keys(), ...now.keys()])].sort()) {
			if (JSON.stringify(was.get(path)) !== JSON.stringify(now.get(path))) {
				lines.push(`${key}: ${path}: ${show(was.get(path))} -> ${show(now.get(path))}`);
			}
		}
	}
	return lines;
}
