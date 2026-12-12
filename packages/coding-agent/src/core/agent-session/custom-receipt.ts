import type { SessionInternals } from "./host.ts";
import type { CustomMessage } from "../messages.ts";
import type { SessionManagerApi } from "../session-manager/api.ts";
import type { EntryReceipt } from "../session-manager/entry-receipt.ts";

// A callback belongs to the local send. Only the entry ID goes on disk.
const receipts = new WeakMap<object, EntryReceipt>();
const admissions = new WeakMap<object, () => void>();

export function attachCustomReceipt(message: object, receipt: EntryReceipt): void {
	receipts.set(message, receipt);
}

/** Invoked once `message` is admitted into the session (queued, appended, or its woken run started). */
export function onCustomMessageAdmitted(message: object, admitted: () => void): void {
	const previous = admissions.get(message);
	let pending = true;
	const notify = () => {
		if (!pending) return;
		pending = false;
		if (admissions.get(message) === notify) admissions.delete(message);
		previous?.();
		admitted();
	};
	admissions.set(message, notify);
}

export function markCustomMessageAdmitted(message: object): void {
	const notify = admissions.get(message);
	admissions.delete(message);
	notify?.();
}

export function carryCustomReceipt(from: object, to: CustomMessage): void {
	const receipt = receipts.get(from);
	if (receipt) receipts.set(to, receipt);
	// Retry copies share one admission. A late copy cannot clear a subsequent registration.
	const notify = admissions.get(from);
	if (notify) admissions.set(to, notify);
}

/** Both immediate and queued delivery acknowledge at the same transcript append, before any model outcome. */
export function recordCustomMessage(
	manager: Pick<SessionManagerApi, "appendCustomMessageEntry">,
	message: CustomMessage,
): string {
	const receipt = receipts.get(message);
	const id = manager.appendCustomMessageEntry(
		message.customType,
		message.content,
		message.display,
		message.details,
		message.timestamp,
		receipt,
	);
	receipts.delete(message);
	markCustomMessageAdmitted(message);
	return id;
}

/** Publish records in append order. Reproject the transcript once after the batch, even on a partial write. */
export function appendCustomBatch(
	host: Pick<SessionInternals, "session" | "emit" | "refreshContext">,
	messages: readonly CustomMessage[],
	retain?: (unwritten: CustomMessage[]) => void,
): void {
	let written = 0;
	let changed = false;
	const manager = host.session.sessionManager;
	try {
		for (const message of messages) {
			const receipt = receipts.get(message);
			const replay = receipt && manager.getEntry(receipt.entryId);
			// Even a replay must validate the payload and join the original write receipt.
			recordCustomMessage(manager, message);
			written++;
			if (replay) continue;
			changed = true;
			// Views must see the events before a refresh can rebuild from the newly stored entries.
			host.emit({ type: "message_start", message });
			host.emit({ type: "message_end", message });
		}
	} finally {
		if (written < messages.length) retain?.(messages.slice(written));
		if (changed) host.refreshContext();
	}
}
