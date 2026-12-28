/** Immutable, credential-blind models.json snapshot. */

import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { formatValidationPath } from "@octocodeai/octocode-ai/utils/validation";
import { getModelsPath, providerFallbackDirs } from "../config.ts";
import { configDiscovery, discoveryInput } from "./discovery/service.ts";
import { providerSourceGate } from "./provider-sources/gate.ts";
import { jsonErrorLocation, stripJsonComments } from "@octocodeai/octocode-common/json";
import { normalizePath } from "@octocodeai/octocode-common/paths";
import { stripBom } from "@octocodeai/octocode-common/text";
import { errorMessage, isRecord } from "@octocodeai/octocode-contracts/guards";
import { modelsJsonWarnings } from "./model-config/warnings.ts";
import { baseUrlCredentialErrors, deepFreeze, usesSecretCommand } from "./model-config/provider-checks.ts";
import { officialEntryProblem } from "./model-config/builtin-guard.ts";
import { ModelsDiagnostics, type ModelsProject, untrustedProjectModelsWarning } from "./model-config/project.ts";
import { applyEnvKeyConsent } from "./model-config/env-key-consent.ts";
import { mergeProviderScopes, type ScopedDefinition } from "./model-config/scope-merge.ts";

import {
	FIELD_NAMES,
	modelsConfigValidator,
	providerConfigValidator,
	type ModelsJsonProvider,
} from "./model-config/schema.ts";
import { expandPiKeyNames, normalizeProviders } from "./model-config/normalize.ts";
import { salvageProvidersFromMalformedJson } from "./model-config/salvage.ts";
export {
	ModelsConfigSchema,
	ModelsJsonSchemas,
	modelsConfigValidator,
	type ModelsJsonModel,
	type ModelsJsonModelOverride,
	type ModelsJsonProvider,
	type ModelsJsonProviderDefaults,
} from "./model-config/schema.ts";

/** One immutable load of models.json. */
export class ModelConfig {
	private readonly providers: ReadonlyMap<string, ModelsJsonProvider>;
	private readonly error: string | undefined;
	private readonly warnings: readonly string[];
	private readonly files: ReadonlyMap<string, string>;
	private readonly refusals: readonly string[];
	/** Overrides, untrusted project files not read, and where each file sits. */
	readonly diagnostics: ModelsDiagnostics;

	private constructor(
		providers: ReadonlyMap<string, ModelsJsonProvider>,
		error?: string,
		warnings: readonly string[] = [],
		files: ReadonlyMap<string, string> = new Map(),
		refusals: readonly string[] = [],
		diagnostics = new ModelsDiagnostics(process.cwd()),
	) {
		this.diagnostics = diagnostics;
		this.providers = providers;
		this.error = error;
		this.warnings = warnings;
		this.files = files;
		this.refusals = refusals;
	}

	/**
	 * Octocode's own models.json merged with the project's and Pi's, field by field (`scope-merge.ts`): the narrower
	 * definition of a provider wins each field it names, in the order discovery ranks the files (product first, then
	 * scope): Octocode's project file, Octocode's global file, Pi's project file, Pi's global files. A project file may
	 * add models and tune defaults but not change `baseUrl`, `api`, `headers` or `apiKey` of a provider a global file
	 * defines; a provider only a project defines may not send a user environment variable to its host unapproved. A project file of a folder that is not trusted is not read;
	 * a warning says so.
	 */
	static async load(modelsJsonPath: string | undefined, project?: ModelsProject): Promise<ModelConfig> {
		if (!modelsJsonPath) return new ModelConfig(new Map());
		let paths = [modelsJsonPath];
		// Files read as Pi's (an official provider id in them is skipped with a warning, not refused).
		const fallbackFiles = new Set<string>();
		const projectFiles = new Set<string>();
		const notices: string[] = [];
		const diagnostics = new ModelsDiagnostics(project?.cwd ?? process.cwd());
		if (resolve(normalizePath(modelsJsonPath)) === resolve(getModelsPath())) {
			const input = discoveryInput({
				cwd: project?.cwd ?? process.cwd(),
				agentDir: dirname(getModelsPath()),
				projectTrusted: project?.isTrusted() ?? false,
				includeUntrusted: project !== undefined,
				piRoots: providerSourceGate.isEnabled("pi") ? providerFallbackDirs() : [],
			});
			const own = resolve(modelsJsonPath);
			const ranked: string[] = [];
			for (const { loaded, provenance } of configDiscovery.discover("model", input)) {
				if (!loaded) {
					if (provenance.notLoaded === "untrusted") {
						notices.push(untrustedProjectModelsWarning(provenance.path, input.cwd));
						diagnostics.noteUntrusted(provenance.path, input.cwd);
					}
					continue;
				}
				ranked.push(provenance.path);
				if (provenance.product === "pi") fallbackFiles.add(provenance.path);
				if (provenance.scope === "project") projectFiles.add(provenance.path);
			}
			// Octocode's global file is always read, even when it does not exist yet; it keeps its rank among the others.
			paths = ranked.some((file) => resolve(file) === own) ? ranked : [...ranked, modelsJsonPath];
		}
		const definitions = new Map<string, ScopedDefinition<ModelsJsonProvider>[]>();
		const errors: string[] = [];
		const warnings: string[] = [...notices];
		const refusals: string[] = [];
		// Files load concurrently; their definitions are collected in precedence order, so errors and warnings keep file
		// order. Pi's files are never ours to fix: an official id there is a warning.
		const configs = await Promise.all(
			paths.map((file) => ModelConfig.loadFile(file, { fallback: fallbackFiles.has(file) })),
		);
		for (const [index, config] of configs.entries()) {
			const isProject = projectFiles.has(paths[index]);
			// An unreadable project file is skipped, not fatal: the global providers keep loading.
			if (config.error) {
				if (isProject) warnings.push(`Project models.json skipped: ${config.error}`);
				else errors.push(config.error);
			}
			warnings.push(...config.warnings);
			refusals.push(...config.refusals);
			for (const [id, provider] of config.providers) {
				const file = config.files.get(id) ?? paths[index];
				definitions.set(id, [...(definitions.get(id) ?? []), { file, provider, project: isProject }]);
			}
		}
		const providers = new Map<string, ModelsJsonProvider>();
		const files = new Map<string, string>();
		for (const [id, scoped] of definitions) {
			const merged = mergeProviderScopes(id, scoped);
			warnings.push(...merged.warnings);
			providers.set(id, merged.provider);
			files.set(id, scoped[0].file);
			// Every override is told, once per load; the host named is the one requests now go to.
			for (const loser of scoped.slice(1)) {
				warnings.push(
					diagnostics.noteShadow(
						id,
						{ file: scoped[0].file, baseUrl: merged.provider.baseUrl, project: scoped[0].project },
						{ file: loser.file, baseUrl: loser.provider.baseUrl, project: loser.project },
					),
				);
			}
		}
		warnings.push(...applyEnvKeyConsent(definitions, providers, project?.cwd ?? process.cwd()));
		return new ModelConfig(
			providers,
			errors.length ? errors.join("\n\n") : undefined,
			warnings,
			files,
			refusals,
			diagnostics,
		);
	}

	/**
	 * One file alone: unlike `load`, Octocode's own file is not merged with Pi's, so its providers are its own.
	 * An entry with an official provider's id is refused (`getError` says why, the rest of the file loads); with
	 * `fallback` (a Pi file) it is skipped with a warning instead.
	 */
	static async loadFile(modelsJsonPath: string, options?: { fallback?: boolean }): Promise<ModelConfig> {
		const path = normalizePath(modelsJsonPath);
		let content: string;
		try {
			content = await readFile(path, "utf-8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return new ModelConfig(new Map());
			return new ModelConfig(new Map(), `Failed to load models.json: ${errorMessage(error)}\n\nFile: ${path}`);
		}

		const stripped = stripJsonComments(stripBom(content));
		let parsed: unknown;
		let salvagedParseError: string | undefined;
		try {
			parsed = JSON.parse(stripped);
		} catch (error) {
			const parseMsg = `Failed to parse models.json: ${jsonErrorLocation(error)}\n\nFile: ${path}`;
			const salvaged = salvageProvidersFromMalformedJson(stripped);
			if (!salvaged) return new ModelConfig(new Map(), parseMsg);
			parsed = { providers: salvaged };
			salvagedParseError = parseMsg;
		}

		const problem = normalizeProviders(parsed);
		if (problem) return new ModelConfig(new Map(), `Invalid models.json schema: ${problem}\n\nFile: ${path}`);
		if (options?.fallback) expandPiKeyNames(parsed);
		const validateModelsConfig = modelsConfigValidator();
		let candidateProviders: Record<string, ModelsJsonProvider>;
		const schemaRefusals: string[] = [];
		if (validateModelsConfig.Check(parsed)) {
			candidateProviders = parsed.providers;
		} else if (
			isRecord(parsed) &&
			isRecord(parsed.providers) &&
			Object.keys(parsed).every((key) => FIELD_NAMES.root.includes(key))
		) {
			const validateProvider = providerConfigValidator();
			candidateProviders = {};
			for (const [providerId, candidate] of Object.entries(parsed.providers)) {
				if (validateProvider.Check(candidate)) {
					candidateProviders[providerId] = candidate;
				} else {
					const providerErrors =
						validateProvider
							.Errors(candidate)
							.map((error) => `  - providers.${providerId}.${formatValidationPath(error)}: ${error.message}`)
							.join("\n") || "Unknown schema error";
					schemaRefusals.push(`Invalid models.json schema:\n${providerErrors}\n\nFile: ${path}`);
				}
			}
			if (Object.keys(candidateProviders).length === 0) {
				const errors =
					validateModelsConfig
						.Errors(parsed)
						.map((error) => `  - ${formatValidationPath(error)}: ${error.message}`)
						.join("\n") || "Unknown schema error";
				return new ModelConfig(new Map(), `Invalid models.json schema:\n${errors}\n\nFile: ${path}`);
			}
		} else {
			const errors =
				validateModelsConfig
					.Errors(parsed)
					.map((error) => `  - ${formatValidationPath(error)}: ${error.message}`)
					.join("\n") || "Unknown schema error";
			return new ModelConfig(new Map(), `Invalid models.json schema:\n${errors}\n\nFile: ${path}`);
		}

		const credentialErrors = baseUrlCredentialErrors(candidateProviders);
		if (credentialErrors.length > 0) {
			return new ModelConfig(
				new Map(),
				`Invalid models.json: a baseUrl must not carry credentials:\n${credentialErrors.join("\n")}\n\nFile: ${path}`,
			);
		}

		const providers = new Map<string, ModelsJsonProvider>();
		const refusals: string[] = [...(salvagedParseError ? [salvagedParseError] : []), ...schemaRefusals];
		for (const [providerId, provider] of Object.entries(candidateProviders)) {
			const problem =
				options?.fallback && usesSecretCommand(provider)
					? `Skipped provider "${providerId}" in ${path}: configure its secret command directly in Octocode.`
					: officialEntryProblem(providerId, provider, path);
			if (problem) {
				refusals.push(problem);
				continue;
			}
			providers.set(providerId, deepFreeze(structuredClone(provider)));
		}
		const warnings = modelsJsonWarnings(parsed, path, FIELD_NAMES);
		if (options?.fallback) warnings.push(...refusals.map((problem) => `${problem} Pi's file is left as it is.`));
		return new ModelConfig(
			providers,
			undefined,
			warnings,
			new Map([...providers.keys()].map((id) => [id, path])),
			options?.fallback ? [] : refusals,
		);
	}

	getProvider(providerId: string): ModelsJsonProvider | undefined {
		return this.providers.get(providerId);
	}

	/** The models.json file whose definition of the provider is the one in use. */
	getProviderFile(providerId: string): string | undefined {
		return this.files.get(providerId);
	}

	getProviderIds(): readonly string[] {
		return [...this.providers.keys()];
	}

	/** What the files could not load: unreadable or invalid files, then refused official-provider entries. */
	getError(): string | undefined {
		const messages = [...(this.error ? [this.error] : []), ...this.refusals];
		return messages.length > 0 ? messages.join("\n\n") : undefined;
	}

	/** Whether no providers could be read because a file failed to parse; valid sibling files or providers still load. */
	isUnreadable(): boolean {
		return this.error !== undefined && this.providers.size === 0;
	}

	/**
	 * What the files load despite: fields the schema does not know (a misspelled `apikey`) and `api` values no built-in
	 * API serves. Each names its file and provider. Unlike `getError`, nothing is dropped.
	 */
	getWarnings(): readonly string[] {
		return this.warnings;
	}
}
