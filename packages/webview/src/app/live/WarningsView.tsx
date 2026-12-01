import { warningsRevision, type WarningEntry, type WarningSeverity } from "@octocodeai/octocode-contracts";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { useEffect, useState } from "react";
import { useStore } from "zustand";
import type { ViewProps } from "../extension.ts";
import { AlertIcon, CheckIcon } from "../ui/icons.tsx";
import { Button, EmptyState } from "../ui/primitives.tsx";
import { useLive } from "./session.tsx";

const GROUPS: { severity: WarningSeverity; label: string; tone: string }[] = [
	{ severity: "error", label: "Errors", tone: "tone-danger" },
	{ severity: "warning", label: "Warnings", tone: "tone-warning" },
	{ severity: "info", label: "Notes", tone: "tone-neutral" },
];
const MARK: Record<WarningSeverity, string> = { error: "✗", warning: "⚠", info: "ℹ" };

const STYLE = `
.warnings-view .warning-entry { border-left: 3px solid var(--tone); padding: 6px 12px; margin: 8px 0; }
.warnings-view .warning-title { font-weight: 600; }
.warnings-view .warning-detail { margin: 4px 0 0; padding-left: 16px; }
.warnings-view .warning-fix { display: flex; gap: 8px; align-items: center; margin-top: 6px; }
.warnings-view .warning-resolved { opacity: 0.6; }
`;

/** Only web links become anchors; any other scheme shows as text. */
const isWebLink = (url: string) => /^https?:\/\//i.test(url);

function Fix({ fix }: { fix: NonNullable<WarningEntry["fix"]> }) {
	const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
	return (
		<div className="warning-fix">
			{fix.command && (
				<>
					<code>{fix.command}</code>
					<Button
						aria-label={`Copy ${fix.command}`}
						onClick={() => {
							const clipboard = navigator.clipboard;
							if (!clipboard?.writeText) {
								setCopyState("failed");
								return;
							}
							void clipboard.writeText(fix.command ?? "").then(
								() => setCopyState("copied"),
								() => setCopyState("failed"),
							);
						}}
					>
						{copyState === "copied" ? "Copied" : copyState === "failed" ? "Copy failed" : "Copy"}
					</Button>
				</>
			)}
			{fix.url &&
				(isWebLink(fix.url) ? (
					<a href={fix.url} target="_blank" rel="noreferrer noopener">
						{fix.url}
					</a>
				) : (
					<span>{fix.url}</span>
				))}
		</div>
	);
}

function detailRows(lines: readonly string[]): { key: string; line: string }[] {
	const counts = new Map<string, number>();
	return lines.map((line) => {
		const next = (counts.get(line) ?? 0) + 1;
		counts.set(line, next);
		return { key: `${next}:${line}`, line };
	});
}

function Entry({ entry, tone }: { entry: WarningEntry; tone: string }) {
	return (
		<li className={`warning-entry ${tone}${entry.resolved ? " warning-resolved" : ""}`}>
			<div className="warning-title">
				{MARK[entry.severity]} {entry.title}
				{entry.count > 1 && <span className="muted"> ×{entry.count}</span>}
				{entry.resolved && <span className="muted"> (resolved)</span>}
			</div>
			{entry.detail.length > 0 && (
				<ul className="warning-detail">
					{detailRows(entry.detail).map(({ key, line }) => (
						<li key={key}>{line}</li>
					))}
				</ul>
			)}
			{entry.fix && <Fix fix={entry.fix} />}
		</li>
	);
}

/** What needs attention in this session, by severity, with the fix beside each. Reads again whenever the session says the list moved. */
export function WarningsView(_props: ViewProps) {
	const { api, session } = useLive();
	const application = useStore(session, (state) => state.application);
	const sessionId = application?.sessionId;
	const revision = application?.activities?.map(warningsRevision).find((value) => value !== undefined);
	const [entries, setEntries] = useState<WarningEntry[]>();
	const [error, setError] = useState("");
	const [showResolved, setShowResolved] = useState(false);

	useEffect(() => {
		if (!sessionId) return;
		const controller = new AbortController();
		api.warnings(sessionId, controller.signal).then(
			(snapshot) => {
				if (controller.signal.aborted) return;
				setEntries(snapshot.warnings);
				setError("");
			},
			(failure: unknown) => {
				if (!controller.signal.aborted) setError(errorMessage(failure));
			},
		);
		return () => controller.abort();
	}, [api, sessionId, revision]);

	const resolved = entries?.filter((entry) => entry.resolved).length ?? 0;
	const shown = entries?.filter((entry) => showResolved || !entry.resolved) ?? [];
	return (
		<div className="view warnings-view">
			<style>{STYLE}</style>
			<div className="view-heading">
				<h2>Warnings</h2>
				<p className="muted">What needs attention in this session, and how to fix it.</p>
			</div>
			{error && (
				<p className="callout tone-danger" role="alert">
					{error}
				</p>
			)}
			{entries && shown.length === 0 && !error && <EmptyState icon={<CheckIcon size={20} />} title="No warnings" />}
			{GROUPS.map(({ severity, label, tone }) => {
				const group = shown.filter((entry) => entry.severity === severity);
				if (group.length === 0) return null;
				return (
					<section key={severity} aria-label={label}>
						<h3 className="section-title">
							<AlertIcon size={14} /> {label} <span className="count">{group.length}</span>
						</h3>
						<ul className="plain-list">
							{group.map((entry) => (
								<Entry key={entry.id} entry={entry} tone={tone} />
							))}
						</ul>
					</section>
				);
			})}
			{resolved > 0 && (
				<label>
					<input type="checkbox" checked={showResolved} onChange={(event) => setShowResolved(event.target.checked)} />{" "}
					Show resolved ({resolved})
				</label>
			)}
		</div>
	);
}
