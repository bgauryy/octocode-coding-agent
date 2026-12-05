import { readFileSync, rmSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { atomicWriteFileSync } from "@octocodeai/octocode-common/atomic-file";
import { notify } from "./mirror-writes.ts";
import { backupSessionFile } from "./repair.ts";
import { withSessionFileLock } from "./shared-file.ts";
import type { SessionState } from "./state.ts";
import { loadSessionFile } from "./storage.ts";
import { indexSessionEntries } from "./tree.ts";
import { upgradeSessionEntries } from "./upgrade.ts";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";

/**
 * Upgrades the entries of a session just opened from `file` (`upgrade.ts`) and rewrites the file once. The original is
 * copied to a `.bak` first and kept until the rewritten file reads back with the upgraded entries first; a file that
 * does not is restored from it. The check and any restore hold the file lock, and records another process appended
 * after the rewrite are not a mismatch. A file that cannot be written (a read-only folder) keeps the upgrade in memory only: it
 * is untouched on disk and upgraded again at the next open. `rewrite` replaces the file with the state's entries.
 */
export function upgradeOpenedSession(state: SessionState, file: string, rewrite: (state: SessionState) => void): void {
	const upgraded = upgradeSessionEntries(state.fileEntries);
	if (!upgraded) return;
	state.fileEntries = upgraded;
	state.leafId = indexSessionEntries(upgraded, state.byId, state.labelsById, state.labelTimestampsById);
	if (!state.persist) return;
	let backup: string | undefined;
	try {
		backup = withSessionFileLock(file, () => backupSessionFile(file));
		rewrite(state);
	} catch (error) {
		// The replacement is atomic: the file is as it was.
		if (backup !== undefined) rmSync(backup, { force: true });
		const reason = errorMessage(error);
		notify(
			`Session ${file} was not upgraded on disk (${reason}); it is upgraded in memory and tried again at the next open.`,
			state,
		);
		return;
	}
	const written = backup;
	withSessionFileLock(file, () => {
		const entries = loadSessionFile(file).entries;
		if (isDeepStrictEqual(entries.slice(0, state.fileEntries.length), state.fileEntries)) return;
		atomicWriteFileSync(file, readFileSync(written), { mode: 0o600 });
		throw new Error(
			`Upgrading session ${file} failed: it did not read back as written. The original was restored; a copy is ${written}.`,
		);
	});
	rmSync(written, { force: true });
}
