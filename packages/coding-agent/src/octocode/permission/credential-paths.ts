import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getAgentDir, getOctocodeHome, getPiConfigDirs } from "../../config.ts";
import { modelsFileHoldsLiteralKey } from "../../core/models-json-keys.ts";
import { HOME_NAMES } from "../../storage/state-paths.ts";

/** Folders under the home folder that hold keys and tokens of other programs. */
const CREDENTIAL_FOLDERS = [".ssh", ".aws", ".gnupg"];

/** Octocode's credential stores in each folder a session loads them from: provider logins and MCP OAuth tokens. */
const STORE_FILES = ["auth.json", "mcp-auth.json"];

/**
 * Folders under the Octocode home that hold live tokens: `web/` (the web daemon's launch token in `daemon.json` and each
 * session's attach token under `attach/`, `web-daemon/paths.ts`), `api/` (each running instance's socket and bearer
 * token) and `child-credentials/` (a subagent's nonce and the MCP server credentials handed to it). With one, a script
 * could drive a session over loopback and answer its permission questions.
 */
const TOKEN_FOLDERS = ["web", HOME_NAMES.api, "child-credentials"];

function real(file: string): string {
	try {
		return fs.realpathSync(file);
	} catch {
		// A path that does not exist yet keeps its own spelling.
		return file;
	}
}

/**
 * What no `codemode` script reads: `auth.json` and `mcp-auth.json` in the agent directory, the Octocode home and Pi's
 * read-only fallback folders, a `models.json` there that holds a literal `apiKey`, the Octocode home's token folders, and
 * the home folder's `.ssh`, `.aws` and `.gnupg`. Each path is listed as given and with symlinks resolved, so a linked
 * home or agent directory stays covered.
 */
export function credentialPaths(): string[] {
	const octocodeHome = getOctocodeHome();
	const stores = [...new Set([getAgentDir(), octocodeHome, ...getPiConfigDirs()])];
	const paths = [
		...stores.flatMap((dir) => STORE_FILES.map((name) => path.join(dir, name))),
		...stores.map((dir) => path.join(dir, "models.json")).filter(modelsFileHoldsLiteralKey),
		...TOKEN_FOLDERS.map((name) => path.join(octocodeHome, name)),
		...CREDENTIAL_FOLDERS.map((name) => path.join(os.homedir(), name)),
	];
	return [...new Set(paths.flatMap((entry) => [entry, real(entry)]))];
}
