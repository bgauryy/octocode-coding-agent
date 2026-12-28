import { homeTilde } from "@octocodeai/octocode-common/home-tilde";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { applyProviderVisibility, isModelHidden, setProviderHiddenModels } from "../../../core/provider-models.ts";
import { noticeDisabledProvider } from "../../../core/provider-sources/notice.ts";
import { buildProviderSnapshot, type ProviderEntry } from "../../../core/provider-view/snapshot.ts";
import type { PageRow, PageSection } from "../../../theme/manage-page.ts";
import { badge } from "../../../theme/page-kit.ts";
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
import { setProviderEnabled } from "./provider-actions.ts";
import type { ProviderManagerHost } from "./provider-manager-host.ts";
import { showPage, successNotice } from "./provider-ui.ts";

const ID_SEPARATOR = "\u0000";
const rowId = (provider: string, model: string): string => `${provider}${ID_SEPARATOR}${model}`;

const ROW_KEYS = {
	u: "switch",
	d: "default",
	D: "project default",
	t: "toggle on/off",
	e: "effort",
	E: "project model effort",
	c: "context",
	C: "project model context",
	s: "shortcut",
} as const;

type RowAction = (host: ProviderManagerHost, provider: string, model: string) => Promise<unknown>;

const ROW_ACTIONS: Partial<Record<string, RowAction>> = {
	e: (host, provider, model) => pickModelEffort(host, provider, model),
	E: (host, provider, model) => pickModelEffort(host, provider, model, "project"),
	c: (host, provider, model) => pickModelContext(host, provider, model),
	C: (host, provider, model) => pickModelContext(host, provider, model, "project"),
	s: toggleShortcut,
};

function toggleModelVisibility(host: ProviderManagerHost, provider: string, model: string): string | undefined {
	const { modelRuntime: runtime, settingsManager } = host.session;
	const current = settingsManager.getHiddenModels()[provider] ?? [];
	const next = current.includes(model) ? current.filter((id) => id !== model) : [...current, model];
	const hiding = next.includes(model);
	setProviderHiddenModels(settingsManager, provider, next);
	applyProviderVisibility(runtime, settingsManager);
	noticeDisabledProvider(host.session);
	host.updateAvailableProviderCount();
	host.showStatus(successNotice(hiding ? "Turned off" : "Turned on", `${provider}/${model}`, "Saved to settings."));
	if (hiding && isCurrentDefaultModel(settingsManager, provider, model)) {
		const alert = hiddenDefaultModelWarning(provider, model);
		host.showWarning?.(alert);
		return alert;
	}
	return undefined;
}

const ACTION_SWITCH = "Switch for this chat";
const ACTION_ENABLE_AND_SWITCH = "Enable provider & switch for this chat";
const ACTION_CONFIGURE_KEY = "Add API key…";
const ACTION_DEFAULT_GLOBAL = "Set as default (all projects)";
const ACTION_DEFAULT_PROJECT = "Set as project default";
const ACTION_EFFORT = "Default effort…";
const ACTION_CONTEXT = "Default context…";
const ACTION_TURN_ON = "Turn model on";
const ACTION_TURN_OFF = "Turn model off";

function shouldListProviderInModelsPage(
	entry: ProviderEntry,
	definedFile: string | undefined,
	configured: boolean,
): boolean {
	if (entry.state === "ready" && !entry.disabled) return true;
	if (definedFile !== undefined) return true;
	if (entry.disabled && configured) return true;
	return entry.state === "expired" || entry.state === "paused";
}

function providerSectionHeading(entry: ProviderEntry, definedFile: string | undefined): string {
	const parts = [entry.name];
	if (definedFile) {
		const shortFile = homeTilde(definedFile);
		const tag = shortFile.includes(".pi") ? `Pi · ${shortFile}` : shortFile;
		parts.push(tag);
	}
	if (entry.disabled) parts.push("provider disabled");
	else if (entry.state === "needs-key") parts.push("needs key");
	else if (entry.state === "expired") parts.push("login expired");
	else if (entry.state === "paused") parts.push("paused");
	return parts.join(" · ");
}

function rowBadgeFor(entry: ProviderEntry, modelHidden: boolean): ReturnType<typeof badge> {
	if (modelHidden || entry.disabled) return badge("off");
	if (entry.state === "needs-key" || entry.state === "expired" || entry.state === "paused") {
		return badge("attention");
	}
	return badge("ready");
}

/**
 * `/models`: every ready provider plus every `models.json` / configured provider (across `.octocode` and `.pi`, global
 * and workspace) as a heading with its models under it. Enter opens actions on the highlighted model (`Switch for this chat`,
 * `Set as default`, `Set as project default`, effort/context defaults, turn off/on, or enable/configure key when needed);
 * `u` switches immediately, `d`/`D` make it the global or project default for new chats, `t` toggles a model on or off
 * (`hiddenModels`, applied to the running session at once), `e`/`c` set its own default effort and context (`E`/`C` for
 * this project only), and `s` adds it to the Ctrl+P list.
 */
export async function showModelsPage(host: ProviderManagerHost): Promise<void> {
	const { modelRuntime: runtime, settingsManager } = host.session;
	try {
		await runtime.refresh?.({ reuse: true, allowNetwork: false });
	} catch {
		// Runtime diagnostics surface any models.json error in alerts below.
	}
	const active = host.session.model;
	let initialId: string | undefined = active ? rowId(active.provider, active.id) : undefined;
	let alert: string | undefined;
	for (;;) {
		const snapshot = await buildProviderSnapshot({
			runtime,
			disabledProviders: settingsManager.getDisabledProviders(),
		});
		const hidden = settingsManager.getHiddenModels();
		const currentActive = host.session.model;
		const readySections: PageSection[] = [];
		const setupSections: PageSection[] = [];
		const byProvider = new Map<string, ProviderEntry>();
		const sourceFiles = new Set<string>();
		for (const entry of snapshot.providers) {
			byProvider.set(entry.id, entry);
			const definedFile = runtime.getProviderDefinitionFile?.(entry.id);
			if (definedFile) sourceFiles.add(homeTilde(definedFile));
			if (!shouldListProviderInModelsPage(entry, definedFile, runtime.hasConfiguredAuth(entry.id))) continue;
			const models = runtime.getModels(entry.id);
			if (models.length === 0) continue;
			const rows: PageRow[] = models.map((model) => {
				const shown = rowBadgeFor(entry, isModelHidden(hidden, entry.id, model.id));
				const isActive = currentActive?.provider === entry.id && currentActive?.id === model.id;
				const origin = runtime.getModelOrigin?.(model);
				const detailParts = [
					...(model.name && model.name !== model.id ? [model.name] : []),
					...(isActive ? ["active"] : []),
					...defaultMarks(settingsManager, entry.id, model.id),
					...(origin && origin.startsWith("models.json") && !definedFile ? ["models.json"] : []),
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
			const section: PageSection = { heading: providerSectionHeading(entry, definedFile), rows };
			if (entry.state === "ready" && !entry.disabled) readySections.push(section);
			else setupSections.push(section);
		}
		const sections = [...readySections, ...setupSections];
		const configError = runtime.getError?.();
		const untrustedWarnings = (runtime.getConfigWarnings?.() ?? []).filter((w) =>
			w.includes("not loaded because the folder is not trusted"),
		);
		const pageAlerts = [...(alert ? [alert] : []), ...(configError ? [configError] : []), ...untrustedWarnings];
		const facts = [
			...defaultFacts(settingsManager),
			...(sourceFiles.size > 0 ? [{ label: "models.json", value: [...sourceFiles].join(", ") }] : []),
		];
		const choice = await showPage(host, {
			title: "Models",
			facts,
			alerts: pageAlerts.length > 0 ? pageAlerts : undefined,
			sections: sections.length
				? sections
				: [{ heading: "Providers", rows: [], empty: "no enabled provider — use /providers" }],
			notes: [
				"Enter switches this chat or saves the startup default; u switches now; d/D set the global/project default.",
				"t turns a model off/on (off leaves /model, Ctrl+P and subagents); e/c set effort/context (E/C local); s toggles Ctrl+P.",
			],
			initialId,
			enter: "select",
		});
		if (!choice) return;
		initialId = choice.id;
		alert = undefined;
		const [provider, model] = choice.id.split(ID_SEPARATOR);
		if (!provider || !model) continue;
		const providerEntry = byProvider.get(provider);
		if (choice.key === "d") {
			if (providerEntry?.disabled) setProviderEnabled(host, provider, providerEntry.name, true);
			const saved = await saveGlobalDefaultModel(host, provider, model);
			const switched = await useModelNow(host, provider, model, { afterSaveDefault: true });
			alert = switched.error ?? saved.projectOverride;
			continue;
		}
		if (choice.key === "D") {
			try {
				if (providerEntry?.disabled) setProviderEnabled(host, provider, providerEntry.name, true);
				await saveProjectDefaultModel(host, provider, model);
				const switched = await useModelNow(host, provider, model, { afterSaveDefault: true });
				alert = switched.error;
			} catch (error) {
				alert = errorMessage(error);
			}
			continue;
		}
		if (choice.key === "t") {
			alert = toggleModelVisibility(host, provider, model);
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
			if (providerEntry?.disabled) setProviderEnabled(host, provider, providerEntry.name, true);
			const result = await useModelNow(host, provider, model);
			if (result.switched) return;
			alert = result.error;
			continue;
		}
		const isHidden = isModelHidden(settingsManager.getHiddenModels(), provider, model);
		const needsKey =
			providerEntry !== undefined && (providerEntry.state === "needs-key" || providerEntry.state === "expired");
		const options = [
			providerEntry?.disabled ? ACTION_ENABLE_AND_SWITCH : ACTION_SWITCH,
			...(needsKey ? [ACTION_CONFIGURE_KEY] : []),
			ACTION_DEFAULT_GLOBAL,
			ACTION_DEFAULT_PROJECT,
			isHidden ? ACTION_TURN_ON : ACTION_TURN_OFF,
			ACTION_EFFORT,
			ACTION_CONTEXT,
		];
		const picked = await host.showSelectorDialog(`Model ${provider}/${model}`, options);
		if (!picked) continue;
		if (picked === ACTION_CONFIGURE_KEY) {
			let back = false;
			await host.showApiKeyLoginDialog(provider, providerEntry?.name ?? provider, () => {
				back = true;
			});
			if (back) continue;
			return;
		}
		if (picked === ACTION_ENABLE_AND_SWITCH) {
			setProviderEnabled(host, provider, providerEntry?.name ?? provider, true);
			const result = await useModelNow(host, provider, model);
			if (result.switched) return;
			alert = result.error;
			continue;
		}
		if (picked === ACTION_SWITCH) {
			const result = await useModelNow(host, provider, model);
			if (result.switched) return;
			alert = result.error;
			continue;
		}
		if (picked === ACTION_DEFAULT_GLOBAL) {
			if (providerEntry?.disabled) setProviderEnabled(host, provider, providerEntry.name, true);
			const saved = await saveGlobalDefaultModel(host, provider, model);
			const switched = await useModelNow(host, provider, model, { afterSaveDefault: true });
			if (switched.switched && !saved.projectOverride) return;
			alert = switched.error ?? saved.projectOverride;
			continue;
		}
		if (picked === ACTION_DEFAULT_PROJECT) {
			try {
				if (providerEntry?.disabled) setProviderEnabled(host, provider, providerEntry.name, true);
				await saveProjectDefaultModel(host, provider, model);
			} catch (error) {
				alert = errorMessage(error);
				continue;
			}
			const switched = await useModelNow(host, provider, model, { afterSaveDefault: true });
			if (switched.switched) return;
			alert = switched.error;
			continue;
		}
		if (picked === ACTION_TURN_ON || picked === ACTION_TURN_OFF) {
			alert = toggleModelVisibility(host, provider, model);
			continue;
		}
		try {
			if (picked === ACTION_EFFORT) await pickModelEffort(host, provider, model);
			else if (picked === ACTION_CONTEXT) await pickModelContext(host, provider, model);
		} catch (error) {
			alert = errorMessage(error);
		}
	}
}
