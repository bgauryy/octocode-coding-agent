import {
	applyProviderVisibility,
	isModelHidden,
	setProviderHiddenModels,
	setProviderTickedModels,
} from "../../../core/provider-models.ts";
import { badge } from "../../../theme/page-kit.ts";
import { noticeDisabledProvider } from "../../../core/provider-sources/notice.ts";
import { ScopedModelsSelectorComponent } from "./components/scoped-models-selector.ts";
import { providerAccessLabel } from "../../../core/provider-label.ts";
import { keyText } from "../../../theme/theme-tui-helpers.ts";
import {
	formatDefaultModelSummary,
	hiddenDefaultModelWarning,
	isCurrentDefaultModel,
	saveGlobalDefaultModel,
	useModelNow,
} from "./default-model.ts";
import type { ProviderManagerHost } from "./provider-manager-host.ts";
import { showPage, successNotice } from "./provider-ui.ts";

type ModelsHost = Pick<
	ProviderManagerHost,
	"session" | "showSelector" | "showStatus" | "updateAvailableProviderCount"
> &
	Partial<Pick<ProviderManagerHost, "showManagePage" | "showWarning" | "showError">> & {
		ui: { requestRender(): void; terminal: { rows: number } };
	};

/**
 * A provider's checkbox list of models. Unticked models leave `/model`, Ctrl+P and subagent routing; the choice is
 * saved to the global settings with the save key and applied to the running session at once. Resolves when it closes.
 */
export function chooseProviderModels(view: ModelsHost, id: string, name: string): Promise<void> {
	if (view.showManagePage) return chooseModelsOnPage(view, id, name);
	const { modelRuntime: runtime, settingsManager } = view.session;
	const models = [...runtime.getModels(id)];
	return new Promise((resolve) => {
		void view.showSelector((done) => {
			const hidden = new Set(settingsManager.getHiddenModels()[id]);
			const ticked = models.filter((model) => !hidden.has(model.id)).map((model) => `${id}/${model.id}`);
			const selector = new ScopedModelsSelectorComponent(
				{
					allModels: models,
					enabledModelIds: ticked.length === models.length ? null : ticked,
					title: `${name} — choose models`,
					subtitle: `Unticked models are hidden from /model, Ctrl+P and subagents. ${keyText("app.models.save")} saves.`,
					providerKind: (provider) => providerAccessLabel(runtime, provider),
					rows: view.ui.terminal.rows,
				},
				{
					onChange: () => {},
					onPersist: (enabledIds) => {
						const keep =
							enabledIds === null
								? models.map((model) => model.id)
								: enabledIds.map((each) => each.slice(id.length + 1));
						setProviderTickedModels(
							settingsManager,
							id,
							models.map((model) => model.id),
							keep,
						);
						applyProviderVisibility(runtime, settingsManager);
						noticeDisabledProvider(view.session);
						view.updateAvailableProviderCount();
						const shown = models.filter((model) => keep.includes(model.id)).length;
						view.showStatus(successNotice("Saved models for", name, `${shown} of ${models.length} shown.`));
					},
					requestRender: () => view.ui.requestRender(),
					onCancel: () => {
						done();
						resolve();
					},
				},
			);
			return { component: selector, focus: selector };
		});
	});
}

/** The same choice as a page, for clients that draw pages instead of the component selector: Enter toggles, `d` sets the default. */
async function chooseModelsOnPage(view: ModelsHost, id: string, name: string): Promise<void> {
	const { modelRuntime: runtime, settingsManager } = view.session;
	const models = [...runtime.getModels(id)];
	let initialId: string | undefined;
	let alert: string | undefined;
	for (;;) {
		const hidden = settingsManager.getHiddenModels();
		const choice = await showPage(view as Parameters<typeof showPage>[0], {
			title: `${name} — choose models`,
			facts: [{ label: "Default", value: formatDefaultModelSummary(settingsManager) }],
			alerts: alert ? [alert] : undefined,
			sections: [
				{
					heading: name,
					rows: models.map((model) => {
						const shown = badge(isModelHidden(hidden, id, model.id) ? "off" : "ready");
						const isDefault = isCurrentDefaultModel(settingsManager, id, model.id);
						const detailParts = [
							...(model.name && model.name !== model.id ? [model.name] : []),
							...(isDefault ? ["default"] : []),
						];
						return {
							id: model.id,
							name: model.id,
							detail: detailParts.length > 0 ? detailParts.join(" · ") : undefined,
							badge: shown.text,
							tone: shown.tone,
							keys: { d: "default", u: "use" },
						};
					}),
				},
			],
			notes: ["Off models leave /model, Ctrl+P and subagents. Enter toggles one; d sets default; u uses now."],
			initialId,
			enter: "toggle",
			nested: true,
		});
		if (!choice) return;
		initialId = choice.id;
		alert = undefined;
		if (choice.key === "d") {
			const saved = await saveGlobalDefaultModel(view, id, choice.id);
			alert = saved.projectOverride;
			continue;
		}
		if (choice.key === "u") {
			const result = await useModelNow(view, id, choice.id);
			if (result.switched) return;
			alert = result.error;
			continue;
		}
		const current = settingsManager.getHiddenModels()[id] ?? [];
		const next = current.includes(choice.id) ? current.filter((each) => each !== choice.id) : [...current, choice.id];
		const hiding = next.includes(choice.id);
		setProviderHiddenModels(settingsManager, id, next);
		applyProviderVisibility(runtime, settingsManager);
		noticeDisabledProvider(view.session);
		view.updateAvailableProviderCount();
		view.showStatus(successNotice(hiding ? "Turned off" : "Turned on", `${id}/${choice.id}`, "Saved to settings."));
		if (hiding && isCurrentDefaultModel(settingsManager, id, choice.id)) {
			alert = hiddenDefaultModelWarning(id, choice.id);
			view.showWarning?.(alert);
		}
	}
}
