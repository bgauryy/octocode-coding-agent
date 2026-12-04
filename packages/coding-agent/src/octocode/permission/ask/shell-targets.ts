import type { ToolInvocation } from "../../../core/features/types.ts";
import { shellTargetAccess } from "../file-access.ts";
import { type ActionClass, decide, type PermissionMode } from "../mode.ts";
import type { PermissionRequest } from "../request.ts";
import { shellDetail, shellMode, shellRefusal } from "../shell-mode.ts";
import type { SourceDecision } from "../source-policy/rules.ts";

/**
 * Where a shell command writes, and what each place adds to the call: a refusal in every mode (Octocode's state, a curated
 * memory file), the `shell.target` reason for a place no check can name, and `file.outside` for a write outside the
 * workspace or into a file a later session loads, which joins the dialog when the mode asks about it. The source policy's
 * own redirect and `tee` targets (with its rule verdicts) are read here; every other place the command writes is Rust's
 * reading of the command (`shell-mode.ts`).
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
	let request = start;
	const sourceTargets = source?.shellTargets ?? [];
	const places: Array<{ kind: string; raw: string }> = [...sourceTargets];
	const targetClasses = new Set<ActionClass>();
	const unplaced = (): void => {
		// One reason line per card, however many targets are unresolved; this is the only place that adds the reason.
		if (!request.reasons?.includes("shell.target"))
			request = {
				...request,
				reasons: [...(request.reasons ?? []), "shell.target"],
				reason: [request.reason, "Bash file target cannot be resolved before execution"].filter(Boolean).join("\n"),
			};
	};
	for (const target of sourceTargets) {
		const access = shellTargetAccess(target, cwd);
		if (access.refusal) return { refusal: access.refusal, request, classes: targetClasses };
		if (access.uncertain && !(source?.shellBroadAllowance && target.uncertain === "dynamic file target")) unplaced();
		if ((!target.allowed || access.protected) && !(source?.shellBroadAllowance && !access.protected) && access.action)
			targetClasses.add(access.action);
	}
	const written = invocation ? shellMode(invocation, cwd, mode, sourceTargets) : undefined;
	if (written) {
		const refusal = shellRefusal(written);
		if (refusal) return { refusal, request, classes: targetClasses };
		const found = shellDetail(written);
		if (found.reasons.includes("shell.target") && !(source?.shellBroadAllowance && found.dynamic)) unplaced();
		if (found.classes.includes("file.outside") && !(source?.shellBroadAllowance && !found.protected))
			targetClasses.add("file.outside");
		places.push(...found.targets.map((raw) => ({ kind: "write", raw })));
	}
	if (targetClasses.size)
		request = {
			...request,
			// Only a class that asks in this mode joins the dialog: one that is allowed anyway must not take its session answer away.
			also: [
				...new Set([...(request.also ?? []), ...[...targetClasses].filter((each) => decide(mode, each) === "ask")]),
			],
			what: [...request.what, ...places.map((target) => `${target.kind} ${target.raw}`)],
		};
	return { request, classes: targetClasses };
}
