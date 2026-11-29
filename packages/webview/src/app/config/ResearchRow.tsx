import type { ResearchConfigCommand, ResearchSetting } from "@octocodeai/octocode-contracts/config";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { type SubmitEvent, useId, useState } from "react";
import { Badge, Button } from "../ui/primitives.tsx";

export type ChangeResearch = (command: ResearchConfigCommand) => Promise<void>;

/** A value as the CLI reports it, in one line; a list shows its names joined by commas. */
export function shown(value: ResearchSetting["value"]): string {
	if (value === null) return "";
	return Array.isArray(value) ? value.join(",") : String(value);
}

/** The file or variable a value comes from: the CLI's source word, and its path when it names one. */
export function Origin({ row }: { row: ResearchSetting }) {
	return (
		<span className="config-origin">
			<Badge tone={row.set ? "accent" : "neutral"}>
				<span className="visually-hidden">Source: </span>
				{row.source}
			</Badge>
			{row.path && <code className="muted">{row.path}</code>}
		</span>
	);
}

/**
 * Adds, changes or unsets one setting. A credential gets a write-only field that is emptied once saved: the page never
 * holds its current value. A yes/no setting gets a switch; everything else is text.
 */
export function ResearchEditor({ row, change }: { row: ResearchSetting; change: ChangeResearch }) {
	const id = useId();
	const isSwitch = !row.credential && (typeof row.value === "boolean" || typeof row.default === "boolean");
	const reported = row.credential ? "" : shown(row.value);
	const [text, setText] = useState(reported);
	// A new reported value refreshes the field in place, so a save keeps focus and its message.
	const [lastReported, setLastReported] = useState(reported);
	if (reported !== lastReported) {
		setLastReported(reported);
		setText(reported);
	}
	const [busy, setBusy] = useState<"save" | "unset" | undefined>();
	const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | undefined>();

	async function apply(command: ResearchConfigCommand, done: string) {
		setBusy(command.action === "set" ? "save" : "unset");
		setMessage(undefined);
		try {
			await change(command);
			if (row.credential) setText("");
			setMessage({ tone: "ok", text: done });
		} catch (error) {
			setMessage({ tone: "error", text: errorMessage(error) });
		} finally {
			setBusy(undefined);
		}
	}
	const save = (value: string) =>
		apply({ action: "set", key: row.key, value }, "Saved to your Octocode settings. New sessions use it.");
	const unset = () => apply({ action: "unset", key: row.key }, "Removed from your Octocode settings.");
	const submit = (event: SubmitEvent) => {
		event.preventDefault();
		if (text.trim()) void save(text.trim());
	};
	const current = row.value === true || (row.value === null && row.default === true);

	return (
		<form className="config-edit" onSubmit={submit} aria-label={`Change ${row.key}`}>
			{isSwitch ? (
				<label htmlFor={`${id}-switch`}>
					<input
						id={`${id}-switch`}
						type="checkbox"
						aria-label={`Value for ${row.key}`}
						checked={current}
						aria-busy={busy === "save"}
						onChange={(event) => {
							if (!busy) void save(String(event.target.checked));
						}}
					/>
					{current ? "On" : "Off"}
				</label>
			) : (
				<>
					<input
						id={`${id}-value`}
						type={row.credential ? "password" : "text"}
						aria-label={row.credential ? `New value for ${row.key}` : `Value for ${row.key}`}
						value={text}
						maxLength={4096}
						autoComplete="off"
						spellCheck={false}
						placeholder={row.credential ? (row.set ? "Enter a new key to replace it" : "Enter a key") : undefined}
						onChange={(event) => setText(event.target.value)}
					/>
					<Button type="submit" size="sm" variant="primary" loading={busy === "save"} disabled={!text.trim() || !!busy}>
						{row.credential ? (row.set ? "Replace" : "Add") : "Save"}
					</Button>
				</>
			)}
			{row.set && row.source !== "env" && (
				<Button size="sm" loading={busy === "unset"} disabled={!!busy} onClick={() => void unset()}>
					Unset
				</Button>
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
