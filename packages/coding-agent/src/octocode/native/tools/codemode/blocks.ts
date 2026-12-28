import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { workspaceAgentDir } from "../../../shared/home.ts";
import { CODEMODE_LIMITS } from "./protocol.ts";

/**
 * Saved building blocks: a script body kept as `<workspace>/.octocode/agent/codemods/<name>.js` and offered to later
 * scripts as `await <name>(input)`. The first line is `// <description>`. A block is plain script text, so it runs in
 * the same sandbox and every tool it calls meets the same permission checks as a direct call.
 */
const NAME = /^[a-z][A-Za-z0-9_]{0,39}$/;
const MAX_BYTES = 64 * 1024;
/** Names a block may not take: the script's own globals. */
const RESERVED = new Set(["tools", "fs", "print", "console", "json", "paged", "describe", "search", "blocks", "input"]);

// A block becomes a const binding inside a strict async function.
const RESERVED_BINDINGS = new Set(
	(
		"arguments await break case catch class const continue debugger default delete do else enum eval export extends " +
		"false finally for function if implements import in instanceof interface let new null package private protected " +
		"public return static super switch this throw true try typeof var void while with yield"
	).split(" "),
);

export interface BlockInfo {
	name: string;
	description: string;
}

function checkBlockName(name: string): string | undefined {
	if (!NAME.test(name)) return `a block name is a camelCase identifier of at most 40 characters, got "${name}"`;
	if (RESERVED_BINDINGS.has(name)) return `"${name}" is reserved in JavaScript; pick another block name`;
	if (RESERVED.has(name)) return `"${name}" is a script global; pick another block name`;
	return undefined;
}

export class CodemodBlocks {
	private readonly folder: string;

	constructor(workspace: string) {
		this.folder = join(workspaceAgentDir(workspace), "codemods");
	}

	/** The file a block is saved as; the caller writes it through the `file` tool so the permission mode decides. */
	render(name: string, body: string, description: string): { path: string; content: string } {
		const bad = checkBlockName(name);
		if (bad) throw new Error(bad);
		if (Buffer.byteLength(body) > MAX_BYTES) throw new Error(`a block is at most ${MAX_BYTES} bytes`);
		const line = description.replace(/\s+/g, " ").trim() || name;
		return { path: join(this.folder, `${name}.js`), content: `// ${line}\n${body}\n` };
	}

	list(signal?: AbortSignal): BlockInfo[] {
		signal?.throwIfAborted();
		if (!existsSync(this.folder)) return [];
		return readdirSync(this.folder)
			.filter((file) => file.endsWith(".js") && checkBlockName(file.slice(0, -3)) === undefined)
			.sort()
			.slice(0, CODEMODE_LIMITS.maxListEntries)
			.map((file) => {
				signal?.throwIfAborted();
				const first = readFileSync(join(this.folder, file), "utf8").split("\n", 1)[0] ?? "";
				return { name: file.slice(0, -3), description: first.replace(/^\/\/\s*/, "") };
			});
	}

	/** The source that defines each named block as an async function of `input`, or the first name that is not saved. */
	definitions(names: readonly string[]): { source: string } | { missing: string } {
		const parts: string[] = [];
		for (const name of new Set(names)) {
			const bad = checkBlockName(name);
			const file = join(this.folder, `${name}.js`);
			if (bad || !existsSync(file)) return { missing: name };
			parts.push(`const ${name} = async (input) => {\n${readFileSync(file, "utf8")}\n};`);
		}
		return { source: parts.join("\n") };
	}
}
