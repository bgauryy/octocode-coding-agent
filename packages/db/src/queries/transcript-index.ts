import { isRecord } from "@octocodeai/octocode-contracts/guards";

/**
 * What the transcript index files for one stored entry line (`transcript-search.ts`): the text its readers search, the
 * tool names, and the paths it names, each truncated so one entry stays small. A message's text, the tool calls an
 * assistant emitted (name and arguments) and a tool result's text are searchable; thinking, images and entries that are
 * no messages are not. The session codec already removed credentials from the line.
 */

export interface IndexedEntry {
	/** `user`, `assistant`, `toolResult` or `custom`. */
	role: string;
	time?: string;
	body: string;
	tool: string;
	paths: string;
}

/** Characters of one entry's text kept from its start. */
const HEAD_CHARS = 6_000;
/** Characters kept from the end of a tool result, where an error message usually sits. */
const TAIL_CHARS = 1_500;
/** Characters of one tool call's arguments kept. */
const ARGS_CHARS = 2_000;
/** Paths kept per entry. */
const MAX_PATHS = 60;
/** Lines longer than this are not scanned for paths. */
const PATH_SCAN_CHARS = 20_000;

/**
 * A file name with an extension, or a slash-separated path: `harness-document.ts`, `packages/mcp/`, `./a/b.c`. Spaces
 * end a path, so a quoted path with spaces yields its parts, which the unicode61 tokenizer would split anyway.
 * The lookbehinds keep a match from restarting inside a word-character run, which would make a long unbroken token
 * quadratic.
 */
const PATH = /(?<![\w@~.+-])(?:[\w@~.+-]+\/)+[\w@.+-]*|(?<![\w@+-])[\w@+-]+(?:\.[A-Za-z][\w+-]{0,9})+/g;

/** `text` cut to its head, and for a result its tail too, so a long output keeps both ends. */
function clip(text: string, tail: boolean): string {
	if (text.length <= HEAD_CHARS + (tail ? TAIL_CHARS : 0)) return text;
	return tail ? `${text.slice(0, HEAD_CHARS)} … ${text.slice(-TAIL_CHARS)}` : text.slice(0, HEAD_CHARS);
}

function collectPaths(text: string, into: Set<string>): void {
	if (into.size >= MAX_PATHS) return;
	for (const [found] of text.slice(0, PATH_SCAN_CHARS).matchAll(PATH)) {
		into.add(found);
		if (into.size >= MAX_PATHS) return;
	}
}

/** The strings inside call arguments, however nested: every one may name a file. */
function* strings(value: unknown, depth = 0): Generator<string> {
	if (typeof value === "string") yield value;
	else if (depth < 4 && Array.isArray(value)) for (const item of value.slice(0, 50)) yield* strings(item, depth + 1);
	else if (depth < 4 && isRecord(value))
		for (const item of Object.values(value).slice(0, 50)) yield* strings(item, depth + 1);
}

/** The indexable text of the stored entry line `json`; undefined for an entry with none (not a message, unparsable). */
export function indexedEntry(json: string): IndexedEntry | undefined {
	let entry: unknown;
	try {
		entry = JSON.parse(json);
	} catch {
		return undefined;
	}
	if (!isRecord(entry)) return undefined;
	const time = typeof entry.timestamp === "string" ? { time: entry.timestamp } : {};
	const message = entry.type === "message" && isRecord(entry.message) ? entry.message : undefined;
	if (entry.type !== "custom_message" && !message) return undefined;
	const role = message ? (typeof message.role === "string" ? message.role : "unknown") : "custom";
	const content = message ? message.content : entry.content;
	const texts: string[] = [];
	const tools: string[] = [];
	const paths = new Set<string>();
	for (const part of typeof content === "string"
		? [{ type: "text", text: content }]
		: Array.isArray(content)
			? content
			: []) {
		if (!isRecord(part)) continue;
		if (part.type === "text" && typeof part.text === "string") {
			texts.push(role === "toolResult" ? clip(part.text, true) : clip(part.text, false));
			if (role !== "toolResult") collectPaths(part.text, paths);
		} else if (part.type === "toolCall" && typeof part.name === "string") {
			tools.push(part.name);
			const args = JSON.stringify(part.arguments ?? {});
			texts.push(`${part.name} ${args.length > ARGS_CHARS ? args.slice(0, ARGS_CHARS) : args}`);
			for (const text of strings(part.arguments)) collectPaths(text, paths);
		}
	}
	if (role === "toolResult") {
		tools.push(typeof message?.toolName === "string" ? message.toolName : "unknown");
		if (message?.isError === true) tools.push("error");
	}
	const body = texts.join("\n");
	if (!body && tools.length === 0) return undefined;
	return { role, ...time, body, tool: tools.join(" "), paths: [...paths].join(" ") };
}
