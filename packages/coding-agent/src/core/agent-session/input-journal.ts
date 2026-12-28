import { existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { atomicWriteFileSync, sha256, syncDirectorySync } from "@octocodeai/octocode-common/atomic-file";
import { canonicalPath } from "@octocodeai/octocode-common/canonical-path";
import { getAgentDir } from "../../config.ts";
import type { InputOrigin } from "../input-origin.ts";
import type { SessionManager } from "../session-manager.ts";
import { pendingEntryWrite } from "../session-manager/entry-receipt.ts";
import { isSessionLockTimeout, lockSessionFile } from "../session-manager/shared-file.ts";
import type { PendingUserInput, QueuedInput } from "./types.ts";

/** The expanded prompt runs once. The input gate still needs the original text and source. */
export interface SavedInput {
	id: string;
	entryId: string;
	mode: QueuedInput["mode"];
	client: InputOrigin;
	held?: true;
	timestamp: number;
	prompt: string;
	text: string;
	source: PendingUserInput["source"];
	images?: PendingUserInput["images"];
	expandedPaths?: string[];
}

/** A malformed record must never turn into an instruction or acquire a different client's authority. */
function readInputs(file: string): SavedInput[] {
	const rows: SavedInput[] = JSON.parse(readFileSync(file, "utf8"));
	const ids = new Set<string>();
	const entries = new Set<string>();
	if (!Array.isArray(rows)) throw new Error("Invalid pending input queue");
	for (const row of rows) {
		if (
			!row ||
			typeof row.id !== "string" ||
			!/^q[1-9]\d*$/.test(row.id) ||
			!Number.isSafeInteger(Number(row.id.slice(1))) ||
			typeof row.entryId !== "string" ||
			!row.entryId ||
			entries.has(row.entryId) ||
			ids.has(row.id) ||
			!["steer", "followUp"].includes(row.mode) ||
			!["interactive", "feature", "rpc"].includes(row.source) ||
			!["terminal", "web", "acp", "rpc"].includes(row.client) ||
			(row.held !== undefined && (typeof row.held !== "boolean" || !row.held)) ||
			!Number.isFinite(row.timestamp) ||
			typeof row.prompt !== "string" ||
			typeof row.text !== "string" ||
			(row.expandedPaths !== undefined &&
				(!Array.isArray(row.expandedPaths) || !row.expandedPaths.every((path) => typeof path === "string"))) ||
			(row.images !== undefined &&
				(!Array.isArray(row.images) ||
					!row.images.every(
						(part) =>
							part &&
							(part.type === "image" || part.type === "document") &&
							typeof part.data === "string" &&
							typeof part.mimeType === "string",
					)))
		)
			throw new Error("Invalid pending input record");
		ids.add(row.id);
		entries.add(row.entryId);
	}
	return rows;
}

/**
 * Private to this home and transcript. A repository or imported JSONL cannot supply new prompts.
 * Keep the queue lock while delivery is outstanding. A second opener may read the transcript but
 * must not also start the queued turn. A dead writer's lock is reclaimed by the session lock helper.
 */
export class InputJournal {
	private readonly file: string;
	private unlock?: () => void;
	private pending: SavedInput[] = [];
	private readonly manager: SessionManager;
	constructor(manager: SessionManager, transcript: string) {
		this.manager = manager;
		const key = sha256(JSON.stringify([canonicalPath(transcript), manager.getSessionId()]));
		this.file = join(getAgentDir(), "pending-input", key + ".json");
	}
	recover(onRecorded: (id: string) => void): SavedInput[] {
		if (!existsSync(this.file)) return [];
		try {
			this.unlock = lockSessionFile(this.file, 0);
		} catch (error) {
			if (isSessionLockTimeout(error)) return [];
			throw error;
		}
		try {
			if (!existsSync(this.file)) {
				this.close();
				return [];
			}
			const rows = readInputs(this.file);
			const deliver: SavedInput[] = [];
			// A crash between the transcript append and the receipt callback leaves both copies.
			const remaining = rows.filter((row) => {
				const existing = this.manager.getEntry(row.entryId);
				if (!existing) {
					deliver.push(row);
					return true;
				}
				if (existing.type !== "message" || existing.message.role !== "user")
					throw new Error("Queued input conflicts with a transcript entry");
				// A rebind can see an in-memory entry still waiting on the transcript lock.
				const writing = pendingEntryWrite(existing);
				if (!writing) return false;
				void writing.then(() => onRecorded(row.entryId));
				return true;
			});
			this.pending = rows;
			if (!remaining.length || rows.length !== remaining.length) this.write(remaining);
			return deliver;
		} catch (error) {
			this.close();
			throw error;
		}
	}

	/** Selected inputs have left the editable queue but stay durable until their own receipt. */
	replace(previous: readonly { entryId: string }[], next: SavedInput[]): void {
		const visible = new Set(previous.map((entry) => entry.entryId));
		this.write([...this.pending.filter((row) => !visible.has(row.entryId)), ...next]);
	}

	/** Explicit Stop also cancels selected input that never reached its transcript append. */
	interrupt(): void {
		if (this.unlock) this.write([]);
	}

	finish(entryId: string): void {
		if (!this.unlock || !this.pending.some((row) => row.entryId === entryId)) return;
		this.write(this.pending.filter((row) => row.entryId !== entryId));
	}

	private write(rows: SavedInput[]): void {
		if (!this.unlock && !rows.length) return;
		const dir = dirname(this.file);
		if (!this.unlock) {
			this.manager.materialize();
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			this.unlock = lockSessionFile(this.file, 0);
			if (existsSync(this.file)) {
				this.close();
				throw new Error("Session has pending input. Reopen it before queueing more.");
			}
		}
		try {
			if (rows.length) atomicWriteFileSync(this.file, JSON.stringify(rows), { mode: 0o600 });
			else {
				unlinkSync(this.file);
				syncDirectorySync(dir);
				this.close();
			}
			this.pending = rows;
		} catch (error) {
			if (!this.pending.length) this.close();
			throw error;
		}
	}
	close(): void {
		this.unlock?.();
		this.unlock = undefined;
	}
}
