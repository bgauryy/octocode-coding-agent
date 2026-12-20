import {
	CONTEXT_BUDGET_MIN,
	type ConfigSetting,
	type ConfigSettingCommand,
	type ConfigSettingScope,
	type ProviderCredentialStatus,
} from "@octocodeai/octocode-contracts/config";
import type { ApplicationThinkingLevel } from "@octocodeai/octocode-contracts";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { type SubmitEvent, useId, useState } from "react";
import { Button } from "../ui/primitives.tsx";

type SaveSetting = (command: ConfigSettingCommand) => Promise<void>;

export interface ProviderModelGroup {
	provider: string;
	label: string;
	models: string[];
}

/** Configured, enabled providers and their visible model IDs for dropdowns in Settings and Routes. */
export function availableProviderModels(providers: readonly ProviderCredentialStatus[] = []): ProviderModelGroup[] {
	const groups: ProviderModelGroup[] = [];
	for (const row of providers) {
		if (!row.configured || row.disabled) continue;
		const ids = row.modelChoice
			? row.modelChoice.ids.filter((id) => !row.modelChoice?.hidden.includes(id))
			: (row.models ?? []);
		if (ids.length > 0) groups.push({ provider: row.provider, label: row.name ?? row.provider, models: ids });
	}
	return groups;
}

const THINKING_LEVELS: readonly ApplicationThinkingLevel[] = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
];

const BUDGET_PRESETS: ReadonlyArray<{ value: string; label: string }> = [
	{ value: "64000", label: "64k tokens" },
	{ value: "128000", label: "128k tokens" },
	{ value: "200000", label: "200k tokens" },
	{ value: "300000", label: "300k tokens" },
	{ value: "500000", label: "500k tokens" },
	{ value: "full", label: "Full model window" },
];

export function ThinkingLevelEditor({
	setting,
	save,
	workspace,
}: {
	setting: ConfigSetting;
	save: SaveSetting;
	workspace?: { id: string; trusted: boolean };
}) {
	const id = useId();
	const current = typeof setting.value === "string" ? setting.value : "";
	const [level, setLevel] = useState(current);
	const [scope, setScope] = useState<ConfigSettingScope>(setting.source === "workspace" ? "workspace" : "global");
	const [busy, setBusy] = useState<"save" | "clear" | undefined>();
	const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | undefined>();
	const canWorkspace = workspace?.trusted === true;
	const target: ConfigSettingScope = scope === "workspace" && !canWorkspace ? "global" : scope;

	async function apply(next: ApplicationThinkingLevel | null) {
		setBusy(next === null ? "clear" : "save");
		setMessage(undefined);
		try {
			await save({
				key: "defaultThinkingLevel",
				value: next,
				scope: target,
				...(target === "workspace" && workspace ? { repoId: workspace.id } : {}),
			});
			if (next === null) setLevel("");
			setMessage({
				tone: "ok",
				text: `${next === null ? "Cleared in" : "Saved to"} ${target} settings.`,
			});
		} catch (error) {
			setMessage({ tone: "error", text: errorMessage(error) });
		} finally {
			setBusy(undefined);
		}
	}

	const submit = (event: SubmitEvent) => {
		event.preventDefault();
		if (level && (THINKING_LEVELS as readonly string[]).includes(level)) {
			void apply(level as ApplicationThinkingLevel);
		}
	};

	return (
		<form className="config-edit" onSubmit={submit} aria-label="Change defaultThinkingLevel">
			<label htmlFor={`${id}-thinking`}>Default thinking level</label>
			<select
				id={`${id}-thinking`}
				aria-label="Value for defaultThinkingLevel"
				value={level}
				onChange={(event) => setLevel(event.target.value)}
			>
				<option value="">Automatic (not set)</option>
				{THINKING_LEVELS.map((option) => (
					<option key={option} value={option}>
						{option}
					</option>
				))}
			</select>
			<select
				aria-label="File for defaultThinkingLevel"
				value={target}
				onChange={(event) => setScope(event.target.value as ConfigSettingScope)}
			>
				<option value="global">Global settings</option>
				<option value="workspace" disabled={!canWorkspace}>
					{canWorkspace ? "Workspace settings" : "Workspace settings (needs a trusted workspace)"}
				</option>
			</select>
			<Button type="submit" size="sm" variant="primary" loading={busy === "save"} disabled={!level || !!busy}>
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

function initialPreset(value: unknown): { preset: string; custom: string } {
	if (value === "full") return { preset: "full", custom: "" };
	if (typeof value === "number") {
		const str = String(value);
		return BUDGET_PRESETS.some((entry) => entry.value === str)
			? { preset: str, custom: str }
			: { preset: "custom", custom: str };
	}
	return { preset: "", custom: "" };
}

export function ContextBudgetEditor({
	setting,
	save,
	workspace,
}: {
	setting: ConfigSetting;
	save: SaveSetting;
	workspace?: { id: string; trusted: boolean };
}) {
	const id = useId();
	const init = initialPreset(setting.value);
	const [preset, setPreset] = useState(init.preset);
	const [custom, setCustom] = useState(init.custom);
	const [scope, setScope] = useState<ConfigSettingScope>(setting.source === "workspace" ? "workspace" : "global");
	const [busy, setBusy] = useState<"save" | "clear" | undefined>();
	const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | undefined>();
	const canWorkspace = workspace?.trusted === true;
	const target: ConfigSettingScope = scope === "workspace" && !canWorkspace ? "global" : scope;

	const parsedCustom = /^\d+$/.test(custom.trim()) ? Number(custom.trim()) : undefined;
	const customInvalid =
		preset === "custom" && custom.trim() !== "" && (parsedCustom === undefined || parsedCustom < CONTEXT_BUDGET_MIN);
	const resolvedValue: number | "full" | undefined =
		preset === "full"
			? "full"
			: preset === "custom"
				? parsedCustom !== undefined && parsedCustom >= CONTEXT_BUDGET_MIN
					? parsedCustom
					: undefined
				: preset
					? Number(preset)
					: undefined;

	async function apply(next: number | "full" | null) {
		setBusy(next === null ? "clear" : "save");
		setMessage(undefined);
		try {
			await save({
				key: "contextBudget",
				value: next,
				scope: target,
				...(target === "workspace" && workspace ? { repoId: workspace.id } : {}),
			});
			if (next === null) {
				setPreset("");
				setCustom("");
			}
			setMessage({
				tone: "ok",
				text: `${next === null ? "Cleared in" : "Saved to"} ${target} settings.`,
			});
		} catch (error) {
			setMessage({ tone: "error", text: errorMessage(error) });
		} finally {
			setBusy(undefined);
		}
	}

	const submit = (event: SubmitEvent) => {
		event.preventDefault();
		if (resolvedValue !== undefined) void apply(resolvedValue);
	};

	return (
		<form className="config-edit" onSubmit={submit} aria-label="Change contextBudget">
			<label htmlFor={`${id}-budget`}>Context budget</label>
			<select
				id={`${id}-budget`}
				aria-label="Value for contextBudget"
				value={preset}
				onChange={(event) => setPreset(event.target.value)}
			>
				<option value="">Default (not set)</option>
				{BUDGET_PRESETS.map((entry) => (
					<option key={entry.value} value={entry.value}>
						{entry.label}
					</option>
				))}
				<option value="custom">Custom tokens…</option>
			</select>
			{preset === "custom" && (
				<input
					aria-label="Custom tokens for contextBudget"
					inputMode="numeric"
					placeholder={`At least ${CONTEXT_BUDGET_MIN}`}
					value={custom}
					onChange={(event) => setCustom(event.target.value)}
				/>
			)}
			<select
				aria-label="File for contextBudget"
				value={target}
				onChange={(event) => setScope(event.target.value as ConfigSettingScope)}
			>
				<option value="global">Global settings</option>
				<option value="workspace" disabled={!canWorkspace}>
					{canWorkspace ? "Workspace settings" : "Workspace settings (needs a trusted workspace)"}
				</option>
			</select>
			<Button
				type="submit"
				size="sm"
				variant="primary"
				loading={busy === "save"}
				disabled={resolvedValue === undefined || !!busy}
			>
				Save
			</Button>
			<Button size="sm" loading={busy === "clear"} disabled={!!busy} onClick={() => void apply(null)}>
				Clear
			</Button>
			{customInvalid && (
				<p className="callout tone-danger" role="alert">
					Enter a whole number of at least {CONTEXT_BUDGET_MIN} tokens, or choose Full model window.
				</p>
			)}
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
