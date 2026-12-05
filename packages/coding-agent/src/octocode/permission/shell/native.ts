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

export function shellParse<T>(kind: ShellParseKind, input: ShellParseInput): T {
	return JSON.parse(load().shellParse(kind, JSON.stringify(input))) as T;
}

/** The names set in `env` and whether `CDPATH` is, as the parse reads a line's environment. */
export const hostEnvironment = (env: NodeJS.ProcessEnv): NonNullable<ShellParseInput["env"]> => ({
	names: Object.keys(env).filter((name) => env[name] !== undefined),
	cdPath: Boolean(env.CDPATH),
});

/** Loads the addon; throws when it is missing. */
export function shellParserLoad(): void {
	load();
}
