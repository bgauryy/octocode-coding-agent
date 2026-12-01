import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { canonicalPath } from "@octocodeai/octocode-common/canonical-path";
import { sessions, transcripts, workspaces, writerErrorKind } from "../../../../db/src/api.ts";
import { isCurrentWorkspace } from "../../storage/workspace.ts";
import { sharedAgentDb, sharedTranscriptWriter } from "../../storage/database.ts";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { readSessionHeaderForDiscovery } from "./storage.ts";

function runTrash(args: readonly string[]): Promise<{ ok: boolean; error?: Error; stderr: string }> {
	return new Promise((resolve) => {
		execFile("trash", args, { encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL" }, (error, _stdout, stderr) => {
			resolve({ ok: error === null, ...(error ? { error } : {}), stderr: stderr ?? "" });
		});
	});
}

/**
 * Delete a session file, trying the `trash` CLI first, then falling back to unlink
 */
export async function deleteSessionFile(
	sessionPath: string,
): Promise<{ ok: boolean; method: "trash" | "unlink"; error?: string }> {
	const target = canonicalPath(sessionPath);
	const header = readSessionHeaderForDiscovery(sessionPath);
	// Try `trash` first (if installed)
	const trashArgs = sessionPath.startsWith("-") ? ["--", sessionPath] : [sessionPath];
	// Bounded and asynchronous: a `trash` that stalls (a Finder prompt, a slow volume) never blocks the event loop.
	const trashResult = await runTrash(trashArgs);

	const getTrashErrorHint = (): string | null => {
		const parts: string[] = [];
		const stderr = trashResult.stderr.trim();
		if (trashResult.error) {
			const code = (trashResult.error as NodeJS.ErrnoException).code;
			const killed = (trashResult.error as { killed?: boolean }).killed;
			if (!stderr || typeof code === "string" || killed) {
				parts.push(trashResult.error.message.split("\n")[0] ?? trashResult.error.message);
			}
		}
		if (stderr) {
			parts.push(stderr.split("\n")[0] ?? stderr);
		}
		if (parts.length === 0) return null;
		return `trash: ${parts.join(" · ").slice(0, 200)}`;
	};

	const clearMirror = async (method: "trash" | "unlink") => {
		try {
			if (header && !existsSync(target)) {
				const agent = sharedAgentDb();
				const saved = transcripts.stamp(agent.mirror.db, header.id);
				const writer = sharedTranscriptWriter();
				if (saved?.file === target || (!saved && writer.pending > 0)) {
					if (saved?.file === target) {
						const bound = sessions.workspaceOf(agent.db, header.id);
						if (bound) {
							const owner = workspaces.byId(agent.db, bound);
							if (!owner || !isCurrentWorkspace(owner)) throw new Error("Workspace identity changed");
						}
					}
					try {
						await writer.submit({ kind: "remove-file", sessionId: header.id, file: target });
					} catch (writerError) {
						const kind = writerErrorKind(writerError);
						if (kind !== "unavailable" && kind !== "queue-full") throw writerError;
						agent.mirror.transaction(() => transcripts.removeFile(agent.mirror.db, target, header.id));
					}
				}
			}
			return { ok: true, method };
		} catch (error) {
			return {
				ok: false,
				method,
				error: `Session file removed. Could not remove database transcript: ${errorMessage(error)}`,
			};
		}
	};

	// If trash reports success, or the file is gone afterwards, treat it as successful
	if (trashResult.ok || !existsSync(sessionPath)) {
		return clearMirror("trash");
	}

	// Fallback to permanent deletion
	try {
		await unlink(sessionPath);
		return await clearMirror("unlink");
	} catch (err) {
		const unlinkError = errorMessage(err);
		const trashErrorHint = getTrashErrorHint();
		const error = trashErrorHint ? `${unlinkError} (${trashErrorHint})` : unlinkError;
		return { ok: false, method: "unlink", error };
	}
}
