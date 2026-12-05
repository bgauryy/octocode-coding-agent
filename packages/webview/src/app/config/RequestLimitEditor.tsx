import type { ConfigSetting } from "@octocodeai/octocode-contracts/config";
import { REQUESTS_PER_MINUTE_MAX } from "@octocodeai/octocode-contracts/config";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { type SubmitEvent, useState } from "react";
import { Button } from "../ui/primitives.tsx";
import type { SaveSetting } from "./SettingEditor.tsx";

/**
 * Sets the most requests one session sends to one provider per minute, in the global settings file. An integer
 * of 0 or more; 0 turns the limit off. The host validates and decides; this form only sends the command.
 */
export function RequestLimitEditor({ setting, save }: { setting: ConfigSetting; save: SaveSetting }) {
	const [text, setText] = useState(typeof setting.value === "number" ? String(setting.value) : "");
	const [busy, setBusy] = useState(false);
	const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | undefined>();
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
				scope: "global",
			});
			if (value === null) setText("");
			setMessage({
				tone: "ok",
				text: `${value === null ? "Cleared in" : "Saved to"} global settings. Running sessions pick it up with /reload.`,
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
			<span className="muted">Global settings</span>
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
