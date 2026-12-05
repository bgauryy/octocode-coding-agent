import { useMemo } from "react";
import type { createDaemonApi } from "../daemon/api.ts";
import { ConfigView } from "./ConfigView.tsx";

/** Binds machine, workspace and session settings to their host's routes. */
export function HostConfig({
	api,
	repoId,
	section,
}: {
	api: ReturnType<typeof createDaemonApi>;
	repoId?: string;
	section?: string;
}) {
	const controls = useMemo(
		() => ({
			harness: { list: api.harness, set: api.setHarness, preview: api.previewHarness },
			security: { list: api.security, act: api.decideSecurity },
			runners: { list: api.runners, act: api.actRunners },
			tools: { list: api.tools, pin: api.pinTool },
			research: { list: api.research, change: api.changeResearch },
		}),
		[api],
	);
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
			{...controls}
			repoId={repoId}
			section={section}
		/>
	);
}
