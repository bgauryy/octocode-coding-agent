import type { ToolInvocation } from "../../../core/features/types.ts";
import type { ActionClass, PermissionMode } from "../mode.ts";
import type { PermissionRequest } from "../request.ts";
import { shellDetail, shellMode, shellRefusal } from "../shell-mode.ts";
import type { SourceDecision } from "../source-policy/rules.ts";

/**
 * What the places a shell command reads and writes add to the call, as Rust decides them (`shell-mode.ts`): a refusal in
 * every mode (Octocode's state, a curated memory file), the `shell.target` reason for a place no check can name, and the
 * classes (`file.outside`, `read.outside`, `shell.catastrophic`, `shell.publish`) that join the dialog when they ask in
 * the mode. Here the answer is worded into the request: the reason line and the places the dialog lists. `classes` are
 * the ones a source rule that allows Bash does not answer; it does answer `shell.publish`, as an allow of the command.
 */
export function shellTargets(
	start: PermissionRequest,
	call: {
		source: SourceDecision | undefined;
		invocation: ToolInvocation | undefined;
		cwd: string;
		mode: PermissionMode;
	},
): { refusal?: string; request: PermissionRequest; classes: Set<ActionClass> } {
	const { source, invocation, cwd, mode } = call;
	const answer = invocation ? shellMode(invocation, cwd, mode, source) : undefined;
	if (!answer) return { request: start, classes: new Set(start.targetClasses) };
	const refusal = shellRefusal(answer);
	if (refusal) return { refusal, request: start, classes: new Set() };
	const found = shellDetail(answer);
	let request = start;
	// One reason line per card, however many targets are unresolved; this is the only place that adds the reason.
	if (found.reasons.includes("shell.target") && !request.reasons?.includes("shell.target"))
		request = {
			...request,
			reasons: [...(request.reasons ?? []), "shell.target"],
			reason: [request.reason, "Bash file target cannot be resolved before execution"].filter(Boolean).join("\n"),
		};
	const classes = new Set([...(start.targetClasses ?? []), ...(found.classes as ActionClass[])]);
	if (classes.size)
		request = {
			...request,
			targetClasses: [...classes],
			also: [...new Set([...(request.also ?? []), ...(found.asks as ActionClass[])])],
			what: [...request.what, ...found.places.map((place) => `${place.kind} ${place.raw}`)],
		};
	classes.delete("shell.publish");
	return { request, classes };
}
