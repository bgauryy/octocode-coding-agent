/** The `--set-default [--local] [--model]` flags `/effort`, `/context` and `/context-window` share. */

import type { SettingsManager } from "../settings-manager.ts";

export interface DefaultFlags {
	/** Save the value as a default, not only for this chat. `--local` or `--model` imply it. */
	persist: boolean;
	/** `--local`/`--project`: this project's settings (a trusted project only), else the global ones. */
	scope: "global" | "project";
	/** `--model`: the default of the current model only. */
	model: boolean;
	/** The words that are not flags. */
	rest: string[];
}

/** Split `args` into the default flags and the remaining words. */
export function parseDefaultFlags(args: string): DefaultFlags {
	const flags: DefaultFlags = { persist: false, scope: "global", model: false, rest: [] };
	for (const token of args.trim().split(/\s+/).filter(Boolean)) {
		if (token === "--set-default" || token === "--default") flags.persist = true;
		else if (token === "--local" || token === "--project") flags.scope = "project";
		else if (token === "--model") flags.model = true;
		else flags.rest.push(token);
	}
	if (flags.scope === "project" || flags.model) flags.persist = true;
	return flags;
}

/** Throws the reason a project default cannot be saved here, when the folder is untrusted. */
export function assertProjectWritable(settings: Pick<SettingsManager, "isProjectTrusted">): void {
	if (!settings.isProjectTrusted())
		throw new Error("This folder is not trusted: trust it with /trust before saving a project default.");
}

/** Where a default is saved, for status lines: `global`, `project` or `provider/model` (and `(project)`). */
export function defaultTarget(flags: Pick<DefaultFlags, "scope" | "model">, model?: { provider: string; id: string }) {
	const where = flags.scope === "project" ? "project" : "global";
	return flags.model && model ? `${model.provider}/${model.id}${where === "project" ? " (project)" : ""}` : where;
}
