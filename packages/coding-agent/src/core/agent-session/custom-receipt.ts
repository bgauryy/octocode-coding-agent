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
	admissions.set(
		message,
		previous
			? () => {
					previous();
					admitted();
				}
			: admitted,
	);
}

export function markCustomMessageAdmitted(message: object): void {
	const admitted = admissions.get(message);
	if (!admitted) return;
	admissions.delete(message);
	admitted();
}

export function carryCustomReceipt(from: object, to: CustomMessage): void {
	const receipt = receipts.get(from);
	if (receipt) receipts.set(to, receipt);
	const admitted = admissions.get(from);
	if (admitted) {
		admissions.set(to, () => {
			admissions.delete(from);
			admissions.delete(to);
			admitted();
		});
	}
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
