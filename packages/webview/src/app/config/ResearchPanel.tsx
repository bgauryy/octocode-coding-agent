import type { ResearchConfigCommand, ResearchConfigList, ResearchSetting } from "@octocodeai/octocode-contracts/config";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { useEffect, useRef, useState } from "react";
import { Badge } from "../ui/primitives.tsx";
import { Origin, ResearchEditor, shown } from "./ResearchRow.tsx";

/** The host's research-settings routes: the list for a workspace, and one change that answers with the fresh list. */
export interface ResearchApi {
	list: (repoId?: string) => Promise<ResearchConfigList>;
	change: (command: ResearchConfigCommand) => Promise<ResearchConfigList>;
}

function Row({ row, change }: { row: ResearchSetting; change: (command: ResearchConfigCommand) => Promise<void> }) {
	const value = shown(row.value);
	const fallback = shown(row.default);
	return (
		<li className="config-row">
			<div className="config-row-head">
				<code className="config-name">{row.key}</code>
				{row.credential ? (
					<Badge tone={row.set ? "success" : "neutral"}>{row.set ? "Key set" : "No key"}</Badge>
				) : row.set ? (
					<code>{value === "" ? "(empty)" : value}</code>
				) : (
					<span className="muted">Not set</span>
				)}
				{!row.credential && fallback !== "" && <span className="muted">default {fallback}</span>}
				<Origin row={row} />
			</div>
			{row.setting && <p className="muted config-methods">{row.setting}</p>}
			<ResearchEditor key={row.key} row={row} change={change} />
		</li>
	);
}

/**
 * Every setting of the research tools (octocode-mcp), with its value, default and where the value comes from. The host
 * asks the research CLI and writes through it; the page sends one change and shows the answer. An API key is never
 * shown: only whether one is set. Without `api` (a published link) it says where to change settings.
 */
export function ResearchPanel({ api, repoId, reloadKey }: { api?: ResearchApi; repoId?: string; reloadKey: string }) {
	const [loaded, setLoaded] = useState<{ repoId?: string; list: ResearchConfigList } | undefined>();
	const list = loaded?.repoId === repoId ? loaded?.list : undefined;
	const [error, setError] = useState<string | undefined>();
	const hasApi = api !== undefined;
	const loader = useRef(api);
	useEffect(() => {
		loader.current = api;
	}, [api]);
	useEffect(() => {
		let current = true;
		loader.current?.list(repoId).then(
			(fetched) => {
				if (!current) return;
				setLoaded({ ...(repoId !== undefined ? { repoId } : {}), list: fetched });
				setError(undefined);
			},
			(caught: unknown) => {
				if (current) setError(errorMessage(caught));
			},
		);
		return () => {
			current = false;
		};
	}, [hasApi, repoId, reloadKey]);

	const change = async (command: ResearchConfigCommand) => {
		const fresh = await api!.change(repoId ? { ...command, repoId } : command);
		setLoaded({ ...(repoId !== undefined ? { repoId } : {}), list: fresh });
	};

	return (
		<section className="panel" aria-labelledby="config-research">
			<div className="panel-header">
				<h2 id="config-research">Research tools</h2>
				<p className="muted">
					Settings of the code research tools. Changes go to your Octocode settings file and apply to new sessions. A
					value set in the environment or a project file is shown where it comes from; unsetting removes it from your
					settings file only. API keys are never shown.
				</p>
			</div>
			{!api ? (
				<p className="panel-empty muted">
					Research settings are shown on the page the Octocode terminal opens (<code>/web</code>).
				</p>
			) : error ? (
				<p className="callout tone-danger" role="alert">
					Can't load the research settings: {error}
				</p>
			) : !list ? (
				<p className="panel-empty muted">Loading…</p>
			) : (
				<>
					{list.diagnostics.map((entry) => (
						<p key={`${entry.source_path ?? ""}:${entry.message}`} className="callout tone-warning">
							{entry.message}
						</p>
					))}
					<ul className="row-list" aria-label="Research settings">
						{list.settings.map((row) => (
							<Row key={row.key} row={row} change={change} />
						))}
					</ul>
				</>
			)}
		</section>
	);
}
