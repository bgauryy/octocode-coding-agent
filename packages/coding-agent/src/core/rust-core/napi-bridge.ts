import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { getPackageDir } from "../../config.ts";
import type { RustCoreNapiAddon } from "./napi-bridge-types.ts";

export type {
	FileGuardHandle,
	FileMutationMode,
	GuardInspection,
	GuardKnownContent,
	GuardLineRange,
} from "./napi-file-guard.ts";
export type {
	ApplicationProjection,
	ProjectionDisplay,
	ProjectionFrame,
	ProjectionProjector,
	ProjectionStep,
} from "./napi-projection-types.ts";
export type {
	AppendMode,
	AppendResult,
	NapiPoolHandle,
	NapiSessionCodec,
	OwnSessionTail,
	ProcessRow,
	RustCacheFacts,
	RustCoreNapiAddon,
	RustModelEndpointConfig,
	RustTokenUsage,
	ShellParseInput,
	ShellParseKind,
} from "./napi-bridge-types.ts";

let cached: { addon: RustCoreNapiAddon | undefined } | undefined;

function addonPath(): string {
	return path.join(getPackageDir(), "..", "..", "target", "release", "octocode-core.node");
}

/** Load the in-process addon built by `yarn build:rust`; `undefined` when absent or unloadable. */
export function loadRustCoreNapi(): RustCoreNapiAddon | undefined {
	if (cached) return cached.addon;
	const file = path.resolve(addonPath());
	let addon: RustCoreNapiAddon | undefined;
	if (fs.existsSync(file)) {
		try {
			addon = createRequire(import.meta.url)(file) as RustCoreNapiAddon;
		} catch {
			addon = undefined;
		}
	}
	cached = { addon };
	return addon;
}

export function isRustCoreNapiAvailable(): boolean {
	return loadRustCoreNapi() !== undefined;
}

/** Thrown when the Rust runtime is needed and its addon is not built or cannot be loaded. */
export class RustRuntimeMissingError extends Error {
	constructor() {
		super(
			"The Rust runtime (target/release/octocode-core.node) is not built, so subagents cannot run. Build it with `yarn build:rust`.",
		);
		this.name = "RustRuntimeMissingError";
	}
}

/** The loaded addon; throws `RustRuntimeMissingError` when it is absent. */
export function requireRustCoreNapi(): RustCoreNapiAddon {
	const addon = loadRustCoreNapi();
	if (!addon) throw new RustRuntimeMissingError();
	return addon;
}
