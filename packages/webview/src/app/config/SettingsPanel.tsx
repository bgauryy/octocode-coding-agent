import type { ConfigSetting, ConfigSnapshot } from "@octocodeai/octocode-contracts/config";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { useId, useState } from "react";
import { Badge, Button } from "../ui/primitives.tsx";
import { ModelOverridesEditor } from "./ModelOverridesEditor.tsx";
import { RequestLimitEditor } from "./RequestLimitEditor.tsx";
import { ContextBudgetEditor, ThinkingLevelEditor } from "./RuntimeSettingsEditors.tsx";
import { SettingEditor, type SaveSetting } from "./SettingEditor.tsx";

const SOURCE_LABELS = { global: "Global", workspace: "Workspace", default: "Default" } as const;

function AutoSuggestionsRow({ setting, save }: { setting: ConfigSetting; save?: SaveSetting }) {
	const id = useId();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const enabled = typeof setting.value === "boolean" ? setting.value : setting.default === true;

	async function apply(value: boolean | null) {
		if (!save || busy) return;
		setBusy(true);
		setError(undefined);
		try {
			await save({ key: "terminal.nextSteps", scope: "global", value });
		} catch (caught) {
			setError(errorMessage(caught));
		} finally {
			setBusy(false);
		}
	}

	return (
		<li className="config-row">
			<div className="config-row-head">
				{save ? (
					<label className="config-name" htmlFor={id}>
						<input
							id={id}
							type="checkbox"
							checked={enabled}
							disabled={busy}
							aria-busy={busy}
							aria-describedby={`${id}-help`}
							onChange={(event) => void apply(event.target.checked)}
						/>{" "}
						Auto suggestions
					</label>
				) : (
					<span className="config-name">Auto suggestions</span>
				)}
				<Badge tone={enabled ? "success" : "neutral"}>{enabled ? "On" : "Off"}</Badge>
				<span className="muted">{setting.source === "default" ? "Global default" : "Global override"}</span>
				{save && setting.source === "global" && (
					<Button size="sm" disabled={busy} onClick={() => void apply(null)}>
						Restore default ({setting.default === true ? "on" : "off"})
					</Button>
				)}
			</div>
			<p id={`${id}-help`} className="muted config-methods">
				Terminal only. Offer three follow-up drafts after an answer. This may use one extra model request. Turning it
				off removes the suggestion tool.
			</p>
			{error && (
				<p className="callout tone-danger" role="alert">
					{error}
				</p>
			)}
		</li>
	);
}

function SettingRow({ setting }: { setting: ConfigSetting }) {
	return (
		<li className="config-row">
			<div className="config-row-head">
				<code className="config-name">{setting.key}</code>
				{setting.value === undefined ? (
					<span className="muted">Not set</span>
				) : (
					<code>{typeof setting.value === "string" ? setting.value : JSON.stringify(setting.value)}</code>
				)}
				{typeof setting.default === "number" && <span className="muted">default {setting.default}</span>}
				<Badge tone={setting.source === "workspace" ? "accent" : "neutral"}>
					<span className="visually-hidden">Source: </span>
					{SOURCE_LABELS[setting.source]}
				</Badge>
			</div>
		</li>
	);
}

export function SettingsPanel({
	snapshot,
	save,
	workspace,
}: {
	snapshot: ConfigSnapshot;
	save?: SaveSetting;
	workspace?: { id: string; trusted: boolean };
}) {
	const setting = (key: string): ConfigSetting =>
		snapshot.settings.find((entry) => entry.key === key) ?? { key, source: "default" };
	const hasSetting = (key: string): boolean => snapshot.settings.some((entry) => entry.key === key);
	const visibleSettings = snapshot.settings.filter((entry) => !entry.key.startsWith("subagents.models."));
	return (
		<section className="panel" aria-labelledby="config-settings">
			<div className="panel-header">
				<h2 id="config-settings">Settings</h2>
				<p className="muted">
					{save ? (
						"Startup model defaults apply to new sessions. A workspace value takes precedence over global settings."
					) : (
						<>
							Read-only here. Use <code>/model</code> in a terminal and Ctrl+S to save a global startup default.
						</>
					)}
				</p>
			</div>
			{snapshot.settingsErrors?.map((error) => (
				<p key={error.scope} className="callout tone-danger" role="alert">
					{error.scope === "global" ? "Global settings file: " : "Workspace settings file: "}
					{error.message}
				</p>
			))}
			<ul className="row-list" aria-label="Settings">
				{visibleSettings.map((entry) =>
					entry.key === "terminal.nextSteps" ? (
						<AutoSuggestionsRow key={entry.key} setting={entry} save={save} />
					) : (
						<SettingRow key={entry.key} setting={entry} />
					),
				)}
			</ul>
			{save && (
				<SettingEditor
					key={`model:${workspace?.id ?? ""}`}
					setting={setting("defaultModel")}
					provider={setting("defaultProvider")}
					providers={snapshot.providers}
					save={save}
					workspace={workspace}
					modelsPath={snapshot.modelsPath}
				/>
			)}
			{save && hasSetting("defaultThinkingLevel") && (
				<ThinkingLevelEditor
					key={`thinking:${workspace?.id ?? ""}`}
					setting={setting("defaultThinkingLevel")}
					save={save}
					workspace={workspace}
				/>
			)}
			{save && hasSetting("contextBudget") && (
				<ContextBudgetEditor
					key={`budget:${workspace?.id ?? ""}`}
					setting={setting("contextBudget")}
					save={save}
					workspace={workspace}
				/>
			)}
			{save && typeof setting("requestsPerMinute").default === "number" && (
				<RequestLimitEditor setting={setting("requestsPerMinute")} save={save} />
			)}
			<ModelOverridesEditor
				key={`overrides:${workspace?.id ?? ""}`}
				snapshot={snapshot}
				save={save}
				workspace={workspace}
			/>
		</section>
	);
}
