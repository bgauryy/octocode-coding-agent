import { useMemo } from "react";
import { takeAccess } from "../../access.ts";
import { ConfigView } from "../config/ConfigView.tsx";
import { createDaemonApi } from "../daemon/api.ts";
import { pageScope, scopedRoute } from "../../scope.ts";
import type { ViewProps } from "../extension.ts";

/** The id a session's host resolves to that session's repository. */
const SESSION_REPO_ID = "session";

/**
 * Provider sources, credentials with sign-in, provider switches, default model, Harness switches and tool pins, with
 * the page's own workspace. On the web daemon's page for a session the routes carry that session (`/s/<id>/...`), so
 * the Tools panel shows what the running session declares; on a workspace page without a session they are the daemon's
 * own routes with that workspace's id; on the session's own server they are the plain routes.
 */
export function SettingsPanel({ access, section }: { access: string; section?: string }) {
	const scope = pageScope();
	const workspace = scope?.kind === "repo" ? scope.id : undefined;
	const api = useMemo(
		() => (workspace ? createDaemonApi(access) : createDaemonApi(access, (route) => scopedRoute(route))),
		[access, workspace],
	);
	const harness = useMemo(() => ({ list: api.harness, set: api.setHarness, preview: api.previewHarness }), [api]);
	const security = useMemo(() => ({ list: api.security, act: api.decideSecurity }), [api]);
	const runners = useMemo(() => ({ list: api.runners, act: api.actRunners }), [api]);
	const tools = useMemo(() => ({ list: api.tools, pin: api.pinTool }), [api]);
	const research = useMemo(() => ({ list: api.research, change: api.changeResearch }), [api]);
	return (
		<ConfigView
			load={api.config}
			save={api.saveSetting}
			saveCredential={api.saveCredential}
			saveProvider={api.saveProvider}
			testProviders={api.testProviders}
			signIn={api.signIn}
			addMcp={api.addMcp}
			mcpAddStatus={api.mcpAddStatus}
			harness={harness}
			security={security}
			runners={runners}
			tools={tools}
			research={research}
			repoId={workspace ?? SESSION_REPO_ID}
			section={section}
		/>
	);
}

export function SettingsView({ params }: ViewProps) {
	return <SettingsPanel access={takeAccess()} section={params.section} />;
}
