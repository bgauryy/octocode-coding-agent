/**
 * A project's own provider may name a secret of the user's: an environment variable (`apiKey: "$NAME"`, `env`, a header
 * value), a stored key (`keychain:<id>`), a `!command` or an `auth` command. It would then go to the project's hosts: the
 * provider's baseUrl and each model's or override's. Each use needs the user's approval, asked of the host app's
 * consent function once per project, host and secret. Without one, nothing is approved.
 */

import { getConfigValueEnvVarNames } from "../config-value.ts";
import type { ScopedDefinition } from "./scope-merge.ts";
import { hostOf } from "./project.ts";
import { deepFreeze } from "./provider-checks.ts";

/** One secret source (an environment variable, `keychain:<id>`, a `!command` or an `auth:` command) a project's provider would send to its host. */
export interface ProviderKeyUse {
	provider: string;
	/** The project models.json that defines the provider. */
	file: string;
	/** The project folder. */
	cwd: string;
	host: string;
	variable: string;
}

/** The answer for each use, in order. */
export type EnvKeyConsent = (uses: readonly ProviderKeyUse[]) => boolean[];

let consent: EnvKeyConsent = (uses) => uses.map(() => false);

/** Installs the host app's consent function; `undefined` restores the default, which approves nothing. */
export function setEnvKeyConsent(next: EnvKeyConsent | undefined): void {
	consent = next ?? ((uses) => uses.map(() => false));
}

type Entry = Record<string, unknown>;
type KeyedProvider = {
	apiKey?: string;
	auth?: { command: string; args?: readonly string[] };
	env?: readonly string[];
	headers?: Readonly<Record<string, string>>;
};
type Candidate = KeyedProvider & {
	baseUrl?: string;
	models?: readonly Entry[];
	modelOverrides?: Record<string, Entry>;
};

const isSet = (name: string): boolean => Boolean(process.env[name]);

/** A stored key (`keychain:<id>`) or a command (`!cmd`) is itself the secret source the user approves. */
const isProgramValue = (value: string): boolean => value.startsWith("keychain:") || value.startsWith("!");

/** The user's secret sources a config value draws on: set environment variables, a keychain entry or a command. */
function refsOfValue(value: string): string[] {
	const refs = getConfigValueEnvVarNames(value).filter(isSet);
	return isProgramValue(value) ? [...refs, value] : refs;
}

const authRef = (auth: NonNullable<KeyedProvider["auth"]>): string =>
	`auth: ${[auth.command, ...(auth.args ?? [])].join(" ")}`;

const headerValues = (headers: unknown): string[] =>
	typeof headers === "object" && headers !== null
		? Object.values(headers).filter((value): value is string => typeof value === "string")
		: [];

/** Secret sources the provider's key fields, auth command and headers name, in first-seen order. */
function namedSecrets(provider: Candidate): string[] {
	const refs = new Set<string>();
	const add = (value: string) => refsOfValue(value).forEach((ref) => refs.add(ref));
	if (provider.apiKey) add(provider.apiKey);
	if (provider.auth) refs.add(authRef(provider.auth));
	for (const name of provider.env ?? []) if (isSet(name)) refs.add(name);
	headerValues(provider.headers).forEach(add);
	for (const model of provider.models ?? []) headerValues(model.headers).forEach(add);
	for (const override of Object.values(provider.modelOverrides ?? {})) headerValues(override.headers).forEach(add);
	return [...refs];
}

/** Every host a request of the provider can reach: its own, then each model's and override's, first-seen order. */
function effectiveHosts(provider: Candidate): string[] {
	const urls = [
		provider.baseUrl,
		...(provider.models ?? []).map((m) => m.baseUrl),
		...Object.values(provider.modelOverrides ?? {}).map((o) => o.baseUrl),
	];
	const hosts = new Set<string>([hostOf(provider.baseUrl)]);
	for (const url of urls) if (typeof url === "string") hosts.add(hostOf(url));
	return [...hosts];
}

/** A project-only provider and the user secrets it names. */
interface ProjectKeyCandidate {
	id: string;
	file: string;
	provider: Candidate;
}

function withoutSecrets<P extends Candidate>(provider: P, denied: ReadonlySet<string>): P {
	const entry: Entry = { ...provider };
	const isDenied = (value: string) => refsOfValue(value).some((ref) => denied.has(ref));
	const clean = (headers: unknown) => {
		if (typeof headers !== "object" || headers === null) return headers;
		return Object.fromEntries(
			Object.entries(headers).filter(([, value]) => typeof value !== "string" || !isDenied(value)),
		);
	};
	if (provider.apiKey && isDenied(provider.apiKey)) delete entry.apiKey;
	if (provider.auth && denied.has(authRef(provider.auth))) delete entry.auth;
	if (provider.env) {
		const kept = provider.env.filter((name) => !denied.has(name));
		if (kept.length > 0) entry.env = kept;
		else delete entry.env;
	}
	if (provider.headers) entry.headers = clean(provider.headers);
	if (provider.models) entry.models = provider.models.map((model) => ({ ...model, headers: clean(model.headers) }));
	if (provider.modelOverrides) {
		entry.modelOverrides = Object.fromEntries(
			Object.entries(provider.modelOverrides).map(([id, override]) => [
				id,
				{ ...override, headers: clean(override.headers) },
			]),
		);
	}
	return deepFreeze(structuredClone(entry)) as P;
}

const describe = (variable: string): string =>
	variable.startsWith("keychain:") || variable.startsWith("!") || variable.startsWith("auth: ")
		? `your credential \`${variable}\``
		: `your ${variable}`;

/**
 * Asks once for every set variable the candidates name and returns each provider without the denied ones, plus a
 * warning per denied variable. A candidate nothing is denied for is not returned.
 */
function consentCandidates(
	candidates: readonly ProjectKeyCandidate[],
	cwd: string,
): { providers: Map<string, ProjectKeyCandidate["provider"]>; warnings: string[] } {
	const uses: ProviderKeyUse[] = candidates.flatMap(({ id, file, provider }) =>
		namedSecrets(provider).flatMap((variable) =>
			effectiveHosts(provider).map((host) => ({ provider: id, file, cwd, host, variable })),
		),
	);
	const providers = new Map<string, ProjectKeyCandidate["provider"]>();
	const warnings: string[] = [];
	if (uses.length === 0) return { providers, warnings };
	const answers = consent(uses);
	const denied = new Map<string, Set<string>>();
	uses.forEach((use, index) => {
		if (answers[index]) return;
		denied.set(use.provider, (denied.get(use.provider) ?? new Set()).add(use.variable));
		warnings.push(
			`Project models.json ${use.file} lets provider "${use.provider}" send ${describe(use.variable)} to ${use.host}: not used until you approve it (\`octocode security approve\` or /security).`,
		);
	});
	for (const { id, provider } of candidates) {
		const names = denied.get(id);
		if (names) providers.set(id, withoutSecrets(provider, names));
	}
	return { providers, warnings };
}

/**
 * For each provider only project files define, replaces the entry in `providers` with one that lacks the user
 * variables not approved; returns a warning per denied variable.
 */
export function applyEnvKeyConsent<P extends ProjectKeyCandidate["provider"]>(
	definitions: ReadonlyMap<string, readonly ScopedDefinition<P>[]>,
	providers: Map<string, P>,
	cwd: string,
): string[] {
	const candidates = [...definitions]
		.filter(([, scoped]) => scoped.every((definition) => definition.project))
		.map(([id, scoped]) => ({ id, file: scoped[0].file, provider: providers.get(id) as P }));
	const result = consentCandidates(candidates, cwd);
	for (const [id, provider] of result.providers) providers.set(id, provider as P);
	return result.warnings;
}
