/**
 * Writes the owner-only, secret-redacted debug log for `/debug`.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { atomicWriteFileSync } from "@octocodeai/octocode-common/atomic-file";
import { PRIVATE_FILE_MODE } from "@octocodeai/octocode-common/file-mode";
import { redactSecrets } from "@octocodeai/octocode-common/sanitize";
import { getDebugLogPath } from "../../../config.ts";

/**
 * Writes the debug log (the whole screen and every message): owner-only, credentials redacted, replaced atomically so a
 * pre-existing permissive file does not keep its mode. Returns its path.
 */
export function writeDebugLog(debugData: string): string {
	const debugLogPath = getDebugLogPath();
	fs.mkdirSync(path.dirname(debugLogPath), { recursive: true, mode: 0o700 });
	atomicWriteFileSync(debugLogPath, redactSecrets(debugData), { mode: PRIVATE_FILE_MODE });
	return debugLogPath;
}
