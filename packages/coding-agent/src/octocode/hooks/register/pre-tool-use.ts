import { rewriteClaudeBash } from "../../tool-input/claude-bash.ts";
import { parsePatch } from "../../tool-input/codex-patch/patch.ts";
import { validateChangeInput } from "../../tool-input/file-input.ts";
import { isChangeTool } from "../../../core/tools/tool-names.ts";
import { rewriteCodexCommand } from "../rewrite.ts";
import { validateToolArguments } from "@octocodeai/octocode-ai";
import type { FeatureSetup } from "../../../core/features/index.ts";
import { rewriteFileQuery } from "../../tool-input/claude-file.ts";
import { say } from "../../shared/commands.ts";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { commandsFor, hookCalls } from "../config/calls.ts";
import { ifFilter } from "../config/if-filter.ts";
import { CODEX_PATCH_NAMES, type EditProjector, projectCodexPatch, rewriteCodexPatch } from "../patch.ts";
import type { HookProtocol } from "../catalog.ts";
import { hookContext } from "../context-message.ts";
import { combineVerdicts, firstRewrite } from "../verdicts.ts";
import { gatePolicy } from "./event-policy.ts";
import { CONTEXT_TYPE, type Dispatch, type HookSession, type HooksView } from "./types.ts";
import { stringOrEmpty } from "../../shared/util.ts";

/** A PreToolUse hook that gave no answer: the tool call goes ahead unless the hook is `failClosed`. */
export const preToolUsePolicy = gatePolicy("PreToolUse", "tool", (payload) => stringOrEmpty(payload.tool_name));

/**
 * Native and Claude file hooks run once per query. Codex receives one whole-batch apply_patch call.
 * All pre-call decisions run in parallel; any denial blocks the native batch.
 *
 * A hook that cannot see a call losslessly (a canonical patch for a per-query hook, a native edit for an apply_patch
 * hook without a verified read) fails open like a crashed hook: the call runs without it, with a warning that names
 * what was skipped. Only a hook that opted into `failClosed` denies the call instead.
 */
/** Whether a matching Codex apply_patch PreToolUse hook asked to deny calls it cannot judge. */
const codexFailsClosed = (session: HookSession): boolean =>
	commandsFor(session.config, "PreToolUse", CODEX_PATCH_NAMES).some(
		(hook) => hook.protocol === "codex" && hook.failClosed,
	);

export const preToolUseGate =
	(
		api: FeatureSetup,
		dispatch: Dispatch,
		session: HookSession,
		patches: Map<string, string>,
		projectEdit?: EditProjector,
	): HooksView["preToolUse"] =>
	async (event, ctx) => {
		const snapshots = projectEdit ? { projectEdit, cwd: ctx.cwd } : undefined;
		if (isChangeTool(event.toolName)) {
			try {
				validateChangeInput(event.toolName, event.input);
			} catch (error) {
				return { block: true, reason: errorMessage(error) };
			}
		}
		if (event.toolName === "file" && typeof event.input.patch === "string") {
			try {
				const patch = parsePatch(event.input.patch);
				const perQuery = commandsFor(session.config, "PreToolUse", [
					"file",
					"Edit",
					"MultiEdit",
					"Write",
					"Delete",
				]).filter((h) => h.protocol !== "codex");
				if (patch.hunks.some((h) => h.kind === "update") && perQuery.length) {
					const message =
						"Canonical Update/Move patches cannot be represented losslessly to matching native or Claude PreToolUse hooks";
					if (perQuery.some((h) => h.failClosed)) return { block: true, reason: `${message}; use native file queries` };
					say(ctx, `${message}; they were skipped for this call.`, "warning");
				}
			} catch (error) {
				return { block: true, reason: errorMessage(error) };
			}
		}
		const calls = hookCalls(event.toolName, event.input, ctx.cwd);
		const dispatches = isChangeTool(event.toolName)
			? calls.flatMap((call, index) =>
					(["octocode", "claude"] as const).map((protocol) => ({ ...call, index, protocol })),
				)
			: calls.map((call, index) => ({ ...call, index, protocol: undefined as HookProtocol | undefined }));
		const codexGate =
			isChangeTool(event.toolName) &&
			commandsFor(session.config, "PreToolUse", CODEX_PATCH_NAMES).some((hook) => hook.protocol === "codex");
		const codexPost =
			isChangeTool(event.toolName) &&
			commandsFor(session.config, "PostToolUse", CODEX_PATCH_NAMES).some((hook) => hook.protocol === "codex");
		if (codexGate || codexPost) {
			try {
				const command = projectCodexPatch(event.input, snapshots);
				patches.set(event.toolCallId, command);
				if (codexGate)
					dispatches.push({
						names: CODEX_PATCH_NAMES,
						tool_name: "apply_patch",
						tool_input: { command },
						index: -1,
						protocol: "codex",
					});
			} catch (error) {
				const reason = `Cannot run matching Codex apply_patch hook: ${errorMessage(error)}`;
				if (codexGate && codexFailsClosed(session)) return { block: true, reason };
				say(ctx, `${reason}; the hook was skipped for this call.`, "warning");
			}
		}
		const verdicts = await Promise.all(
			dispatches.map((call) =>
				dispatch(
					ctx,
					"PreToolUse",
					call.names,
					() => ({
						tool_use_id: event.toolCallId,
						tool_name: call.tool_name,
						octocode_tool_name: event.toolName,
						tool_input: call.tool_input,
					}),
					ctx.signal,
					call.protocol,
					ifFilter(event.toolName, event.input, ctx.cwd, call.index >= 0 ? call.index : undefined),
				),
			),
		);
		const block = verdicts.find((verdict) => verdict.block)?.block;
		if (block) return { block: true, reason: `Blocked by a PreToolUse hook: ${block}` };
		const rewrite = firstRewrite(verdicts);
		let rewritten = false;
		if (rewrite?.updatedInput) {
			if (event.origin === "user" || (!isChangeTool(event.toolName) && calls.length !== 1))
				return {
					block: true,
					reason: "Input rewrite requires an unavailable reverse adapter for this tool; call not executed",
				};
			const definition = api.tools.getAll().find((tool) => tool.name === event.toolName);
			if (!definition) return { block: true, reason: "Cannot validate rewritten input for an unknown tool" };
			try {
				let replacement: Record<string, unknown> = rewrite.updatedInput;
				let codexRewrite: Parameters<typeof rewriteCodexPatch>[1] | undefined;
				if (event.toolName === "bash" && rewrite.updatedInputProtocol === "codex")
					replacement = rewriteCodexCommand(event.input, rewrite.updatedInput);
				if (event.toolName === "bash" && rewrite.updatedInputProtocol === "claude")
					replacement = rewriteClaudeBash(event.input, rewrite.updatedInput);
				if (isChangeTool(event.toolName)) {
					codexRewrite = verdicts.find(
						(verdict) => verdict.updatedInputProtocol === "codex" && verdict.updatedInput,
					)?.updatedInput;
					if (
						codexRewrite &&
						verdicts.some((verdict) => verdict.updatedInput && verdict.updatedInputProtocol !== "codex")
					)
						throw new Error("Conflicting source-profile file rewrites; call not executed");
					if (codexRewrite) {
						replacement = rewriteCodexPatch(event.input, codexRewrite);
					} else if (verdicts.some((verdict) => verdict.updatedInput && verdict.updatedInputProtocol === "claude")) {
						replacement = structuredClone(event.input);
						for (const [index, verdict] of verdicts.entries())
							if (verdict.updatedInput) {
								if (verdict.updatedInputProtocol !== "claude") throw new Error("Unsupported file rewrite profile");
								replacement = rewriteFileQuery(replacement, dispatches[index].index, verdict.updatedInput);
							}
					} else if (verdicts.some((verdict) => verdict.updatedInput && verdict.updatedInputProtocol !== "octocode")) {
						throw new Error("Unsupported file rewrite profile");
					}
				}
				const validated = validateToolArguments(
					definition,
					{
						type: "toolCall",
						id: event.toolCallId,
						name: event.toolName,
						arguments: replacement as Parameters<typeof validateToolArguments>[1]["arguments"],
					},
					definition.prepareArguments?.bind(definition),
				);
				if (isChangeTool(event.toolName)) {
					validateChangeInput(event.toolName, validated);
					if (typeof validated.patch === "string") parsePatch(validated.patch);
					if (codexGate || codexPost) {
						try {
							patches.set(
								event.toolCallId,
								// rewriteCodexPatch above refused a rewrite whose command is not a string.
								codexRewrite ? (codexRewrite.command as string) : projectCodexPatch(validated, snapshots),
							);
						} catch (error) {
							patches.delete(event.toolCallId);
							if (codexGate && codexFailsClosed(session)) throw error;
							say(ctx, `Codex apply_patch hooks skipped for the rewritten call: ${errorMessage(error)}`, "warning");
						}
					}
				}
				for (const key of Object.keys(event.input)) delete (event.input as Record<string, unknown>)[key];
				Object.assign(event.input, validated);
				rewritten = true;
			} catch (error) {
				return { block: true, reason: `Invalid hook input rewrite: ${errorMessage(error)}` };
			}
		}
		const { context, ask } = combineVerdicts(verdicts, { separateCalls: true, uncappedContext: true });
		if (context && !ctx.signal?.aborted) {
			await api.session.sendMessage(
				{
					customType: CONTEXT_TYPE,
					content: hookContext("PreToolUse", context),
					display: false,
				},
				{ triggerTurn: false },
			);
		}
		return ask || rewritten ? { ...(ask ? { ask } : {}), ...(rewritten ? { rewritten: true } : {}) } : undefined;
	};
