/** `/context` and `/context-window` budget controls over a `SlashPort`: this chat's budget and the saved defaults. */

import { getApplicationPort } from "../application/index.ts";
import { parseContextSize } from "../../utils/token-count.ts";
import { assertProjectWritable, type DefaultFlags, defaultTarget, parseDefaultFlags } from "./default-flags.ts";
import type { SlashPort } from "./port.ts";

type ContextHost = Pick<SlashPort, "session" | "select" | "showStatus" | "showWarning" | "render">;

/** The smallest saved budget the settings accept. */
const MINIMUM_DEFAULT = 8192;
const NO_MODEL = "Select a physical model with /model before choosing its context size.";

/** The size picker's answer: a token count, or undefined when dismissed. */
async function pickSize(host: ContextHost, title: string): Promise<number | undefined> {
	const session = host.session;
	const port = getApplicationPort(session);
	const sessionId = session.sessionManager.getSessionId();
	const selectedModel = session.model;
	const capacity = port.invoke("getContextWindowLimit");
	if (!capacity) throw new Error(NO_MODEL);
	const sizes = [8192, 16000, 32000, 64000, 128000, 200000, 256000, 512000, 1_000_000].filter(
		(size) => size < capacity,
	);
	const full = `Full model capacity — ${capacity.toLocaleString()} tokens`;
	const labels = [full, ...sizes.map((size) => `${size.toLocaleString()} tokens`)];
	const selection = await host.select(title, labels);
	if (!selection) return undefined;
	if (
		host.session !== session ||
		session.sessionManager.getSessionId() !== sessionId ||
		session.model !== selectedModel
	)
		throw new Error("Model or session changed while choosing context size. Reopen /context size.");
	return selection === full ? capacity : sizes[labels.indexOf(selection) - 1];
}

const usageLine = (name: string) =>
	`Usage: /${name} [size|reset|auto|full|<tokens>] [--set-default] [--local] [--model]. Examples: /${name} 128k, /${name} 1m --set-default --model.`;

/**
 * `/context [all|size|reset|auto|full|<tokens>] [--set-default] [--local] [--model]` (and `/context-window`, `name`):
 * without flags, this chat's budget; with them, the saved global, project or current-model default, which this chat
 * then follows. Returns false for the read-only report forms (no words, or `all`).
 */
export async function handleContextSize(host: ContextHost, args: string, name = "context"): Promise<boolean> {
	const flags = parseDefaultFlags(args);
	const word = flags.rest.join(" ").toLowerCase();
	if (!flags.persist && (!word || word === "all")) return false;
	const reset = word === "reset" || word === "auto";
	if (word && !reset && word !== "size" && word !== "full" && parseContextSize(word) === undefined) {
		host.showWarning(usageLine(name));
		return true;
	}
	if (flags.persist) return saveDefault(host, word, flags);
	const port = getApplicationPort(host.session);
	let tokens: number | undefined;
	if (word === "size") {
		tokens = await pickSize(host, `Context budget for this session (custom: /${name} 32k)`);
		if (tokens === undefined) return true;
	} else if (word === "full") {
		tokens = port.invoke("getContextWindowLimit");
		if (!tokens) throw new Error(NO_MODEL);
	} else if (!reset) tokens = parseContextSize(word);
	const applied = port.invoke("setContextWindow", tokens);
	const scope = tokens === undefined ? "the default working context" : "for this model in this session";
	host.showStatus(
		`Context budget: ${applied.toLocaleString()} tokens, ${scope}. Automatic compaction uses this budget. /${name} reset restores the default; /${name} full uses the whole capacity.`,
	);
	host.render();
	return true;
}

/** Save (or with `reset`/`auto` clear) the default the flags name, then let this chat follow it. */
async function saveDefault(host: ContextHost, word: string, flags: DefaultFlags): Promise<true> {
	const session = host.session;
	const settings = session.settingsManager;
	const model = session.model;
	const port = getApplicationPort(session);
	if (flags.scope === "project") assertProjectWritable(settings);
	if (flags.model && !model) throw new Error("No model is selected yet: choose one with /model first.");
	let budget: number | "full" | undefined;
	if (word === "full") budget = "full";
	else if (word === "size") {
		const picked = await pickSize(host, `Default context (${defaultTarget(flags, model)})`);
		if (picked === undefined) return true;
		budget = picked === port.invoke("getContextWindowLimit") ? "full" : picked;
	} else if (!word) {
		// No size: the budget this chat runs with now.
		const capacity = port.invoke("getContextWindowLimit");
		if (!capacity || !model) throw new Error(NO_MODEL);
		budget = model.contextWindow >= capacity ? "full" : model.contextWindow;
	} else if (word !== "reset" && word !== "auto") budget = parseContextSize(word);
	if (typeof budget === "number" && budget < MINIMUM_DEFAULT)
		throw new Error(`A saved context default must be at least ${MINIMUM_DEFAULT.toLocaleString()} tokens.`);
	const scope = flags.scope;
	if (flags.model && model) {
		if (budget === undefined) settings.removeModelContextBudget(model.provider, model.id, scope);
		else settings.setModelContextBudget(model.provider, model.id, budget, scope);
	} else settings.setContextBudget(budget, scope);
	const target = defaultTarget(flags, model);
	const saved =
		budget === undefined
			? `Cleared the ${target} default context.`
			: `Default context (${target}): ${budget === "full" ? "full capacity" : `${budget.toLocaleString()} tokens`}.`;
	// This chat drops its own choice and follows the saved defaults, unless a request is running.
	const idle = session.isIdle && !session.isCompacting && port.invoke("getContextWindowLimit") !== undefined;
	const applied = idle ? port.invoke("setContextWindow", undefined) : undefined;
	host.showStatus(
		applied === undefined
			? `${saved} Run /context reset when this request finishes to use it in this chat.`
			: `${saved} This chat now uses ${applied.toLocaleString()} tokens.`,
	);
	host.render();
	return true;
}
