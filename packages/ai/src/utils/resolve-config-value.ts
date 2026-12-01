/**
 * Resolve configuration values that may be shell commands, environment variables, or literals.
 * Used by auth-storage.ts and model-registry.ts.
 */

import {
	executeCommand,
	executeCommandAsync,
	executeCommandUncached,
	runCommandCachedAsync,
	runCommandUncached,
} from "./resolve-config-command.ts";

export { clearConfigValueCache, setConfigValueShell } from "./resolve-config-command.ts";
export { type CredentialCommand, forgetCredentialCommand, runCredentialCommand } from "./credential-command.ts";

const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_VAR_NAME_PREFIX_RE = /^[A-Za-z_][A-Za-z0-9_]*/;

type TemplatePart = { type: "literal"; value: string } | { type: "env"; name: string };

type ConfigValueReference = { type: "command"; config: string } | { type: "template"; parts: TemplatePart[] };

function appendLiteral(parts: TemplatePart[], value: string): void {
	if (!value) return;
	const previousPart = parts[parts.length - 1];
	if (previousPart?.type === "literal") {
		previousPart.value += value;
		return;
	}
	parts.push({ type: "literal", value });
}

function parseConfigValueTemplate(config: string): TemplatePart[] {
	const parts: TemplatePart[] = [];
	let index = 0;

	while (index < config.length) {
		const dollarIndex = config.indexOf("$", index);
		if (dollarIndex < 0) {
			appendLiteral(parts, config.slice(index));
			break;
		}

		appendLiteral(parts, config.slice(index, dollarIndex));
		const nextChar = config[dollarIndex + 1];

		if (nextChar === "$" || nextChar === "!") {
			appendLiteral(parts, nextChar);
			index = dollarIndex + 2;
			continue;
		}

		if (nextChar === "{") {
			const endIndex = config.indexOf("}", dollarIndex + 2);
			if (endIndex < 0) {
				appendLiteral(parts, "$");
				index = dollarIndex + 1;
				continue;
			}

			const name = config.slice(dollarIndex + 2, endIndex);
			if (ENV_VAR_NAME_RE.test(name)) {
				parts.push({ type: "env", name });
			} else {
				appendLiteral(parts, config.slice(dollarIndex, endIndex + 1));
			}
			index = endIndex + 1;
			continue;
		}

		const match = config.slice(dollarIndex + 1).match(ENV_VAR_NAME_PREFIX_RE);
		if (match) {
			parts.push({ type: "env", name: match[0] });
			index = dollarIndex + 1 + match[0].length;
			continue;
		}

		appendLiteral(parts, "$");
		index = dollarIndex + 1;
	}

	return parts;
}

function parseConfigValueReference(config: string): ConfigValueReference {
	if (config.startsWith("!")) {
		return { type: "command", config };
	}

	return { type: "template", parts: parseConfigValueTemplate(config) };
}

function resolveEnvConfigValue(name: string, env?: Record<string, string>): string | undefined {
	return env?.[name] || process.env[name] || undefined;
}

function getTemplateEnvVarNames(parts: TemplatePart[]): string[] {
	const names: string[] = [];
	for (const part of parts) {
		if (part.type !== "env" || names.includes(part.name)) continue;
		names.push(part.name);
	}
	return names;
}

function resolveTemplate(parts: TemplatePart[], env?: Record<string, string>): string | undefined {
	let resolved = "";
	for (const part of parts) {
		if (part.type === "literal") {
			resolved += part.value;
			continue;
		}
		const envValue = resolveEnvConfigValue(part.name, env);
		if (envValue === undefined) return undefined;
		resolved += envValue;
	}
	return resolved;
}

export function getConfigValueEnvVarNames(config: string): string[] {
	const reference = parseConfigValueReference(config);
	return reference.type === "template" ? getTemplateEnvVarNames(reference.parts) : [];
}

function getMissingConfigValueEnvVarNames(config: string, env?: Record<string, string>): string[] {
	return getConfigValueEnvVarNames(config).filter((name) => resolveEnvConfigValue(name, env) === undefined);
}

export function isCommandConfigValue(config: string): boolean {
	return parseConfigValueReference(config).type === "command";
}

export function isConfigValueConfigured(config: string, env?: Record<string, string>): boolean {
	return getMissingConfigValueEnvVarNames(config, env).length === 0;
}

/**
 * Resolve a config value (API key, header value, etc.) to an actual value.
 * - If starts with "!", executes the rest as a shell command and uses stdout (successes cached for a few minutes and
 *   refreshed in the background in their last minute, failures never)
 * - Interpolates "$ENV_VAR" or "${ENV_VAR}" references with the named environment variable
 * - In non-command values, "$$" escapes a literal "$" and "$!" escapes a literal "!"
 * - Otherwise treats the value as a literal
 */
export function resolveConfigValue(config: string, env?: Record<string, string>): string | undefined {
	const reference = parseConfigValueReference(config);
	if (reference.type === "command") {
		return executeCommand(reference.config);
	}
	return resolveTemplate(reference.parts, env);
}

/** `resolveConfigValue` without blocking the thread on a `!command`: the same command, cache and result. */
export function resolveConfigValueAsync(config: string, env?: Record<string, string>): Promise<string | undefined> {
	const reference = parseConfigValueReference(config);
	if (reference.type === "command") return executeCommandAsync(reference.config);
	return Promise.resolve(resolveTemplate(reference.parts, env));
}

/**
 * Resolve all header values using the same resolution logic as API keys.
 */
export function resolveConfigValueUncached(config: string, env?: Record<string, string>): string | undefined {
	const reference = parseConfigValueReference(config);
	if (reference.type === "command") {
		return executeCommandUncached(reference.config);
	}
	return resolveTemplate(reference.parts, env);
}

function throwUnresolvedTemplate(config: string, description: string, env?: Record<string, string>): never {
	const missingEnvVars = getMissingConfigValueEnvVarNames(config, env);
	if (missingEnvVars.length === 1) {
		throw new Error(`Failed to resolve ${description} from environment variable: ${missingEnvVars[0]}`);
	}
	if (missingEnvVars.length > 1) {
		throw new Error(`Failed to resolve ${description} from environment variables: ${missingEnvVars.join(", ")}`);
	}
	throw new Error(`Failed to resolve ${description}`);
}

export function resolveConfigValueOrThrow(config: string, description: string, env?: Record<string, string>): string {
	const reference = parseConfigValueReference(config);
	if (reference.type === "command") {
		// The cause names the exit status or timeout, never the command (it may hold a secret) or its output.
		const run = runCommandUncached(reference.config);
		if (run.value !== undefined) return run.value;
		throw new Error(
			`Failed to resolve ${description}: its secret command ${run.failure ?? "printed nothing or failed"}`,
		);
	}
	const resolvedValue = resolveTemplate(reference.parts, env);
	if (resolvedValue !== undefined) return resolvedValue;
	return throwUnresolvedTemplate(config, description, env);
}

/** Async non-blocking variant of `resolveConfigValueOrThrow` with TTL caching on successful `!command` outputs. */
export async function resolveConfigValueOrThrowAsync(
	config: string,
	description: string,
	env?: Record<string, string>,
): Promise<string> {
	const reference = parseConfigValueReference(config);
	if (reference.type === "command") {
		const run = await runCommandCachedAsync(reference.config);
		if (run.value !== undefined) return run.value;
		throw new Error(
			`Failed to resolve ${description}: its secret command ${run.failure ?? "printed nothing or failed"}`,
		);
	}
	const resolvedValue = resolveTemplate(reference.parts, env);
	if (resolvedValue !== undefined) return resolvedValue;
	return throwUnresolvedTemplate(config, description, env);
}

export function resolveHeadersOrThrow(
	headers: Record<string, string> | undefined,
	description: string,
	env?: Record<string, string>,
): Record<string, string> | undefined {
	if (!headers) return undefined;
	const resolved: Record<string, string> = {};
	for (const [key, value] of Object.entries(headers)) {
		resolved[key] = resolveConfigValueOrThrow(value, `${description} header "${key}"`, env);
	}
	return Object.keys(resolved).length > 0 ? resolved : undefined;
}

/** Async non-blocking variant of `resolveHeadersOrThrow` with TTL caching on successful `!command` header values. */
export async function resolveHeadersOrThrowAsync(
	headers: Record<string, string> | undefined,
	description: string,
	env?: Record<string, string>,
): Promise<Record<string, string> | undefined> {
	if (!headers) return undefined;
	const resolved: Record<string, string> = {};
	for (const [key, value] of Object.entries(headers)) {
		resolved[key] = await resolveConfigValueOrThrowAsync(value, `${description} header "${key}"`, env);
	}
	return Object.keys(resolved).length > 0 ? resolved : undefined;
}
