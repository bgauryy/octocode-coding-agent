import { modelWaitText, retryText } from "../../core/agent-session/model-wait.ts";
import { isRecord } from "@octocodeai/octocode-contracts/guards";
import { redactSecrets } from "@octocodeai/octocode-common/sanitize";
import { thoughtGist } from "../render/thought.ts";
import { contentText } from "../shared/util.ts";
import { toolHint } from "../../utils/tool-hint.ts";

export function assistantText(message: unknown): string | undefined {
	if (!isRecord(message) || message.role !== "assistant" || !Array.isArray(message.content)) return undefined;
	const text = contentText(message.content).trim();
	return text || undefined;
}

/** A reply's reasoning as trail lines: each thinking block's gist, then its narration when tool calls follow (a final answer is the report). */
export function replySteps(message: Record<string, unknown>): string[] {
	if (!Array.isArray(message.content)) return [];
	const steps: string[] = [];
	for (const part of message.content) {
		if (!isRecord(part)) continue;
		const gist =
			part.type === "thinking" && typeof part.thinking === "string" ? thoughtGist(part.thinking, true) : undefined;
		if (gist) steps.push(`✻ ${gist}`);
	}
	const narration = message.stopReason === "toolUse" ? assistantText(message) : undefined;
	if (narration) steps.push(`› ${redactSecrets(narration.replace(/\s+/g, " "))}`);
	return steps;
}

/** A call's own deadline in ms: its `timeout` argument (seconds), when it declares one. */
export function declaredTimeout(args: unknown): number | undefined {
	const seconds = isRecord(args) ? args.timeout : undefined;
	return typeof seconds === "number" && seconds > 0 ? seconds * 1000 : undefined;
}

export function describeToolCall(name: unknown, args: unknown): string {
	const hint = toolHint(args);
	return `→ ${String(name)}${hint ? ` ${hint}` : ""}`;
}

/** Show only the wait kind and duration, never an upstream reason or an arbitrary provider string. */
export function modelWaitLine(event: Record<string, unknown>, now: number): string {
	const cooldown = event.cooldown;
	if (
		isRecord(cooldown) &&
		typeof cooldown.until === "number" &&
		Number.isFinite(cooldown.until) &&
		cooldown.until > now
	) {
		const label =
			typeof cooldown.attempt === "number"
				? retryText(cooldown.attempt, typeof cooldown.maxAttempts === "number" ? cooldown.maxAttempts : 0)
				: "provider rate limit";
		return label + " · " + Math.ceil((cooldown.until - now) / 1000) + "s wait";
	}
	return typeof event.idleMs === "number" && Number.isFinite(event.idleMs) && event.idleMs > 0
		? modelWaitText(event.idleMs)
		: "";
}
