import fs from "node:fs";
import path from "node:path";
import { getPackageDir } from "../../config.ts";

/** Optional explicit path override to a compiled `octocode-core` binary. */
const OCTOCODE_CORE_BIN_ENV = "OCTOCODE_CORE_BIN";

function executableSuffix(): string {
	return process.platform === "win32" ? ".exe" : "";
}

function isExecutableFile(candidate: string): boolean {
	try {
		const stat = fs.statSync(candidate);
		return stat.isFile();
	} catch {
		return false;
	}
}

/**
 * Locate the in-repo compiled `octocode-core` binary (`OCTOCODE_CORE_BIN`, `target/release`, or `target/debug`).
 */
export function resolveRustCoreBinary(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const explicit = env[OCTOCODE_CORE_BIN_ENV]?.trim();
	if (explicit) {
		const resolved = path.resolve(explicit);
		return isExecutableFile(resolved) ? resolved : undefined;
	}

	const binName = `octocode-core${executableSuffix()}`;
	const repoRoot = path.resolve(getPackageDir(), "..", "..");
	const candidates = [
		path.join(repoRoot, "target", "release", binName),
		path.join(repoRoot, "target", "debug", binName),
	];
	return candidates.find(isExecutableFile);
}

/** Whether a compiled `octocode-core` binary is available on disk. */
export function hasRustCoreBinary(env: NodeJS.ProcessEnv = process.env): boolean {
	return resolveRustCoreBinary(env) !== undefined;
}
