import { redactSecrets, visibleControls } from "@octocodeai/octocode-common/sanitize";
import type { FeatureSetup } from "../../../core/features/index.ts";
import { isChangeTool } from "../../../core/tools/tool-names.ts";
import { hookCalls } from "../config/calls.ts";
import { ifFilter } from "../config/if-filter.ts";
import { backgroundObserver } from "./background-observer.ts";
import type { EventPolicy } from "./event-policy.ts";
import type { Dispatch, HooksView, ReportFailure } from "./types.ts";

/** PermissionDenied hooks run in the background: a slow one holds nothing up. */
export const permissionDeniedPolicy: EventPolicy = { quietSlow: true };

/** Refusals remembered so one tool call fires its hooks once, however many places record the refusal. */
const REMEMBERED_REFUSALS = 256;

/**
 * PermissionDenied observers: one run per projected call of a tool call the permission system refused (a `file` call is
 * one per query, as for PostToolUse), matched on the tool name. They never change the refusal: the call is already
 * refused when they start, and their output is not read. A tool call fires once, whichever refusal path reports it.
 */
export function permissionDeniedHook(
	api: FeatureSetup,
	runner: { dispatch: Dispatch; reportFailure: ReportFailure },
): HooksView["permissionDenied"] {
	const observer = backgroundObserver(api, runner);
	const fired = new Set<string>();
	return (denial, ctx) => {
		if (denial.toolCallId) {
			if (fired.has(denial.toolCallId)) return;
			fired.add(denial.toolCallId);
			if (fired.size > REMEMBERED_REFUSALS) fired.delete(fired.values().next().value as string);
		}
		const reason = redactSecrets(visibleControls(denial.reason));
		for (const [index, call] of hookCalls(denial.toolName, denial.input, ctx.cwd).entries())
			void observer.start(
				ctx,
				"PermissionDenied",
				call.names,
				() => ({
					tool_use_id: denial.toolCallId ?? "",
					tool_name: call.tool_name,
					octocode_tool_name: denial.toolName,
					tool_input: call.tool_input,
					reason,
				}),
				ifFilter(denial.toolName, denial.input, ctx.cwd, isChangeTool(denial.toolName) ? index : undefined),
			);
	};
}
