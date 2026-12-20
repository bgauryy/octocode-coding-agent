import type { ConfigSetting, ConfigSnapshot } from "@octocodeai/octocode-contracts/config";
import { Badge } from "../ui/primitives.tsx";
import { ModelOverridesEditor } from "./ModelOverridesEditor.tsx";
import { RequestLimitEditor } from "./RequestLimitEditor.tsx";
import { ContextBudgetEditor, ThinkingLevelEditor } from "./RuntimeSettingsEditors.tsx";
import { SettingEditor, type SaveSetting } from "./SettingEditor.tsx";

const SOURCE_LABELS = { global: "Global", workspace: "Workspace", default: "Default" } as const;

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
				{visibleSettings.map((entry) => (
					<SettingRow key={entry.key} setting={entry} />
				))}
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
