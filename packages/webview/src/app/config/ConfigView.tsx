import type {
	ConfigCredentialCommand,
	ConfigProviderCommand,
	ConfigSettingCommand,
	ConfigSnapshot,
	SignInCommand,
	SignInState,
} from "@octocodeai/octocode-contracts/config";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { plural } from "../model/format.ts";
import { StateMark } from "../ui/StateMark.tsx";
import { Badge, Button } from "../ui/primitives.tsx";
import { ConfigSection } from "./ConfigSection.tsx";
import { ConfigSkeleton } from "./ConfigSkeleton.tsx";
import type { SaveCredential } from "./CredentialEditor.tsx";
import { type HarnessApi, HarnessPanel } from "./HarnessPanel.tsx";
import type { AddMcp } from "./McpAddForm.tsx";
import { McpPanel, type McpAddStatus } from "./McpPanel.tsx";
import { type SetProvider, SourcesPanel } from "./ProviderControls.tsx";
import { ProviderTestProvider, type TestProviders } from "./ProviderTest.tsx";
import { ProvidersPanel } from "./ProvidersPanel.tsx";
import { type ResearchApi, ResearchPanel } from "./ResearchPanel.tsx";
import { RoutesPanel } from "./RoutesPanel.tsx";
import { type RunnersApi, RunnersPanel } from "./RunnersPanel.tsx";
import { type SecurityApi, SecurityPanel } from "./SecurityPanel.tsx";
import type { SaveSetting } from "./SettingEditor.tsx";
import { SettingsPanel } from "./SettingsPanel.tsx";
import { type ToolsApi, ToolsPanel } from "./ToolsPanel.tsx";
import { defaultProviderNotice } from "./default-provider-notice.ts";

type LoadState =
	| { status: "loading" }
	| { status: "error"; message: string; key: string }
	| { status: "ready"; snapshot: ConfigSnapshot; key: string };

function Workspace({ workspace }: { workspace: ConfigSnapshot["workspace"] }) {
	return (
		<section className="panel" aria-labelledby="config-workspace">
			<div className="panel-header">
				<h2 id="config-workspace">Workspace</h2>
			</div>
			<div className="config-row">
				{workspace ? (
					<>
						<div className="config-row-head">
							<span className="config-name">{workspace.repo}</span>
							<Badge
								tone={workspace.trusted ? "success" : "warning"}
								icon={<StateMark state={workspace.trusted ? "done" : "waiting"} size={12} />}
							>
								{workspace.trusted ? "Trusted" : "Not trusted"}
							</Badge>
						</div>
						{!workspace.trusted && (
							<p className="muted">Workspace settings are ignored until you trust this folder in a terminal session.</p>
						)}
					</>
				) : (
					<p className="muted">
						Machine settings only. Open a workspace with the switcher to see its trust and settings file.
					</p>
				)}
			</div>
		</section>
	);
}

export interface ConfigViewProps {
	/** The host's snapshot, for the chosen workspace when `repoId` is given. */
	load: (repoId?: string, signal?: AbortSignal) => Promise<ConfigSnapshot>;
	/** Changes one setting and returns the fresh snapshot. Settings are editable only when this is given and the host says the connection is `writable`. */
	save?: (command: ConfigSettingCommand) => Promise<ConfigSnapshot>;
	/** Sets, replaces or clears a provider key and returns the fresh snapshot (for the chosen workspace). Offered only when the host says the connection is `writable`. */
	saveCredential?: (command: ConfigCredentialCommand, repoId?: string) => Promise<ConfigSnapshot>;
	/** Starts, polls, answers or cancels a sign-in the host runs for a provider. Offered only when the host says the connection is `writable`. */
	signIn?: (command: SignInCommand) => Promise<SignInState>;
	/** Turns a provider or the Pi source on or off and returns the fresh snapshot. Offered only when the host says the connection is `writable`. */
	saveProvider?: (command: ConfigProviderCommand, repoId?: string) => Promise<ConfigSnapshot>;
	/** Tests one connected provider, or all of them, only when a Test button is pressed; used only when the host says the connection is `writable`. */
	testProviders?: TestProviders;
	/** Lists and switches the Harness panel's rows; used only when the host says the connection is `writable`. */
	harness?: HarnessApi;
	/** Lists the reviewed hooks, MCP servers and skills and records one decision; used only when the host says the connection is `writable`. */
	security?: SecurityApi;
	/** Lists and changes the External agents (vendor CLIs); used only when the host says the connection is `writable`. */
	runners?: RunnersApi;
	addMcp?: AddMcp;
	mcpAddStatus?: McpAddStatus;
	/** Lists each tool's exposure state and pins one tool; used only when the host says the connection is `writable`. */
	tools?: ToolsApi;
	/** Lists and changes the octocode-mcp research settings; used only when the host says the connection is `writable`. */
	research?: ResearchApi;
	/** The workspace whose trust and settings file are shown: the page's own (the switcher chooses it); none shows only machine settings. */
	repoId?: string;
	/** The panel to scroll to once loaded (`#settings?section=providers`). */
	section?: string;
}

/**
 * The Settings page: provider credential sources, allow-listed settings, subagent routes, MCP, Harness, runners,
 * security, tools, research, and workspace trust. Persistence, precedence and trust belong to the host.
 */
export function ConfigView(props: ConfigViewProps) {
	return <WorkspaceConfig key={props.repoId} {...props} />;
}

function WorkspaceConfig(props: ConfigViewProps) {
	const {
		load,
		save,
		saveCredential,
		saveProvider,
		testProviders,
		signIn,
		harness,
		security,
		runners,
		addMcp,
		mcpAddStatus,
		tools,
		research,
		repoId,
		section,
	} = props;
	const [state, setState] = useState<LoadState>({ status: "loading" });
	const [attempt, setAttempt] = useState(0);
	const key = `${attempt}:${repoId ?? ""}`;
	// The latest `load`, so a parent that passes a new function on each render does not refetch.
	const loader = useRef(load);
	useEffect(() => {
		loader.current = load;
	}, [load]);

	useEffect(() => {
		const controller = new AbortController();
		const loaded = `${attempt}:${repoId ?? ""}`;
		loader.current(repoId, controller.signal).then(
			(snapshot) => {
				if (!controller.signal.aborted) setState({ status: "ready", snapshot, key: loaded });
			},
			(error: unknown) => {
				if (!controller.signal.aborted) setState({ status: "error", message: errorMessage(error), key: loaded });
			},
		);
		return () => controller.abort();
	}, [attempt, repoId]);

	const reload = useCallback(() => setAttempt((count) => count + 1), []);
	const refreshing = state.status !== "loading" && state.key !== key;
	const saveSetting = useMemo<SaveSetting | undefined>(
		() =>
			save &&
			(async (command) => {
				// Scope chooses the file; repoId makes the host return this workspace's effective settings.
				const next = await save(repoId ? { ...command, repoId } : command);
				setState((current) => (current.status === "ready" ? { ...current, snapshot: next } : current));
			}),
		[save, repoId],
	);
	const saveKey = useMemo<SaveCredential | undefined>(
		() =>
			saveCredential &&
			(async (command) => {
				const next = await saveCredential(command, repoId);
				setState((current) => (current.status === "ready" ? { ...current, snapshot: next } : current));
			}),
		[saveCredential, repoId],
	);

	const [notice, setNotice] = useState<string | undefined>();
	const setProvider = useMemo<SetProvider | undefined>(
		() =>
			saveProvider &&
			(async (command) => {
				const before = state.status === "ready" ? state.snapshot : undefined;
				const next = await saveProvider(command, repoId);
				setState((current) => (current.status === "ready" ? { ...current, snapshot: next } : current));
				setNotice(
					command.action === "set-default-provider" ? defaultProviderNotice(command.provider, before) : undefined,
				);
			}),
		[saveProvider, repoId, state],
	);

	if (state.status === "loading") return <ConfigSkeleton />;
	if (state.status === "error") {
		return (
			<div className="config-view">
				<p className="callout tone-danger" role="alert">
					Can't load settings: {state.message}
				</p>
				<div className="view-actions">
					<Button onClick={reload} loading={refreshing}>
						Try again
					</Button>
				</div>
			</div>
		);
	}
	const { snapshot } = state;
	const configured = snapshot.providers.filter((row) => row.configured).length;
	return (
		<div className="config-view">
			<div className="view-actions">
				<p className="muted" aria-live="polite">
					{plural(configured, "provider")} configured
				</p>
				<Button size="sm" onClick={reload} loading={refreshing}>
					Refresh
				</Button>
			</div>
			{notice && <output className="callout">{notice}</output>}
			<ConfigSection id="sources" activeSection={section}>
				<SourcesPanel sources={snapshot.sources ?? []} set={snapshot.writable ? setProvider : undefined} />
			</ConfigSection>
			<ConfigSection id="providers" activeSection={section}>
				<ProviderTestProvider test={snapshot.writable ? testProviders : undefined}>
					<ProvidersPanel
						setProvider={snapshot.writable ? setProvider : undefined}
						snapshot={snapshot}
						save={snapshot.writable ? saveKey : undefined}
						signIn={snapshot.writable ? signIn : undefined}
						onSignedIn={reload}
					/>
				</ProviderTestProvider>
			</ConfigSection>
			<ConfigSection id="settings" activeSection={section}>
				<SettingsPanel
					snapshot={snapshot}
					save={snapshot.writable ? saveSetting : undefined}
					workspace={repoId && snapshot.workspace ? { id: repoId, trusted: snapshot.workspace.trusted } : undefined}
				/>
			</ConfigSection>
			{snapshot.routes && (
				<ConfigSection id="routes" activeSection={section}>
					<RoutesPanel
						routes={snapshot.routes}
						settings={snapshot.settings}
						providers={snapshot.providers}
						save={snapshot.writable ? saveSetting : undefined}
					/>
				</ConfigSection>
			)}
			<ConfigSection id="mcp" activeSection={section}>
				<McpPanel
					add={snapshot.writable && !refreshing ? addMcp : undefined}
					status={mcpAddStatus}
					repoId={repoId}
					trusted={snapshot.workspace?.trusted === true}
				/>
			</ConfigSection>
			<ConfigSection id="harness" activeSection={section}>
				<HarnessPanel api={snapshot.writable ? harness : undefined} repoId={repoId} reloadKey={key} />
			</ConfigSection>
			<ConfigSection id="runners" activeSection={section}>
				<RunnersPanel api={snapshot.writable ? runners : undefined} reloadKey={key} />
			</ConfigSection>
			<ConfigSection id="security" activeSection={section}>
				<SecurityPanel api={snapshot.writable ? security : undefined} repoId={repoId} reloadKey={key} />
			</ConfigSection>
			<ConfigSection id="tools" activeSection={section}>
				<ToolsPanel api={snapshot.writable ? tools : undefined} repoId={repoId} reloadKey={key} />
			</ConfigSection>
			<ConfigSection id="research" activeSection={section}>
				<ResearchPanel api={snapshot.writable ? research : undefined} repoId={repoId} reloadKey={key} />
			</ConfigSection>
			<Workspace workspace={snapshot.workspace} />
		</div>
	);
}
