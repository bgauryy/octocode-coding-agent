import type { ConfigSetting, ConfigSettingScope } from "@octocodeai/octocode-contracts/config";
import { REQUESTS_PER_MINUTE_MAX } from "@octocodeai/octocode-contracts/config";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { type SubmitEvent, useState } from "react";
import { Button } from "../ui/primitives.tsx";
import type { SaveSetting } from "./SettingEditor.tsx";

/**
 * Sets the most requests one session sends to one provider per minute, in the global or the workspace file. An integer
 * of 0 or more; 0 turns the limit off. The host validates and decides; this form only sends the command.
 */
export function RequestLimitEditor({
	setting,
	save,
	workspace,
}: {
	setting: ConfigSetting;
	save: SaveSetting;
	workspace?: { id: string; trusted: boolean };
}) {
	const [text, setText] = useState(typeof setting.value === "number" ? String(setting.value) : "");
	const [scope, setScope] = useState<ConfigSettingScope>(setting.source === "workspace" ? "workspace" : "global");
	const [busy, setBusy] = useState(false);
	const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | undefined>();
	const canWorkspace = workspace?.trusted === true;
	const target: ConfigSettingScope = scope === "workspace" && !canWorkspace ? "global" : scope;
	const trimmed = text.trim();
	const parsed = /^\d{1,7}$/.test(trimmed) ? Number(trimmed) : undefined;
	const valid = parsed !== undefined && parsed <= REQUESTS_PER_MINUTE_MAX;

	async function apply(value: number | null) {
		setBusy(true);
		setMessage(undefined);
		try {
			await save({
				key: "requestsPerMinute",
				value,
				scope: target,
				...(target === "workspace" && workspace ? { repoId: workspace.id } : {}),
			});
			if (value === null) setText("");
			setMessage({
				tone: "ok",
				text: `${value === null ? "Cleared in" : "Saved to"} ${target} settings. Running sessions pick it up with /reload.`,
			});
		} catch (error) {
			setMessage({ tone: "error", text: errorMessage(error) });
		} finally {
			setBusy(false);
		}
	}

	const submit = (event: SubmitEvent) => {
		event.preventDefault();
		if (valid) void apply(parsed);
	};

	return (
		<form className="config-edit" onSubmit={submit} aria-label="Change requestsPerMinute">
			<input
				aria-label="Value for requestsPerMinute"
				inputMode="numeric"
				value={text}
				maxLength={7}
				autoComplete="off"
				placeholder={`${typeof setting.default === "number" ? setting.default : ""} (0 turns the limit off)`}
				onChange={(event) => setText(event.target.value)}
			/>
			<select
				aria-label="File for requestsPerMinute"
				value={target}
				onChange={(event) => setScope(event.target.value as ConfigSettingScope)}
			>
				<option value="global">Global settings</option>
				<option value="workspace" disabled={!canWorkspace}>
					{canWorkspace ? "Workspace settings" : "Workspace settings (needs a trusted workspace)"}
				</option>
			</select>
			<Button type="submit" size="sm" variant="primary" loading={busy} disabled={!valid || busy}>
				Save
			</Button>
			<Button size="sm" disabled={busy} onClick={() => void apply(null)}>
				Clear
			</Button>
			{trimmed !== "" && !valid && (
				<p className="callout tone-danger" role="alert">
					Enter a whole number from 0 to {REQUESTS_PER_MINUTE_MAX}.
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
