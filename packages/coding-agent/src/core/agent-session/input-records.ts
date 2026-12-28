import { randomUUID } from "node:crypto";
import { InputJournal, type SavedInput } from "./input-journal.ts";
import type { EntryReceipt } from "../session-manager/entry-receipt.ts";
import type { AgentMessage } from "@octocodeai/octocode-agent-core";
import type { TextContent, PromptAttachment } from "@octocodeai/octocode-ai/compat";
import { assertAttachmentsSupported } from "@octocodeai/octocode-ai/utils/document-input";
import { withoutSourceHeader } from "@octocodeai/octocode-common/text";
import { inputOrigin, type InputOrigin as ClientOrigin } from "../input-origin.ts";
import type { InputOrigin } from "../session-manager/types.ts";
import type { SessionInternals } from "./host.ts";
import type { PendingUserInput, QueuedInput } from "./types.ts";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";

export interface QueuedEntry {
	entryId: string;
	/** Expanded prompt including any source header omitted from the queue display. */
	prompt: string;
	id: string;
	mode: "steer" | "followUp";
	text: string;
	message: Extract<AgentMessage, { role: "user" }>;
	/** The client the message was sent from: delivery runs the work it triggers under this origin. */
	client: ClientOrigin;
	/** Out of the agent's queue while the user edits it; the entry keeps its place here. */
	held?: true;
}

/** Live user messages, their input metadata and their reserved transcript receipts. */
export abstract class UserInputRecords {
	// Selected batches retain metadata across clearQueue; removed queue objects are weakly held.
	protected readonly _pendingUserInputs = new WeakMap<AgentMessage, PendingUserInput>();
	/** How messages entered: the queue they came through, else what their input metadata says (kept when it is deleted). */
	protected readonly _origins = new WeakMap<AgentMessage, InputOrigin>();
	/** Messages in the agent's steering and follow-up queues, in queue order. Removed when delivery begins. */
	protected _queued: QueuedEntry[] = [];
	private _nextQueuedId = 1;
	private readonly journal?: InputJournal;
	private readonly receipts = new WeakMap<AgentMessage, EntryReceipt>();
	private recovered = false;
	/** Uncommitted input may return from the loop. Preserve its handle, client and pre-expansion content. */
	protected readonly _selected = new WeakMap<
		AgentMessage,
		{ entry: QueuedEntry; content: QueuedEntry["message"]["content"] }
	>();

	protected readonly host: Pick<SessionInternals, "session" | "emit" | "refreshContext">;

	constructor(host: Pick<SessionInternals, "session" | "emit" | "refreshContext">) {
		this.host = host;
		const manager = host.session.sessionManager;
		const file = manager?.getSessionFile?.();
		if (file && manager.isPersisted()) {
			this.journal = new InputJournal(manager, file);
			for (const row of this.journal.recover((id) => this.recorded(id))) {
				this._nextQueuedId = Math.max(this._nextQueuedId, Number(row.id.slice(1)) + 1);
				this.admit(row);
				this.recovered = true;
			}
		}
	}

	/** No delivery until the mode has installed its gates and subscribed to session events. */
	takeRecovery(): boolean {
		const recovered = this.recovered;
		this.recovered = false;
		if (recovered) this._emitQueueUpdate();
		return recovered;
	}

	interrupt(): void {
		this.journal?.interrupt();
	}

	dispose(): void {
		this.journal?.close();
	}

	receiptFor(message: AgentMessage): EntryReceipt | undefined {
		return this.receipts.get(message);
	}

	discard(message: AgentMessage): void {
		const receipt = this.receipts.get(message);
		if (receipt) this.journal?.finish(receipt.entryId);
		this.deleteUserInput(message);
	}

	/** Write before mutating either live queue. Selected work stays in the journal until its receipt. */
	protected save(next: QueuedEntry[], edit?: { entry: QueuedEntry; text: string }): void {
		if (!this.journal) return;
		this.journal.replace(
			this._queued,
			next.map((entry) => {
				const { id, entryId, mode, client, message, held, prompt } = entry;
				const replacement = edit?.entry.message === message ? edit.text : undefined;
				const input = this._pendingUserInputs.get(message);
				return {
					id,
					entryId,
					mode,
					client,
					held,
					prompt: replacement ?? prompt,
					images: input?.images,
					timestamp: message.timestamp,
					text: replacement ?? input?.text ?? prompt,
					source: input?.source ?? "interactive",
					expandedPaths: replacement === undefined && input?.expandedPaths ? [...input.expandedPaths] : undefined,
				};
			}),
		);
	}

	get steeringMessages(): readonly string[] {
		return this._texts("steer");
	}

	get followUpMessages(): readonly string[] {
		return this._texts("followUp");
	}

	/** Queued messages in delivery order: steering first, then follow-ups. */
	get queuedInputs(): readonly QueuedInput[] {
		return [...this._entries("steer"), ...this._entries("followUp")].map((entry) => ({
			id: entry.id,
			mode: entry.mode,
			text: entry.text,
			imageCount: Array.isArray(entry.message.content)
				? entry.message.content.filter((part) => part.type === "image").length
				: 0,
			source: this._pendingUserInputs.get(entry.message)?.source ?? "interactive",
			...(entry.held ? { held: true as const } : {}),
		}));
	}

	protected _entries(mode: "steer" | "followUp"): QueuedEntry[] {
		return this._queued.filter((entry) => entry.mode === mode);
	}

	protected _texts(mode: "steer" | "followUp"): string[] {
		return this._entries(mode).map((entry) => entry.text);
	}

	/** How a user message entered the agent, for its stored entry; undefined when nothing recorded it. */
	originOf(message: AgentMessage): InputOrigin | undefined {
		const queued = this._origins.get(message);
		if (queued) return queued;
		const input = this._pendingUserInputs.get(message);
		if (!input) return undefined;
		return input.origin ?? (input.source === "interactive" ? "typed" : "api");
	}

	/** The `user_input` metadata of a queued or starting message. */
	getUserInput(message: AgentMessage): PendingUserInput | undefined {
		return this._pendingUserInputs.get(message);
	}

	setUserInput(message: AgentMessage, input: PendingUserInput): void {
		this._pendingUserInputs.set(message, input);
		const entryId = input.queueEntryId;
		if (entryId && this.journal) {
			this.receipts.set(message, { entryId, recorded: () => this.recorded(entryId) });
		}
	}

	private recorded(entryId: string): void {
		try {
			this.journal?.finish(entryId);
		} catch (error) {
			this.host.session.featureHost.emitError({
				source: "<queue>",
				event: "queued_input",
				error: errorMessage(error),
			});
		}
	}

	deleteUserInput(message: AgentMessage): void {
		const origin = this.originOf(message);
		if (origin) this._origins.set(message, origin);
		this._pendingUserInputs.delete(message);
		this._selected.delete(message);
	}

	protected _emitQueueUpdate(): void {
		this.host.emit({
			type: "queue_update",
			steering: this._texts("steer"),
			followUp: this._texts("followUp"),
		});
	}

	/** Queue an expanded steering or follow-up message. */
	async queue(
		mode: "steer" | "followUp",
		text: string,
		images?: PromptAttachment[],
		input?: PendingUserInput,
	): Promise<void> {
		assertAttachmentsSupported(this.host.session.model, images ?? []);
		const row: SavedInput = {
			id: `q${this._nextQueuedId++}`,
			entryId: randomUUID(),
			mode,
			client: inputOrigin(),
			timestamp: Date.now(),
			prompt: text,
			text: input?.text ?? text,
			source: input?.source ?? "interactive",
			images,
			expandedPaths: input?.expandedPaths && [...input.expandedPaths],
		};
		this.admit(row, true);
		this._emitQueueUpdate();
	}

	private admit(row: SavedInput, save = false): void {
		const { id, entryId, mode, client, held, images, timestamp, prompt, text, source, expandedPaths } = row;
		const content: (TextContent | PromptAttachment)[] = [{ type: "text", text: prompt }, ...(images ?? [])];
		const message: QueuedEntry["message"] = { role: "user", content, timestamp };
		this.setUserInput(message, {
			text,
			images,
			source,
			expandedPaths: expandedPaths && new Set(expandedPaths),
			queueEntryId: entryId,
		});
		this._origins.set(message, mode === "steer" ? "steer" : "follow-up");
		const entry = { id, entryId, mode, client, held, prompt, text: withoutSourceHeader(prompt), message };
		if (save) this.save([...this._queued, entry]);
		this._queued.push(entry);
		if (held) return;
		if (mode === "steer") this.host.session.agent.steer(message);
		else this.host.session.agent.followUp(message);
	}
}
