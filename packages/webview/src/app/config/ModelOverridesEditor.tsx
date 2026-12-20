import { APPLICATION_THINKING_LEVELS, type ApplicationThinkingLevel } from "@octocodeai/octocode-contracts";
import type {
	ConfigSettingScope,
	ConfigSnapshot,
	ModelOverrideEntry,
	ProviderCredentialStatus,
} from "@octocodeai/octocode-contracts/config";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { type SubmitEvent, useId, useState } from "react";
import { Badge, Button } from "../ui/primitives.tsx";
import type { SaveSetting } from "./SettingEditor.tsx";

type Option = { value: string; label: string };
const EFFORT_OPTIONS: Option[] = APPLICATION_THINKING_LEVELS.map((lvl) => ({ value: lvl, label: lvl }));
const BUDGET_OPTIONS: Option[] = [
	...[64, 128, 200, 300, 500].map((k) => ({ value: String(k * 1000), label: `${k}k` })),
	{ value: "full", label: "full" },
];

const parseBudget = (raw: string): number | "full" | null => (!raw ? null : raw === "full" ? "full" : Number(raw));

function budgetOptionsFor(current?: ModelOverrideEntry["contextBudget"]): Option[] {
	return typeof current === "number" && !BUDGET_OPTIONS.some((opt) => opt.value === String(current))
		? [...BUDGET_OPTIONS, { value: String(current), label: `${current} tokens` }]
		: BUDGET_OPTIONS;
}

function providerModelOptions(providers: readonly ProviderCredentialStatus[]) {
	return providers.flatMap((row) => {
		if (row.disabled) return [];
		const ids = row.modelChoice?.ids ?? (row.configured ? row.models : undefined) ?? [];
		return ids.length > 0 ? [{ provider: row.provider, label: row.name ?? row.provider, ids }] : [];
	});
}

function SelectField(p: {
	label: string;
	value: string;
	options: readonly Option[];
	empty?: string;
	disabled?: boolean;
	onChange: (next: string) => void;
}) {
	return (
		<select aria-label={p.label} disabled={p.disabled} value={p.value} onChange={(e) => p.onChange(e.target.value)}>
			{p.empty !== undefined && <option value="">{p.empty}</option>}
			{p.options.map((o) => (
				<option key={o.value} value={o.value}>
					{o.label}
				</option>
			))}
		</select>
	);
}

function OverrideRow(p: {
	entry: ModelOverrideEntry;
	canEdit: boolean;
	busy: boolean;
	loading: boolean;
	onEffort: (v: string) => void;
	onBudget: (v: string) => void;
	onClear: () => void;
}) {
	const { entry: e, canEdit, busy, loading } = p;
	const bgVal = e.contextBudget === undefined ? "" : String(e.contextBudget);
	return (
		<li className="config-row">
			<div className="config-row-head">
				<code className="config-name">{e.model}</code>
				<Badge tone={e.scope === "workspace" ? "accent" : "neutral"}>{e.scope}</Badge>
				{!canEdit && e.thinkingLevel && <code>effort: {e.thinkingLevel}</code>}
				{!canEdit && e.contextBudget !== undefined && <code>context: {bgVal}</code>}
				{canEdit && (
					<>
						<SelectField
							label={`Effort for ${e.model} (${e.scope})`}
							empty="inherit"
							options={EFFORT_OPTIONS}
							disabled={busy}
							value={e.thinkingLevel ?? ""}
							onChange={p.onEffort}
						/>
						<SelectField
							label={`Context window for ${e.model} (${e.scope})`}
							empty="inherit"
							options={budgetOptionsFor(e.contextBudget)}
							disabled={busy}
							value={bgVal}
							onChange={p.onBudget}
						/>
						<Button size="sm" loading={loading} disabled={busy} onClick={p.onClear}>
							Clear
						</Button>
					</>
				)}
			</div>
		</li>
	);
}

export function ModelOverridesEditor(props: {
	snapshot: ConfigSnapshot;
	save?: SaveSetting;
	workspace?: { id: string; trusted: boolean };
}) {
	const { snapshot, save, workspace } = props;
	const id = useId();
	const overrides = snapshot.modelOverrides ?? [];
	const canEdit = save !== undefined && snapshot.writable !== false;
	const canWorkspace = (workspace?.trusted ?? snapshot.workspace?.trusted) === true;
	const modelGroups = canEdit ? providerModelOptions(snapshot.providers) : [];
	const [draft, setDraft] = useState({ model: "", scope: "global" as ConfigSettingScope, effort: "", budget: "" });
	const [busyKey, setBusyKey] = useState<string | undefined>();
	const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | undefined>();

	if (overrides.length === 0 && !canEdit) return null;

	const target: ConfigSettingScope = draft.scope === "workspace" && !canWorkspace ? "global" : draft.scope;
	const dest = (s: ConfigSettingScope) => ({
		scope: s,
		...(s === "workspace" && workspace ? { repoId: workspace.id } : {}),
	});
	const setLv = (m: string, s: ConfigSettingScope, level: ApplicationThinkingLevel | null) =>
		save!({ key: "modelThinkingLevel", value: { model: m, level }, ...dest(s) });
	const setBg = (m: string, s: ConfigSettingScope, budget: number | "full" | null) =>
		save!({ key: "modelContextBudget", value: { model: m, budget }, ...dest(s) });

	async function runSave(key: string, action: () => Promise<void>, text: string) {
		setBusyKey(key);
		setMessage(undefined);
		try {
			await action();
			setMessage({ tone: "ok", text });
		} catch (error) {
			setMessage({ tone: "error", text: errorMessage(error) });
		} finally {
			setBusyKey(undefined);
		}
	}

	const submitAdd = (event: SubmitEvent) => {
		event.preventDefault();
		if (!save || !draft.model || (!draft.effort && !draft.budget)) return;
		void runSave(
			"add",
			async () => {
				if (draft.effort) await setLv(draft.model, target, draft.effort as ApplicationThinkingLevel);
				if (draft.budget) await setBg(draft.model, target, parseBudget(draft.budget));
				setDraft((p) => ({ ...p, model: "", effort: "", budget: "" }));
			},
			`Saved ${draft.model} override to ${target} settings.`,
		);
	};

	const scopes: Option[] = [
		{ value: "global", label: "global" },
		...(canWorkspace ? [{ value: "workspace", label: "workspace" }] : []),
	];

	return (
		<div className="model-overrides">
			<h3>Per-model overrides</h3>
			{overrides.length > 0 && (
				<ul className="row-list" aria-label="Per-model overrides">
					{overrides.map((e) => {
						const k = `${e.scope}:${e.model}`;
						const msg = `Updated ${e.model} in ${e.scope} settings.`;
						const clear = async () => {
							if (e.thinkingLevel !== undefined) await setLv(e.model, e.scope, null);
							if (e.contextBudget !== undefined) await setBg(e.model, e.scope, null);
						};
						return (
							<OverrideRow
								key={k}
								entry={e}
								canEdit={canEdit}
								busy={!!busyKey}
								loading={busyKey === k}
								onEffort={(v) =>
									void runSave(k, () => setLv(e.model, e.scope, (v || null) as ApplicationThinkingLevel | null), msg)
								}
								onBudget={(v) => void runSave(k, () => setBg(e.model, e.scope, parseBudget(v)), msg)}
								onClear={() => void runSave(k, clear, `Cleared ${e.model} in ${e.scope} settings.`)}
							/>
						);
					})}
				</ul>
			)}
			{canEdit && (
				<form className="config-edit" onSubmit={submitAdd} aria-label="Add model override">
					<label htmlFor={`${id}-model`}>Model</label>
					<select
						id={`${id}-model`}
						aria-label="Model for override"
						value={draft.model}
						onChange={(e) => setDraft({ ...draft, model: e.target.value })}
					>
						<option value="">Choose a model…</option>
						{modelGroups.map((g) => (
							<optgroup key={g.provider} label={g.label}>
								{g.ids.map((mId) => (
									<option key={`${g.provider}/${mId}`} value={`${g.provider}/${mId}`}>
										{g.provider}/${mId}
									</option>
								))}
							</optgroup>
						))}
					</select>
					<SelectField
						label="Scope for model override"
						options={scopes}
						value={target}
						onChange={(s) => setDraft({ ...draft, scope: s as ConfigSettingScope })}
					/>
					<SelectField
						label="Effort for model override"
						empty="inherit"
						options={EFFORT_OPTIONS}
						value={draft.effort}
						onChange={(effort) => setDraft({ ...draft, effort })}
					/>
					<SelectField
						label="Context window for model override"
						empty="inherit"
						options={BUDGET_OPTIONS}
						value={draft.budget}
						onChange={(budget) => setDraft({ ...draft, budget })}
					/>
					<Button
						type="submit"
						size="sm"
						variant="primary"
						loading={busyKey === "add"}
						disabled={!draft.model || (!draft.effort && !draft.budget) || !!busyKey}
					>
						Save override
					</Button>
				</form>
			)}
			{message && (
				<p
					className={message.tone === "error" ? "callout tone-danger" : "muted"}
					role={message.tone === "error" ? "alert" : "status"}
				>
					{message.text}
				</p>
			)}
		</div>
	);
}
