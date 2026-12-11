import { discoverProviderModels } from "@octocodeai/octocode-ai/providers/discovery";
import { APP_NAME, getAgentDir } from "../config.ts";
import { ModelRuntime } from "../core/model-runtime.ts";
import { applyProviderVisibility, isModelHidden } from "../core/provider-models.ts";
import { providerSourceGate } from "../core/provider-sources/gate.ts";
import { SettingsManager } from "../core/settings-manager.ts";
import { isOfflineModeEnabled } from "../utils/env-flag.ts";
import { sanitizeTerminalText } from "@octocodeai/octocode-common/sanitize";

type Discovery = Awaited<ReturnType<typeof discoverProviderModels>>;

/** The text report of `models discover`; vendor ids, notes and links come from a remote `/models` response, so control sequences are stripped. */
export function discoveryLines(results: Discovery[]): string[] {
	const clean = (value: string) => sanitizeTerminalText(value);
	const lines: string[] = [];
	for (const result of results) {
		lines.push(`${clean(result.provider)}: ${result.status} (${result.models.length} models)`);
		if (result.note) lines.push(`  ${clean(result.note)}`);
		if (result.docs) lines.push(`  Documentation: ${clean(result.docs)}`);
		for (const model of result.models) lines.push(`  ${clean(model.id)}${model.known ? "" : " — metadata required"}`);
		if (result.missingFromVendor?.length)
			lines.push(`  Not listed by vendor: ${result.missingFromVendor.map(clean).join(", ")}`);
	}
	return lines;
}

const USAGE = [
	`Usage: ${APP_NAME} models <list|discover> [options]`,
	`  list [--provider <id>] [--json]             List configured models with default and off status (offline)`,
	`  discover [--provider <id>] [--offline] [--json]  Compare vendor model IDs with the local catalog`,
].join("\n");

async function runModelsList(args: string[]): Promise<void> {
	let providerId: string | undefined;
	let json = false;
	for (let index = 2; index < args.length; index++) {
		const arg = args[index];
		if (arg === "--provider") {
			const value = args[++index];
			if (!value || value.startsWith("--")) throw new Error("--provider requires an ID");
			providerId = value;
		} else if (arg === "--json") json = true;
		else throw new Error(`Unknown models list argument: ${arg}`);
	}
	const settings = SettingsManager.create(process.cwd(), getAgentDir());
	providerSourceGate.set(settings.getProviderSources());
	const runtime = await ModelRuntime.create({ allowModelNetwork: false, refreshOnCreate: false });
	try {
		applyProviderVisibility(runtime, settings);
		const disabled = new Set(settings.getDisabledProviders());
		const hidden = settings.getHiddenModels();
		const defaultProvider = settings.getDefaultProvider();
		const defaultModel = settings.getDefaultModel();
		const providers = providerId
			? runtime.getProviders().filter((provider) => provider.id === providerId)
			: runtime.getProviders().filter((provider) => runtime.hasConfiguredAuth(provider.id));
		const rows = providers
			.sort((a, b) => a.id.localeCompare(b.id))
			.flatMap((provider) =>
				runtime.getModels(provider.id).map((model) => ({
					provider: provider.id,
					id: model.id,
					...(disabled.has(provider.id) ? { providerDisabled: true } : {}),
					...(isModelHidden(hidden, provider.id, model.id) ? { hidden: true } : {}),
					...(defaultProvider === provider.id && defaultModel === model.id ? { default: true } : {}),
				})),
			);
		if (json) {
			console.log(JSON.stringify({ defaultProvider, defaultModel, models: rows }, null, 2));
			return;
		}
		if (rows.length === 0) {
			console.log(
				providerId
					? `No models found for provider "${providerId}".`
					: "No configured providers with models. Run /providers to sign in or add a key.",
			);
			return;
		}
		for (const row of rows) {
			const tags = [
				...(row.default ? ["default"] : []),
				...(row.providerDisabled ? ["provider off"] : []),
				...(row.hidden ? ["off"] : []),
			];
			const suffix = tags.length > 0 ? `  (${tags.join(", ")})` : "";
			console.log(`${sanitizeTerminalText(row.provider)}/${sanitizeTerminalText(row.id)}${suffix}`);
		}
	} finally {
		runtime.dispose();
	}
}

/** Explicit, read-only model listing and vendor discovery; never makes an inference request. */
export async function runModelDiscoveryCommand(args: string[]): Promise<boolean> {
	if (args[0] !== "models") return false;
	if (args.includes("--help") || args.includes("-h") || args[1] === "help" || args[1] === undefined) {
		console.log(USAGE);
		return true;
	}
	try {
		if (args[1] === "list") {
			await runModelsList(args);
			return true;
		}
		if (args[1] !== "discover") throw new Error("Expected models list or models discover");
		let providerId: string | undefined;
		let offline = isOfflineModeEnabled();
		let json = false;
		for (let index = 2; index < args.length; index++) {
			const arg = args[index];
			if (arg === "--provider") {
				const value = args[++index];
				if (!value || value.startsWith("--")) throw new Error("--provider requires an ID");
				providerId = value;
			} else if (arg === "--offline") offline = true;
			else if (arg === "--json") json = true;
			else throw new Error(`Unknown model discovery argument: ${arg}`);
		}
		const signal = AbortSignal.timeout(60_000);
		// As a session does: the `providerSources` setting decides whether Pi's files are read.
		providerSourceGate.set(SettingsManager.create(process.cwd(), getAgentDir()).getProviderSources());
		const runtime = await ModelRuntime.create({ allowModelNetwork: false, signal });
		const ids = providerId ? [providerId] : runtime.getProviders().map((provider) => provider.id);
		// Bound concurrency; vendor failures remain separate results.
		const results = [];
		for (let offset = 0; offset < ids.length; offset += 4) {
			results.push(
				...(await Promise.all(
					ids
						.slice(offset, offset + 4)
						.map((id) => discoverProviderModels(runtime, id, { allowNetwork: !offline, signal })),
				)),
			);
		}
		if (json) console.log(JSON.stringify(results, null, 2));
		else for (const line of discoveryLines(results)) console.log(line);
		if (results.some((result) => result.status === "error" || result.status === "unconfigured")) process.exitCode = 1;
	} catch (error) {
		console.error(error instanceof Error ? error.message : "Model discovery failed");
		process.exitCode = 1;
	}
	return true;
}
