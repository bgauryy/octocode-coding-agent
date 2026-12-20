import { requestMcpReload } from "../../../../mcp/src/api.ts";
import { getApplicationPortForSession } from "../../core/application/registry.ts";
import type { FeatureContext, FeatureSetup } from "../../core/features/index.ts";
import type { ModelRuntime } from "../../core/model-runtime.ts";
import { applyProviderVisibility } from "../../core/provider-models.ts";
import { applyProviderSources } from "../../core/provider-sources/apply.ts";
import { noticeDisabledProvider, type ProviderNoticeSession } from "../../core/provider-sources/notice.ts";
import type { SettingsManager } from "../../core/settings-manager.ts";

export interface ReloadableSession extends Partial<ProviderNoticeSession> {
	settingsManager?: SettingsManager;
	modelRuntime?: ModelRuntime;
	isStreaming?: boolean;
	reapplyContextBudget?: () => boolean;
	applyContextBudget?: () => void;
}

/**
 * Hot-reloads a running session when Local Web saves configuration (`config.changed`), without requiring `/reload`:
 * reloads `SettingsManager`, refreshes `ModelRuntime` + provider visibility & sources, re-applies context budget when
 * idle, syncs MCP servers, and publishes refreshed facts to connected TUI and Web streams.
 */
export async function reloadAttachedSession(
	api: FeatureSetup,
	ctx: FeatureContext,
	sessionId: string,
	overrides?: { session?: ReloadableSession; refreshFacts?: () => void },
): Promise<void> {
	const application = getApplicationPortForSession(sessionId) as
		| { session?: ReloadableSession; refreshFacts?: () => void }
		| undefined;
	const session = overrides?.session ?? application?.session;
	if (session?.settingsManager) {
		await session.settingsManager.reload();
	}
	if (session?.modelRuntime) {
		await session.modelRuntime.refresh();
		if (session.settingsManager) {
			applyProviderVisibility(session.modelRuntime, session.settingsManager);
			await applyProviderSources(session.modelRuntime, session.settingsManager.getProviderSources());
			if (typeof session.sendCustomMessage === "function") {
				noticeDisabledProvider(session as ProviderNoticeSession);
			}
		}
	} else {
		await ctx.modelRegistry.refresh();
	}
	if (typeof session?.reapplyContextBudget === "function") {
		session.reapplyContextBudget();
	} else if ((session ? !session.isStreaming : ctx.isIdle()) && typeof session?.applyContextBudget === "function") {
		session.applyContextBudget();
	}
	await requestMcpReload(api.channels).catch(() => undefined);
	(overrides?.refreshFacts ?? application?.refreshFacts)?.();
}
