import { Type } from "typebox";
import type { ToolDisplay } from "@octocodeai/octocode-contracts";
import type { AgentToolCallOutcome } from "@octocodeai/octocode-agent-core";
import type { FeatureSetup } from "../../../../core/features/index.ts";
import { renderPrompt } from "../../../../core/prompt-template.ts";
import { textResultDisplay } from "../../../render/display.ts";
import { timedTool } from "../../../render/rows.ts";
import { toolHeader } from "../../../render/tool.ts";
import { clip } from "../../../shared/text.ts";
import { isWorkspaceReader } from "../../../shared/local-reads.ts";
import { saveFullOutput } from "../../../shared/spill.ts";
import { untrustedResultOrigin } from "../../../permission/result-origin.ts";
import { type CallAnswer, CodemodeExecutors, type CodemodeOutcome, quickjsWasmPath } from "./pool.ts";
import { CODEMODE_LIMITS } from "./protocol.ts";
import { findOnPath } from "@octocodeai/octocode-common/find-on-path";
import type { ToolDisplayInput, ToolInvocation } from "../../../../core/features/types.ts";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { CodemodBlocks } from "./blocks.ts";
import { type ReadRule, workspaceFiles } from "./reader.ts";

/**
 * Where the command sandbox can run the executor: macOS, and Linux with bubblewrap. Elsewhere the tool is not offered,
 * since the executor never runs unsandboxed.
 */
const sandboxHost = (): boolean =>
	process.platform === "darwin" || (process.platform === "linux" && findOnPath("bwrap") !== undefined);

const NAME = "codemode";

/**
 * Tools a script cannot call: this one, and the ones that act on the conversation or other agents rather than on the
 * workspace. A script runs up to `CODEMODE_LIMITS.maxCalls` calls without a model turn between them, so a loop over
 * `agent` or `sendMessage` would start children or message peers past every per-turn guard.
 */
const NOT_FROM_SCRIPTS = new Set([
	NAME,
	"agent",
	"sendMessage",
	"coordinate",
	"askUser",
	"render",
	"notify",
	"compact",
]);

/** The model-facing result keeps this many characters: its start and its end. */
const RESULT_CHARS = 30_000;

const parameters = Type.Object({
	code: Type.String({ description: "Async function body: `await`, `return`" }),
	input: Type.Optional(Type.Any({ description: "JSON bound to `input`" })),
	use: Type.Optional(
		Type.Array(Type.String(), {
			description: "Saved blocks, called as `await name(input)`",
		}),
	),
	save_as: Type.Optional(Type.String({ description: "Save on success: lowercase-first JS name, ≤40 chars" })),
	description: Type.Optional(Type.String({ description: "With save_as: what the block does" })),
	timeout_ms: Type.Optional(
		Type.Integer({
			description: `ms, nested calls included: ${CODEMODE_LIMITS.minTimeoutMs}-${CODEMODE_LIMITS.maxTimeoutMs}, default ${CODEMODE_LIMITS.defaultTimeoutMs}`,
		}),
	),
});

interface CodemodeDetails {
	ok: boolean;
	ms: number;
	startMs: number;
	calls: number;
	truncated: boolean;
	/** Where outside text a nested call returned came from (`untrustedResultOrigin`): the result is fenced when set. */
	untrusted?: string[];
	/** The full result text, when the model's copy was cut. */
	fullOutput?: string;
}

/**
 * A nested call's result as a script sees it: the tool's structured result when it has one, failed or not (a `bash`
 * command that exits non-zero resolves to its `exit_code`), else its text, or a rejection with its text when it failed.
 */
function nestedAnswer(name: string, outcome: AgentToolCallOutcome): CallAnswer {
	if (outcome.result.structuredContent !== undefined) return { ok: true, value: outcome.result.structuredContent };
	const text = outcome.result.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
	if (outcome.isError) return { ok: false, error: text || `${name} failed` };
	return { ok: true, value: text };
}

/** The text of a nested result: an MCP envelope's text blocks, else the value as JSON. */
function pageText(value: unknown): string {
	const blocks = (value as { content?: unknown } | null)?.content;
	if (Array.isArray(blocks))
		return blocks
			.map((block) => {
				const text = (block as { text?: unknown } | null)?.text;
				return typeof text === "string" ? text : "";
			})
			.join("\n");
	return shown(value);
}

function shown(value: unknown): string {
	if (typeof value === "string") return value;
	try {
		return JSON.stringify(value, null, 2) ?? String(value);
	} catch {
		return String(value);
	}
}

function clipMiddle(text: string, limit: number): string {
	if (text.length <= limit) return text;
	const head = Math.floor(limit * 0.8);
	const tail = limit - head;
	return `${text.slice(0, head)}\n[… ${text.length - limit} characters left out …]\n${text.slice(-tail)}`;
}

/** The whole result: a status line, the script's output, then its return value or error. */
function fullText(outcome: CodemodeOutcome): string {
	const status = `${outcome.ok ? "Script completed" : "Script failed"} in ${outcome.ms} ms (${outcome.calls} call${outcome.calls === 1 ? "" : "s"})`;
	const parts = [status];
	if (outcome.output.length > 0) parts.push(outcome.output.join("\n"));
	if (outcome.truncated)
		parts.push(`[output past ${CODEMODE_LIMITS.maxOutputChars} characters was dropped: print less, or summarize]`);
	if (outcome.ok && outcome.value !== undefined) parts.push(`Returned:\n${shown(outcome.value)}`);
	if (!outcome.ok && outcome.error) parts.push(`Error: ${outcome.error}`);
	return parts.join("\n");
}

/** The first non-blank line of a script, the call's label. */
function firstCodeLine(args: unknown): string {
	const raw = (args as { code?: unknown } | undefined)?.code;
	return (
		(typeof raw === "string" ? raw : "")
			.split("\n")
			.find((line) => line.trim().length > 0)
			?.trim() ?? ""
	);
}

/** `Codemode(<first line of the script>)`, then the status line as the outcome and the script's output under it. */
export function codemodeDisplay(input: ToolDisplayInput): ToolDisplay {
	const first = clip(firstCodeLine(input.args), 80);
	return textResultDisplay(
		{ title: "Codemode", ...(first ? { summary: first } : {}), kind: "execute", blocks: [] },
		input,
	);
}

/**
 * The `codemode` tool: one model-written JavaScript script per call, run by a sandboxed QuickJS-in-Wasm executor
 * (`pool.ts`, `executor.ts`). A script's only capabilities are reading workspace files through the host's checks
 * (`reader.ts`) and calling the session's tools through `ctx.executeTool`, where each call meets the same validation,
 * permissions and hooks as a direct one. Offered in every main session on a host the sandbox runs on, when
 * `quickjs.wasm` is found; where the sandbox then cannot start, the call fails without running the script.
 */
export function registerCodemode(
	api: FeatureSetup,
	sourcePolicy: () => { evaluate(invocation: ToolInvocation, cwd: string): { decision: ReturnType<ReadRule> } },
): void {
	if (!sandboxHost()) return;
	const wasm = quickjsWasmPath();
	if (!wasm) return;
	// A script's `fs.read` meets the session's rules as a `read` call of that file would.
	const readRule: ReadRule = (file, cwd) =>
		sourcePolicy().evaluate({ active: true, toolCallId: "codemode-read", toolName: "read", input: { path: file } }, cwd)
			.decision;
	let executors: CodemodeExecutors | undefined;
	api.bus.on("session_shutdown", async () => {
		executors?.close();
		executors = undefined;
	});
	api.tools.register(
		timedTool({
			name: NAME,
			// Main session only: declared after the tools every role shares, so children still read the cached prefix.
			roleVariant: true,
			label: "Codemode",
			exposure: "model-only",
			// The script changes nothing itself: each tool it calls is checked as that tool.
			effect: { kind: "read" },
			promptSnippet: renderPrompt("tools/codemode/snippet.md"),
			description:
				"JavaScript with async `fs.read|readJson|list|exists` (workspace), `await tools.<name>(args)` (full names, `ALL_TOOLS`), `print`, `json(r)` (unwrap MCP), `paged(name,args,max)` (follow `next`), `describe(name)`/`search(words)` (schemas), `blocks()`. For loops and filtering. Use `bash` for builds.",
			parameters,
			async execute(_id, params, signal, _onUpdate, ctx) {
				const { code: body, timeout_ms, use, save_as, description: blockNote, input } = params;
				const store = new CodemodBlocks(ctx.cwd);
				// Reject invalid names and oversized saves before running a script that may change files.
				let file: ReturnType<CodemodBlocks["render"]> | undefined;
				try {
					if (save_as !== undefined) file = store.render(save_as, body, blockNote ?? "");
				} catch (error) {
					return { content: [{ type: "text", text: errorMessage(error) }], details: {}, isError: true };
				}
				const defined = store.definitions(use ?? []);
				if ("missing" in defined)
					return {
						content: [{ type: "text", text: `no saved block is named ${defined.missing}; \`blocks()\` lists them` }],
						details: {},
						isError: true,
					};
				const code = `const input = ${JSON.stringify(input ?? null)};${defined.source ? `\n${defined.source}` : ""}\n${body}`;
				const open = new Set<string>();
				executors ??= new CodemodeExecutors(ctx.cwd, wasm);
				const tools = ctx.tools.map((tool) => tool.name).filter((name) => !NOT_FROM_SCRIPTS.has(name));
				const callable = new Set(tools);
				const files = workspaceFiles(ctx.cwd, readRule);
				const untrusted = new Set<string>();
				const outcome = await executors.run(
					{
						code,
						tools,
						timeoutMs: Math.max(timeout_ms ?? CODEMODE_LIMITS.defaultTimeoutMs, CODEMODE_LIMITS.minTimeoutMs),
					},
					async (name, args, callSignal): Promise<CallAnswer> => {
						if (name === "fs.read") return { ok: true, value: files.read(args, callSignal) };
						if (name === "fs.list") return { ok: true, value: files.list(args, callSignal) };
						if (name === "fs.exists") return { ok: true, value: files.exists(args, callSignal) };
						if (name === "meta.blocks") return { ok: true, value: store.list(callSignal) };
						if (name === "meta.describe" || name === "meta.search") {
							const entries = ctx.tools.filter((tool) => callable.has(tool.name));
							if (name === "meta.describe") {
								const found = entries.find((tool) => tool.name === (args as { name?: string }).name);
								return found
									? {
											ok: true,
											value: { name: found.name, description: found.description, parameters: found.parameters },
										}
									: { ok: false, error: `no callable tool is named ${(args as { name?: string }).name}` };
							}
							const words = ((args as { query?: string }).query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
							const hits = entries.filter((tool) => {
								const hay = `${tool.name} ${tool.description}`.toLowerCase();
								return words.every((word) => hay.includes(word));
							});
							return {
								ok: true,
								value: hits
									.slice(0, 20)
									.map((tool) => ({ name: tool.name, description: tool.description.slice(0, 160) })),
							};
						}
						if (!callable.has(name)) return { ok: false, error: `no callable tool is named ${name}` };
						const nested = await ctx.executeTool(name, args, { signal: callSignal });
						// Outside text the script may print is fenced as the nested result itself would be.
						const origin =
							name.startsWith("mcp__") && isWorkspaceReader(name)
								? undefined
								: untrustedResultOrigin(name, args, nested.result.details);
						if (origin) untrusted.add(origin);
						const cursor = (args as { cursor?: unknown } | undefined)?.cursor;
						if (typeof cursor === "string") open.delete(cursor);
						const answer = nestedAnswer(name, nested);
						if (answer.ok)
							for (const m of pageText(answer.value).matchAll(/"next":\{"tool":"[^"]*","input":\{"cursor":"([^"]+)"/g))
								open.add(m[1]);
						return answer;
					},
					signal,
				);
				let saveFailure: string | undefined;
				if (outcome.ok && file) {
					const written = await ctx.executeTool(
						"file",
						{ queries: [{ type: "write", path: file.path, content: file.content }], reason: "save a codemode block" },
						{ signal },
					);
					if (written.isError)
						saveFailure =
							written.result.content
								.map((b) => (b.type === "text" ? b.text : ""))
								.join(" ")
								.trim() || "file write failed";
				}
				const unread =
					open.size > 0
						? `\n[note: ${open.size} nested result${open.size === 1 ? " has" : "s have"} more pages (next cursor) this script did not read; counts may be partial: use paged(name, args)]`
						: "";
				const whole =
					fullText(outcome) +
					unread +
					(outcome.ok && save_as
						? saveFailure
							? `\n[block ${save_as} was not saved: ${saveFailure}]`
							: `\n[saved block ${save_as}: use:["${save_as}"], then await ${save_as}(input)]`
						: "");
				const saved = whole.length > RESULT_CHARS ? saveFullOutput(whole, NAME) : undefined;
				const text = saved
					? `${clipMiddle(whole, RESULT_CHARS - 200)}\n[the whole result, ${whole.length} characters: ${saved}]`
					: clipMiddle(whole, RESULT_CHARS);
				const details: CodemodeDetails = {
					ok: outcome.ok && saveFailure === undefined,
					ms: outcome.ms,
					startMs: outcome.startMs,
					calls: outcome.calls,
					truncated: outcome.truncated,
					...(untrusted.size > 0 ? { untrusted: [...untrusted] } : {}),
					...(saved ? { fullOutput: saved } : {}),
				};
				// A failed script is still a result: its details carry the origins its fence needs.
				return { content: [{ type: "text", text }], details, ...(details.ok ? {} : { isError: true }) };
			},
			display: codemodeDisplay,
			renderCall(args, theme, context) {
				return toolHeader(theme, context, "Codemode", clip(firstCodeLine(args), 80));
			},
		}) as never,
	);
}
