/**
 * What `small`, `medium`, `large` and each subagent profile run on, for the configuration page. The routing itself is
 * `routingFacts` (the same facts `/modelsettings` lists); this reads the models the settings and credentials offer and
 * reduces its answer to the contract. Read-only: no credential is refreshed and no request is sent.
 */

import type { ConfigRoutes } from "@octocodeai/octocode-contracts/config";
import { join } from "node:path";
import { routingCatalog } from "../../core/model-catalog/index-store.ts";
import { ModelRuntime } from "../../core/model-runtime.ts";
import type { SettingsManager } from "../../core/settings-manager.ts";
import { configuredSubagentModels } from "../subagents/configured-models.ts";
import { routingFacts } from "../subagents/models-command.ts";
import { loadProfiles } from "../subagents/profiles.ts";
import type { ModelRef } from "../subagents/tier.ts";

export interface TierRouteOptions {
	agentDir: string;
	cwd?: string;
	home?: string;
	env: NodeJS.ProcessEnv;
	trusted: boolean;
}

/** The routes for the startup model, or undefined when no startup model is set and offered (nothing routes then). */
export async function readTierRoutes(
	manager: SettingsManager,
	options: TierRouteOptions,
): Promise<ConfigRoutes | undefined> {
	const provider = manager.getDefaultProvider();
	const model = manager.getDefaultModel();
	if (!provider || !model) return undefined;
	const runtime = await ModelRuntime.create({
		authPath: join(options.agentDir, "auth.json"),
		modelsPath: join(options.agentDir, "models.json"),
		allowModelNetwork: false,
		readOnlyCredentials: true,
		refreshOnCreate: false,
	});
	try {
		runtime.setHiddenModels(manager.getHiddenModels());
		runtime.setDisabledProviders(manager.getDisabledProviders());
		const available: ModelRef[] = [...(await runtime.getAvailable())];
		const parent = available.find((entry) => entry.provider === provider && entry.id === model);
		const profiles = loadProfiles(options.cwd ?? options.agentDir, options.home, options.trusted, options.env);
		const facts = routingFacts(
			available,
			parent,
			profiles.values(),
			routingCatalog(),
			undefined,
			configuredSubagentModels(options.agentDir),
		);
		if (!facts) return undefined;
		return {
			sessionModel: facts.sessionModel,
			small: facts.small,
			medium: facts.medium,
			large: facts.large,
			profiles: Object.entries(facts.profiles)
				.slice(0, 128)
				.map(([name, runs]) => ({ name, runs })),
		};
	} finally {
		runtime.dispose();
	}
}
