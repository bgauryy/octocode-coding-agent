/**
 * The line protocol between the `codemode` tool and its executor process: one JSON object per line on the child's stdin
 * and stdout. Each side parses every line it receives; a line that does not parse ends the run (`tool.ts` kills the
 * child), so a confused or compromised executor cannot make the host act on a malformed request.
 */

/** The environment variable naming the `quickjs.wasm` file; the host sets it, nothing else is inherited. */
export const EXECUTOR_WASM_ENV = "OCTOCODE_CODEMODE_WASM";

/** The internal CLI command that starts the executor process (`cli.ts`). */
export const EXECUTOR_COMMAND = "__codemode-executor";

/** Bounds both sides apply. */
export const CODEMODE_LIMITS = {
	/** A longer line from the child ends its script: no tool argument or output is that large. */
	maxLineChars: 32 * 1024 * 1024,
	defaultTimeoutMs: 30_000,
	/** A shorter `timeout_ms` is raised to this: the schema states the range, strict sampling cannot enforce a minimum. */
	minTimeoutMs: 100,
	maxTimeoutMs: 300_000,
	/** QuickJS's own allocator limit. */
	heapBytes: 64 * 1024 * 1024,
	/** The Wasm memory maximum written into the module (`wasm-memory-cap.ts`): a ceiling above the allocator limit. */
	wasmMaxBytes: 96 * 1024 * 1024,
	/** Output characters a script keeps; later output is dropped and the result says so. */
	maxOutputChars: 2_000_000,
	/** Tool and file calls one script may make. */
	maxCalls: 1_000,
	/** Largest file `fs.read` returns. */
	maxReadBytes: 16 * 1024 * 1024,
	/** Most entries `fs.list` and `meta.blocks` return; a larger folder is refused. */
	maxListEntries: 10_000,
} as const;

/** Host to executor. `call` numbers a script's calls from 0. */
export type HostMessage =
	| { type: "run"; code: string; tools: string[]; timeoutMs: number }
	| { type: "result"; call: number; ok: true; value: unknown }
	| { type: "result"; call: number; ok: false; error: string };

/** Executor to host. `fs.read`, `fs.list` and `fs.exists` arrive as calls named so; tool names never hold a dot. */
export type ExecutorMessage =
	| { type: "ready" }
	| { type: "call"; call: number; name: string; args: unknown }
	| {
			type: "done";
			ok: boolean;
			value?: unknown;
			error?: string;
			output: string[];
			truncated: boolean;
			calls: number;
			ms: number;
	  };

function record(line: string): Record<string, unknown> | undefined {
	if (line.length > CODEMODE_LIMITS.maxLineChars) return undefined;
	try {
		const value: unknown = JSON.parse(line);
		return typeof value === "object" && value !== null && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

const callNumber = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** A line the executor wrote, or undefined when it is not a message the host accepts. */
export function executorMessage(line: string): ExecutorMessage | undefined {
	const m = record(line);
	if (!m) return undefined;
	if (m.type === "ready") return { type: "ready" };
	if (m.type === "call")
		return callNumber(m.call) && typeof m.name === "string" && m.name.length > 0 && m.name.length <= 256
			? { type: "call", call: m.call, name: m.name, args: m.args }
			: undefined;
	if (m.type !== "done") return undefined;
	const output = m.output;
	if (
		typeof m.ok !== "boolean" ||
		!Array.isArray(output) ||
		!output.every((item) => typeof item === "string") ||
		typeof m.truncated !== "boolean" ||
		!callNumber(m.calls) ||
		typeof m.ms !== "number" ||
		(m.error !== undefined && typeof m.error !== "string")
	)
		return undefined;
	return {
		type: "done",
		ok: m.ok,
		...(m.value !== undefined ? { value: m.value } : {}),
		...(typeof m.error === "string" ? { error: m.error } : {}),
		output,
		truncated: m.truncated,
		calls: m.calls,
		ms: m.ms,
	};
}

/** A line the host wrote, or undefined when it is not a message the executor accepts. */
export function hostMessage(line: string): HostMessage | undefined {
	const m = record(line);
	if (!m) return undefined;
	if (m.type === "run")
		return typeof m.code === "string" &&
			Array.isArray(m.tools) &&
			m.tools.every((name) => typeof name === "string") &&
			typeof m.timeoutMs === "number" &&
			m.timeoutMs > 0
			? { type: "run", code: m.code, tools: m.tools, timeoutMs: m.timeoutMs }
			: undefined;
	if (m.type !== "result" || !callNumber(m.call)) return undefined;
	if (m.ok === true) return { type: "result", call: m.call, ok: true, value: m.value };
	return m.ok === false && typeof m.error === "string"
		? { type: "result", call: m.call, ok: false, error: m.error }
		: undefined;
}
