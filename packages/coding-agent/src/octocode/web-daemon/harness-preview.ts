/**
 * The scan preview the Harness panel shows before a harness source is switched on: the same static scan and text
 * `/harness` prints (`previewSource`, `renderPreview`). It reads folders and writes nothing.
 */

import type { HarnessPreview, HarnessSwitchCommand } from "@octocodeai/octocode-contracts/config";
import { appliesText } from "../../configuration/command.ts";
import { configDiscovery } from "../../core/discovery/service.ts";
import { previewSource, renderPreview } from "../harness/scan-preview.ts";
import { ConfigWriteError } from "./config-write.ts";
import { open, type HarnessConfigOptions } from "./harness-config.ts";

/** At most this many item lines are sent; the rest are counted in the closing line. */
const LINE_LIMIT = 12;

const show = (value: unknown): string => (value === undefined ? "(unset)" : JSON.stringify(value));

/** What switching agent `id` would change in the scoped harness document, from the catalog's own preview. Writes nothing. */
async function previewAgent(
	id: string,
	options: HarnessConfigOptions,
	change: Pick<HarnessSwitchCommand, "on" | "scope">,
): Promise<HarnessPreview> {
	if (change.scope === "workspace" && options.cwd === undefined)
		throw new ConfigWriteError(400, "Choose a workspace to change its switches.", "no-workspace");
	const { catalog } = open(options);
	const scope = change.scope === "workspace" ? "project" : "global";
	const result = await catalog.preview({ verb: change.on ? "enable" : "disable", id, scope });
	if (result.status === "refused") throw new ConfigWriteError(409, result.reason.slice(0, 500), "refused");
	const lines = [
		...result.changes.map((entry) => `${entry.path}: ${show(entry.before)} -> ${show(entry.after)}`),
		`Applies: ${appliesText(result.appliesWhen)}.`,
		...(result.affectedAgents.length ? [`Affects: ${result.affectedAgents.join(", ")}.`] : []),
	];
	return {
		id,
		label: id.slice("agent:".length),
		items: result.changes.length,
		lines: lines.slice(0, 64).map((line) => line.slice(0, 2048)),
		baseRevision: result.baseRevision,
	};
}

/**
 * Previews switching `id` on: `harness:<vendor>` shows the static scan, `agent:<id>` (with `change`) the document
 * edit. No lines for a row without a source to scan. Throws when the scan fails.
 */
export async function previewHarness(
	id: string,
	options: HarnessConfigOptions,
	change?: Pick<HarnessSwitchCommand, "on" | "scope">,
): Promise<HarnessPreview> {
	if (id.startsWith("agent:")) {
		if (!change) throw new ConfigWriteError(400, "Say whether to turn the agent on or off.", "no-change");
		return previewAgent(id, options, change);
	}
	const { trusted, settings } = open(options);
	const harness = id.startsWith("harness:") ? id.slice("harness:".length) : "";
	const preview = await configDiscovery.pass(async () =>
		previewSource(harness, {
			cwd: options.cwd ?? options.agentDir,
			agentDir: options.agentDir,
			projectTrusted: trusted,
			settings: settings.getSettings(),
			...(options.home ? { home: options.home } : {}),
		}),
	);
	if (!preview) return { id, label: harness, items: 0, lines: [] };
	return {
		id,
		label: preview.label.slice(0, 512),
		items: preview.rows.length,
		lines: renderPreview(preview, LINE_LIMIT),
	};
}
