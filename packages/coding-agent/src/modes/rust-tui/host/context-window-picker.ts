/**
 * `/context-window` with no arguments: a picker of working budgets that fit the current model, for this chat or saved as
 * the model's, the global or the project default. Each choice runs as the typed command would (`/context-window <args>`).
 */

import type { Bridge } from "../bridge.ts";

const PRESETS: readonly [string, number][] = [
	["64k", 64_000],
	["128k", 128_000],
	["200k", 200_000],
	["300k", 300_000],
	["500k", 500_000],
	["1m", 1_000_000],
];

/** The sizes below `capacity`, then `full` and `auto`, as `[label, argument]`. */
export function contextPresets(capacity: number): [string, string][] {
	return [
		...PRESETS.filter(([, tokens]) => tokens < capacity).map(([word]): [string, string] => [word, word]),
		[`full (${capacity.toLocaleString()} tokens)`, "full"],
		["auto (the saved default)", "auto"],
	];
}

/** The `/context-window` arguments the user picked, or undefined when dismissed. */
export async function pickContextWindow(bridge: Bridge): Promise<string | undefined> {
	const { model } = bridge.session;
	const capacity = bridge.port.invoke("getContextWindowLimit");
	if (!model || !capacity) return "size";
	const presets = contextPresets(capacity);
	const targets: [string, string][] = [
		[`Save as default for ${model.provider}/${model.id}…`, "--set-default --model"],
		["Save as global default…", "--set-default"],
		["Save as project default…", "--set-default --local"],
	];
	const now = model.contextWindow.toLocaleString();
	const options = [...presets.map(([label]) => `Use in this chat: ${label}`), ...targets.map(([label]) => label)];
	const choice = await bridge.ui.ui.select(`Working context for ${model.id} (now ${now} tokens)`, options);
	if (!choice) return undefined;
	const index = options.indexOf(choice);
	if (index < presets.length) return presets[index]?.[1];
	const [label, flags] = targets[index - presets.length] ?? [];
	if (!label || !flags) return undefined;
	const sizes = presets.map(([text]) => text.replace(/^auto .*/, "auto (clear this default)"));
	const size = await bridge.ui.ui.select(label.replace(/…$/, ""), sizes);
	const picked = size === undefined ? undefined : presets[sizes.indexOf(size)];
	return picked && `${picked[1]} ${flags}`;
}
