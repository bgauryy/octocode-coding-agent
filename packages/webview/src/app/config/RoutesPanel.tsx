import type { ConfigRoutes, ConfigSetting, ProviderCredentialStatus } from "@octocodeai/octocode-contracts/config";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { type SubmitEvent, useId, useState } from "react";
import { Button } from "../ui/primitives.tsx";
import { availableProviderModels, type ProviderModelGroup } from "./RuntimeSettingsEditors.tsx";
import type { SaveSetting } from "./SettingEditor.tsx";

type Purpose = "small" | "medium" | "large";

function PurposeRouteEditor({
	purpose,
	currentValue,
	modelGroups,
	save,
}: {
	purpose: Purpose;
	currentValue: string;
	modelGroups: readonly ProviderModelGroup[];
	save: SaveSetting;
}) {
	const id = useId();
	const [value, setValue] = useState(currentValue);
	const [busy, setBusy] = useState<"save" | "clear" | undefined>();
	const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | undefined>();
	const baseModel = value.trim().split(":")[0] ?? "";
	const suffix = value.includes(":") ? value.slice(value.indexOf(":")) : "";
	const matchesGroup = modelGroups.some((group) =>
		group.models.some((modelId) => `${group.provider}/${modelId}` === baseModel),
	);

	async function apply(next: string | null) {
		setBusy(next === null ? "clear" : "save");
		setMessage(undefined);
		try {
			await save({
				key: `subagents.models.${purpose}`,
				value: next,
				scope: "global",
			});
			if (next === null) setValue("");
			setMessage({
				tone: "ok",
				text: next === null ? "Cleared override in global settings." : "Saved route to global settings.",
			});
		} catch (error) {
			setMessage({ tone: "error", text: errorMessage(error) });
		} finally {
			setBusy(undefined);
		}
	}

	const submit = (event: SubmitEvent) => {
		event.preventDefault();
		const trimmed = value.trim();
		if (trimmed) void apply(trimmed);
	};

	return (
		<form className="config-edit" onSubmit={submit} aria-label={`Change ${purpose} route`}>
			{modelGroups.length > 0 && (
				<select
					aria-label={`Choose ${purpose} model`}
					value={matchesGroup ? baseModel : ""}
					onChange={(event) => {
						const chosen = event.target.value;
						if (chosen) setValue(`${chosen}${suffix}`);
					}}
				>
					<option value="">Choose configured model…</option>
					{modelGroups.map((group) => (
						<optgroup key={group.provider} label={group.label}>
							{group.models.map((modelId) => (
								<option key={`${group.provider}/${modelId}`} value={`${group.provider}/${modelId}`}>
									{group.provider}/{modelId}
								</option>
							))}
						</optgroup>
					))}
				</select>
			)}
			<input
				id={`${id}-route`}
				aria-label={`Model for ${purpose}`}
				placeholder="provider/model[:thinking]"
				value={value}
				maxLength={256}
				autoComplete="off"
				spellCheck={false}
				onChange={(event) => setValue(event.target.value)}
			/>
			<Button type="submit" size="sm" variant="primary" loading={busy === "save"} disabled={!value.trim() || !!busy}>
				Save
			</Button>
			<Button size="sm" loading={busy === "clear"} disabled={!!busy} onClick={() => void apply(null)}>
				Clear
			</Button>
			{message && (
				<p
					className={message.tone === "error" ? "callout tone-danger" : "muted"}
					role={message.tone === "error" ? "alert" : "status"}
				>
					{message.text}
				</p>
			)}
		</form>
	);
}

/** What each subagent purpose and profile runs on, with interactive global purpose overrides when writable. */
export function RoutesPanel({
	routes,
	settings,
	providers,
	save,
}: {
	routes: ConfigRoutes;
	settings?: readonly ConfigSetting[];
	providers?: readonly ProviderCredentialStatus[];
	save?: SaveSetting;
}) {
	const purposes = [
		["small", routes.small],
		["medium", routes.medium],
		["large", routes.large],
	] as const;
	const modelGroups = save ? availableProviderModels(providers) : [];
	const configuredValue = (purpose: Purpose): string => {
		const raw = settings?.find((entry) => entry.key === `subagents.models.${purpose}`)?.value;
		return typeof raw === "string" ? raw : "";
	};
	return (
		<section className="panel" aria-labelledby="config-routes">
			<div className="panel-header">
				<h2 id="config-routes">Subagent models</h2>
				<p className="muted">
					What each purpose and profile runs on for the startup model <code>{routes.sessionModel}</code>; the note in
					parentheses says what chose it.{" "}
					{save
						? "Set a global purpose route (such as provider/model or provider/model:high) or clear to use automatic routing."
						: "Change them with subagents.models or in a profile."}
				</p>
			</div>
			<ul className="row-list" aria-label="Purposes">
				{purposes.map(([name, runs]) => (
					<li key={name} className="config-row">
						<div className="config-row-head">
							<code className="config-name">{name}</code>
							<span>{runs}</span>
						</div>
						{save && (
							<PurposeRouteEditor
								key={`${name}:${configuredValue(name)}`}
								purpose={name}
								currentValue={configuredValue(name)}
								modelGroups={modelGroups}
								save={save}
							/>
						)}
					</li>
				))}
			</ul>
			{routes.profiles.length > 0 && (
				<ul className="row-list" aria-label="Profiles">
					{routes.profiles.map((profile) => (
						<li key={profile.name} className="config-row">
							<div className="config-row-head">
								<code className="config-name">{profile.name}</code>
								<span>{profile.runs}</span>
							</div>
						</li>
					))}
				</ul>
			)}
		</section>
	);
}
