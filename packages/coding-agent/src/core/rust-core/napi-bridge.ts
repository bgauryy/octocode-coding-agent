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
	NapiRoutedFrame,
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

const ADDON_ENV = "OCTOCODE_RUST_CORE_ADDON";

let cached: { addon: RustCoreNapiAddon | undefined } | undefined;

/**
 * Resolve `octocode-core.node` across:
 * 1. `OCTOCODE_RUST_CORE_ADDON` env override
 * 2. Platform package (`@octocodeai/octocode-agent-<platform>-<arch>/octocode-core.node`)
 * 3. Packaged addon inside `dist/native/rust/<platform>-<arch>/octocode-core.node`
 * 4. Monorepo cargo output (`../../target/release/octocode-core.node`)
 */
export function resolveRustCoreAddonPath(
	packageDir: string = getPackageDir(),
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
	arch: string = process.arch,
): string | undefined {
	const named = env[ADDON_ENV]?.trim();
	if (named) return fs.existsSync(named) ? path.resolve(named) : undefined;
	const platformKey = `${platform}-${arch}`;
	const pkgName = `@octocodeai/octocode-agent-${platformKey}`;
	const platformDir = `octocode-agent-${platformKey}`;
	// 1. Platform optionalDependency package (nested or hoisted node_modules, or sibling under @octocodeai/).
	let dir = path.resolve(packageDir);
	for (let depth = 0; depth < 8; depth++) {
		for (const candidate of [
			path.join(dir, "node_modules", pkgName, "octocode-core.node"),
			path.join(dir, "..", platformDir, "octocode-core.node"),
		]) {
			if (fs.existsSync(candidate)) return path.resolve(candidate);
		}
		const parent = path.resolve(dir, "..");
		if (parent === dir) break;
		dir = parent;
	}
	// 2. Packaged dist inside this package, then monorepo cargo output.
	for (const candidate of [
		path.join(packageDir, "dist", "native", "rust", platformKey, "octocode-core.node"),
		path.join(packageDir, "..", "..", "target", "release", "octocode-core.node"),
	]) {
		if (fs.existsSync(candidate)) return path.resolve(candidate);
	}
	return undefined;
}

/** Load the in-process addon (platform package, packaged dist, or `yarn build:rust`); `undefined` when absent or unloadable. */
export function loadRustCoreNapi(): RustCoreNapiAddon | undefined {
	if (cached) return cached.addon;
	const file = resolveRustCoreAddonPath();
	let addon: RustCoreNapiAddon | undefined;
	if (file) {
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
			`The Rust runtime (octocode-core.node for ${process.platform}-${process.arch}) was not found. Install @octocodeai/octocode-agent-${process.platform}-${process.arch} or build from source with \`yarn build:rust\`.`,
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
