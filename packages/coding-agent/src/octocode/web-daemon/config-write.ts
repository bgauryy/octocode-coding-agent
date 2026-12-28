/**
 * The write path of the configuration page. The host owns persistence: a change goes through `SettingsManager`, which
 * locks and atomically replaces the settings file, keeps the keys it did not touch, and refuses a project write for an
 * untrusted folder. This module adds what the page needs on top: a refusal that says why (and a status for it), and the
 * rule that a file that failed to parse is never overwritten.
 */

import type { ConfigSettingCommand } from "@octocodeai/octocode-contracts/config";
import { join } from "node:path";
import type { ConfigAuditEntry } from "../../../../db/src/api.ts";
import { closestIds } from "../../configuration/result.ts";
import { writeSettingsKey } from "../../configuration/settings-write.ts";
import { keepDefaultInScope } from "../../core/agent-session/model-default.ts";
import { setProviderHiddenModels } from "../../core/provider-models.ts";
import { SettingsManager } from "../../core/settings-manager.ts";
import { resolveFolderTrust } from "../trust/resolve.ts";

/** A refused or failed write. `message` is fixed text; it never quotes file content. */
export class ConfigWriteError extends Error {
	readonly status: number;
	/** A short fixed code for the audit trail; never text from a file or a key. */
	readonly code: string;
	constructor(status: number, message: string, code = "refused") {
		super(message);
		this.name = "ConfigWriteError";
		this.status = status;
		this.code = code;
	}
}

/**
 * Runs one audited write. `entry` starts as `failed`; it becomes `ok` when `run` resolves, `refused` or `failed` from a
 * `ConfigWriteError`'s status, and carries its code (`write` for any other error). The entry is handed to `audit` on
 * every exit; the audit is best effort, so a missing database never undoes or hides a change that was made.
 */
export async function auditedWrite<T>(
	entry: ConfigAuditEntry,
	audit: ((entry: ConfigAuditEntry) => void) | undefined,
	run: () => Promise<T>,
): Promise<T> {
	try {
		const result = await run();
		entry.outcome = "ok";
		return result;
	} catch (error) {
		if (error instanceof ConfigWriteError) {
			entry.outcome = error.status >= 500 ? "failed" : "refused";
			entry.errorCode = error.code;
		} else entry.errorCode = "write";
		throw error;
	} finally {
		try {
			audit?.(entry);
		} catch {
			// The audit is best effort: a missing database must not undo or hide a change that was made.
		}
	}
}

/** Refuses a provider or model the runtime does not know, naming the closest known ones. Reads, never writes. */
async function assertKnownModel(agentDir: string, provider: string, model: string): Promise<void> {
	const { ModelRuntime } = await import("../../core/model-runtime.ts");
	const runtime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: join(agentDir, "models.json"),
		allowModelNetwork: false,
		readOnlyCredentials: true,
	});
	try {
		const known = runtime.getModels();
		if (known.some((entry) => entry.provider === provider && entry.id === model)) return;
		const providers = [...new Set(known.map((entry) => entry.provider))];
		if (!providers.includes(provider)) {
			const near = closestIds(provider, providers);
			throw new ConfigWriteError(
				400,
				`Unknown provider "${provider}".${near.length > 0 ? ` Closest: ${near.join(", ")}.` : ""} Hosts and custom providers are defined in models.json.`,
				"unknown-provider",
			);
		}
		const near = closestIds(
			model,
			known.filter((entry) => entry.provider === provider).map((entry) => entry.id),
		);
		throw new ConfigWriteError(
			400,
			`Unknown model "${model}" for ${provider}.${near.length > 0 ? ` Closest: ${near.join(", ")}.` : ""}`,
			"unknown-model",
		);
	} finally {
		runtime.dispose();
	}
}

export interface ConfigWriteOptions {
	agentDir: string;
	/** The workspace root the daemon resolved from `command.repoId`; absent when the id is unknown or not sent. */
	cwd?: string;
}

/**
 * Sets or clears one allow-listed setting in the global or the workspace settings file. A workspace write needs the
 * workspace to be trusted, as at startup. Resolves after the file is written; running sessions read it on `/reload`.
 */
export async function writeConfigSetting(command: ConfigSettingCommand, options: ConfigWriteOptions): Promise<void> {
	const workspace = command.scope === "workspace";
	if (workspace && command.key === "requestsPerMinute")
		throw new ConfigWriteError(400, "The request limit is a global setting; a workspace cannot set it.");
	if (workspace) {
		if (options.cwd === undefined) throw new ConfigWriteError(400, "Choose a workspace to change its settings.");
		if (resolveFolderTrust(options.cwd).state !== "trusted")
			throw new ConfigWriteError(
				403,
				"This workspace is not trusted, so its settings cannot be changed. Trust it with /trust in a terminal session.",
			);
	}
	const manager = SettingsManager.create(workspace ? options.cwd! : options.agentDir, options.agentDir, {
		projectTrusted: workspace,
	});
	const scope = workspace ? "project" : "global";
	// A file that did not parse is read as empty: writing now would replace it, so the write is refused instead.
	if (manager.drainErrors().some((error) => error.scope === scope))
		throw new ConfigWriteError(
			409,
			`The ${command.scope} settings file is invalid, so it was not changed. Fix it in a terminal first.`,
		);
	if (command.key === "modelDefault") {
		if (command.value && (!command.value.provider.trim() || !command.value.model.trim()))
			throw new ConfigWriteError(400, "Choose both a provider and a model.");
		const pair = command.value
			? { provider: command.value.provider.trim(), model: command.value.model.trim() }
			: undefined;
		if (pair) {
			await assertKnownModel(options.agentDir, pair.provider, pair.model);
			const hidden = manager.getHiddenModels()[pair.provider] ?? [];
			if (hidden.includes(pair.model)) {
				setProviderHiddenModels(
					manager,
					pair.provider,
					hidden.filter((id) => id !== pair.model),
				);
			}
			const nextEnabled = keepDefaultInScope(undefined, undefined, manager.getEnabledModels(), {
				provider: pair.provider,
				id: pair.model,
			} as never);
			if (nextEnabled) await manager.saveEnabledModels(nextEnabled);
		}
		manager.setDefaultSelectionPair(scope, pair);
	} else if (command.key === "terminal.nextSteps") {
		if (workspace) throw new ConfigWriteError(400, "Auto suggestions are a global setting.");
		await writeSettingsKey(
			{ settings: manager, agentDir: options.agentDir, cwd: options.agentDir, projectTrusted: false },
			"global",
			command.key,
			command.value ?? undefined,
		);
	} else if (command.key === "requestsPerMinute") {
		manager.setRequestsPerMinute(command.value ?? undefined);
	} else if (command.key === "defaultThinkingLevel") {
		manager.setDefaultThinkingLevel(command.value ?? undefined, scope);
	} else if (command.key === "contextBudget") {
		manager.setContextBudget(command.value ?? undefined, scope);
	} else if (
		command.key === "subagents.models.small" ||
		command.key === "subagents.models.medium" ||
		command.key === "subagents.models.large"
	) {
		if (workspace) throw new ConfigWriteError(400, `${command.key} is a global setting.`);
		const purpose = command.key.slice("subagents.models.".length) as "small" | "medium" | "large";
		manager.setSubagentModelRoute(purpose, command.value?.trim() || undefined);
	} else if (command.key === "modelThinkingLevel") {
		const slash = command.value.model.indexOf("/");
		if (slash <= 0 || slash >= command.value.model.length - 1)
			throw new ConfigWriteError(400, 'Model key must be "provider/modelId".');
		const provider = command.value.model.slice(0, slash);
		const modelId = command.value.model.slice(slash + 1);
		if (command.value.level === null) manager.removeModelThinkingLevel(provider, modelId, scope);
		else manager.setModelThinkingLevel(provider, modelId, command.value.level, scope);
	} else if (command.key === "modelContextBudget") {
		const slash = command.value.model.indexOf("/");
		if (slash <= 0 || slash >= command.value.model.length - 1)
			throw new ConfigWriteError(400, 'Model key must be "provider/modelId".');
		const provider = command.value.model.slice(0, slash);
		const modelId = command.value.model.slice(slash + 1);
		if (command.value.budget === null) manager.removeModelContextBudget(provider, modelId, scope);
		else manager.setModelContextBudget(provider, modelId, command.value.budget, scope);
	} else {
		manager.setDefaultSelection(scope, command.key, command.value ?? undefined);
	}
	await manager.flush();
	if (manager.drainErrors().length > 0)
		throw new ConfigWriteError(500, `The ${command.scope} settings file could not be written.`);
}
