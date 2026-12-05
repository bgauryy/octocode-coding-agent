/**
 * Code-only sensors for a MEMORY.md line that may no longer hold: a tool field the line says the tool refuses, which the
 * tool now takes, or a confirmation date older than the staleness window. A hit only marks the line `recheck`; it never
 * removes it.
 */

/** Days after its last confirmation a line is marked for a recheck. */
export const STALE_AFTER_DAYS = 90;

/** `unconfirmed for 120 days` when `date` (`YYYY-MM-DD`) is more than `days` before `now`; undefined for a fresh or undated line. */
export function unconfirmedFor(
	date: string | undefined,
	now: number,
	days: number = STALE_AFTER_DAYS,
): string | undefined {
	if (!date) return undefined;
	const at = Date.parse(`${date}T00:00:00Z`);
	if (Number.isNaN(at)) return undefined;
	const age = Math.floor((now - at) / 86_400_000);
	return age > days ? `not confirmed for ${age} days` : undefined;
}

/** The names of every property in a tool's parameter schema, nested ones included. */
function propertyNames(schema: unknown, into: Set<string> = new Set()): Set<string> {
	if (typeof schema !== "object" || schema === null) return into;
	for (const [key, value] of Object.entries(schema)) {
		if (key === "properties" && typeof value === "object" && value !== null) {
			for (const [name, sub] of Object.entries(value)) {
				into.add(name);
				propertyNames(sub, into);
			}
		} else propertyNames(value, into);
	}
	return into;
}

/** Each tool's field names, by tool name. */
export function toolFieldMap(
	tools: ReadonlyArray<{ name: string; parameters?: unknown }>,
): ReadonlyMap<string, ReadonlySet<string>> {
	return new Map(tools.map((tool) => [tool.name, propertyNames(tool.parameters)]));
}

const REFUSAL = /\b(?:does not accept|doesn't accept|rejects?|refuses|unknown|not supported|invalid)\b/i;
const FIELD_WORD = /`?([A-Za-z_]\w*)`?\s+(?:property|field|parameter|key|argument)\b/gi;

/**
 * The first field `text` calls refused for a tool it names that the tool now takes, as `notify takes job`. Lines that say
 * nothing is refused, or name no registered tool, are not judged.
 */
export function acceptedToolField(
	text: string,
	tools: ReadonlyMap<string, ReadonlySet<string>> | undefined,
): string | undefined {
	if (!tools || !REFUSAL.test(text)) return undefined;
	const fields = [...text.matchAll(FIELD_WORD)].map((match) => match[1]);
	if (fields.length === 0) return undefined;
	const words = new Set(text.toLowerCase().match(/[a-z_][\w-]*/g));
	for (const [tool, known] of tools) {
		if (!words.has(tool.toLowerCase())) continue;
		const field = fields.find((each) => known.has(each));
		if (field) return `${tool} takes ${field}`;
	}
	return undefined;
}
