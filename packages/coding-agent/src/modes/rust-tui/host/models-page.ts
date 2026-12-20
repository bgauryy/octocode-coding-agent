import { applyProviderVisibility, isModelHidden, setProviderHiddenModels } from "../../../core/provider-models.ts";
import { noticeDisabledProvider } from "../../../core/provider-sources/notice.ts";
import { buildProviderSnapshot } from "../../../core/provider-view/snapshot.ts";
import type { PageRow, PageSection } from "../../../theme/manage-page.ts";
import { badge } from "../../../theme/page-kit.ts";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import {
	hiddenDefaultModelWarning,
	isCurrentDefaultModel,
	saveGlobalDefaultModel,
	saveProjectDefaultModel,
	useModelNow,
} from "./default-model.ts";
import {
	defaultFacts,
	defaultMarks,
	pickModelContext,
	pickModelEffort,
	toggleShortcut,
} from "./models-page-defaults.ts";
import type { ProviderManagerHost } from "./provider-manager-host.ts";
import { showPage, successNotice } from "./provider-ui.ts";

const ID_SEPARATOR = "\u0000";
const rowId = (provider: string, model: string): string => `${provider}${ID_SEPARATOR}${model}`;

const ROW_KEYS = {
	d: "default",
	D: "project default",
	e: "effort",
	E: "project model effort",
	c: "context",
	C: "project model context",
	s: "shortcut",
	u: "use",
} as const;

type RowAction = (host: ProviderManagerHost, provider: string, model: string) => Promise<unknown>;

const ROW_ACTIONS: Partial<Record<string, RowAction>> = {
	D: saveProjectDefaultModel,
	e: (host, provider, model) => pickModelEffort(host, provider, model),
	E: (host, provider, model) => pickModelEffort(host, provider, model, "project"),
	c: (host, provider, model) => pickModelContext(host, provider, model),
	C: (host, provider, model) => pickModelContext(host, provider, model, "project"),
	s: toggleShortcut,
};

/**
 * `/models`: every enabled provider as a heading with its models under it. Enter toggles a model on or off (the
 * global `hiddenModels` setting, applied to the running session at once); `d`/`D` make it the global or project default
 * for new chats, `e`/`c` set its own default effort and context (`E`/`C` for this project only), `s` adds it to the
 * Ctrl+P list and `u` uses it now.
 */
export async function showModelsPage(host: ProviderManagerHost): Promise<void> {
	const { modelRuntime: runtime, settingsManager } = host.session;
	let initialId: string | undefined;
	let alert: string | undefined;
	for (;;) {
		const snapshot = await buildProviderSnapshot({
			runtime,
			disabledProviders: settingsManager.getDisabledProviders(),
		});
		const hidden = settingsManager.getHiddenModels();
		const sections: PageSection[] = [];
		for (const entry of snapshot.providers) {
			if (entry.disabled || entry.state !== "ready") continue;
			const models = runtime.getModels(entry.id);
			if (models.length === 0) continue;
			const rows: PageRow[] = models.map((model) => {
				const shown = badge(isModelHidden(hidden, entry.id, model.id) ? "off" : "ready");
				const detailParts = [
					...(model.name && model.name !== model.id ? [model.name] : []),
					...defaultMarks(settingsManager, entry.id, model.id),
				];
				return {
					id: rowId(entry.id, model.id),
					name: model.id,
					detail: detailParts.length > 0 ? detailParts.join(" · ") : undefined,
					badge: shown.text,
					tone: shown.tone,
					keys: ROW_KEYS,
				};
			});
			sections.push({ heading: entry.name, rows });
		}
		const choice = await showPage(host, {
			title: "Models",
			facts: defaultFacts(settingsManager),
			alerts: alert ? [alert] : undefined,
			sections: sections.length
				? sections
				: [{ heading: "Providers", rows: [], empty: "no enabled provider — use /providers" }],
			notes: [
				"Off models leave /model, Ctrl+P and subagents. Enter toggles one; d/D set the global/project default;",
				"e/c set its default effort/context (E/C for this project); s adds it to the Ctrl+P list; u uses it now.",
			],
			initialId,
			enter: "toggle",
		});
		if (!choice) return;
		initialId = choice.id;
		alert = undefined;
		const [provider, model] = choice.id.split(ID_SEPARATOR);
		if (!provider || !model) continue;
		if (choice.key === "d") {
			const saved = await saveGlobalDefaultModel(host, provider, model);
			alert = saved.projectOverride;
			continue;
		}
		const action = choice.key ? ROW_ACTIONS[choice.key] : undefined;
		if (action) {
			try {
				await action(host, provider, model);
			} catch (error) {
				alert = errorMessage(error);
			}
			continue;
		}
		if (choice.key === "u") {
			const result = await useModelNow(host, provider, model);
			if (result.switched) return;
			alert = result.error;
			continue;
		}
		const current = settingsManager.getHiddenModels()[provider] ?? [];
		const next = current.includes(model) ? current.filter((id) => id !== model) : [...current, model];
		const hiding = next.includes(model);
		setProviderHiddenModels(settingsManager, provider, next);
		applyProviderVisibility(runtime, settingsManager);
		noticeDisabledProvider(host.session);
		host.updateAvailableProviderCount();
		host.showStatus(successNotice(hiding ? "Turned off" : "Turned on", `${provider}/${model}`, "Saved to settings."));
		if (hiding && isCurrentDefaultModel(settingsManager, provider, model)) {
			alert = hiddenDefaultModelWarning(provider, model);
			host.showWarning?.(alert);
		}
	}
}
