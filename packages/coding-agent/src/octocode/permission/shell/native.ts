import {
	type RustCoreNapiAddon,
	requireRustCoreNapi,
	type ShellParseInput,
	type ShellParseKind,
} from "../../../core/rust-core/napi-bridge.ts";

/**
 * The bash parse, answered by the Rust policy crate through the addon (`shellParse`). Every shell fact the permission
 * pipeline, reservations, clearing and the edit ledger read comes from here; there is no TypeScript parser. A missing
 * addon throws `RustRuntimeMissingError`. The answers are synchronous and depend only on the input (and `CDPATH`).
 */
const load: () => RustCoreNapiAddon = requireRustCoreNapi;

const MAX_SHELL_PARSE_CACHE = 64;
const rawParseCache = new Map<string, string>();

type HostEnv = NonNullable<ShellParseInput["env"]>;
const NATIVE_PROCESS_ENV: NodeJS.ProcessEnv = process.env;
const hostEnvCache = new WeakMap<NodeJS.ProcessEnv, HostEnv>();

function sameNames(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

export function shellParse<T>(kind: ShellParseKind, input: ShellParseInput): T {
	const addon = load();
	const serialized = JSON.stringify(input);
	const key = `${kind}\0${serialized}`;
	let raw = rawParseCache.get(key);
	if (raw !== undefined) {
		rawParseCache.delete(key);
		rawParseCache.set(key, raw);
		return JSON.parse(raw) as T;
	}
	raw = addon.shellParse(kind, serialized);
	if (rawParseCache.size >= MAX_SHELL_PARSE_CACHE) {
		const oldest = rawParseCache.keys().next().value;
		if (oldest !== undefined) rawParseCache.delete(oldest);
	}
	rawParseCache.set(key, raw);
	return JSON.parse(raw) as T;
}

/** The names set in `env` and whether `CDPATH` is, as the parse reads a line's environment. */
export function hostEnvironment(env: NodeJS.ProcessEnv): HostEnv {
	const cached = hostEnvCache.get(env);
	if (cached && Object.isFrozen(env)) return cached;
	const cdPath = Boolean(env.CDPATH);
	const rawKeys = Object.keys(env);
	const names = env === NATIVE_PROCESS_ENV ? rawKeys : rawKeys.filter((name) => env[name] !== undefined);
	if (cached && cached.cdPath === cdPath && sameNames(cached.names, names)) return cached;
	const value: HostEnv = { names, cdPath };
	hostEnvCache.set(env, value);
	return value;
}

/** Loads the addon; throws when it is missing. */
export function shellParserLoad(): void {
	load();
}
