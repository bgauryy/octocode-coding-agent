import { setImmediate as yieldToIO } from "node:timers/promises";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { onCustomMessageAdmitted } from "../../core/agent-session/custom-receipt.ts";
import type { Batch } from "../events/loop/types.ts";
import type { Held, Message, SendOptions } from "./gate-types.ts";

const SENDS_PER_TICK = 32;
const SYNCHRONOUS_SENDS = 8;
const SEND_BUDGET_MS = 8;

const isPromise = (value: unknown): value is Promise<void> =>
	typeof (value as { then?: unknown } | undefined)?.then === "function";

/**
 * Dispatches `message` and resolves as soon as the session admits it, rather than awaiting the full woken LLM run.
 * Only pre-admission rejections invoke `onPreAdmissionRejected` (route detach + `onDropped`); post-admission run errors
 * belong to the run itself (`wake-retry.ts`) and must not detach the live loop or replay already-admitted messages.
 */
export function sendRoutedMessage(
	sendMessage: (message: Message, options: SendOptions) => void | Promise<void>,
	message: Message,
	options: SendOptions,
	onPreAdmissionRejected: () => void,
): void | Promise<void> {
	let admitted = false;
	let resolveAdmitted: (() => void) | undefined;
	onCustomMessageAdmitted(message, () => {
		if (admitted) return;
		admitted = true;
		resolveAdmitted?.();
	});
	let sending: void | Promise<void>;
	try {
		sending = sendMessage(message, options);
	} catch (error) {
		if (!admitted) {
			onPreAdmissionRejected();
			throw error;
		}
		return;
	}
	if (!isPromise(sending) || admitted) {
		if (isPromise(sending)) sending.then(undefined, () => undefined);
		return;
	}
	return new Promise<void>((resolve, reject) => {
		resolveAdmitted = resolve;
		sending.then(
			() => resolve(),
			(error: unknown) => {
				if (admitted) {
					resolve();
					return;
				}
				onPreAdmissionRejected();
				reject(error);
			},
		);
	});
}

/** An explicit follow-up waits for the run to settle; everything else joins at a step boundary. */
export const afterRun = (held: Held): { afterRun?: true } =>
	held.options.deliverAs === "followUp" ? { afterRun: true } : {};

/** What the host of the loop answers while a batch goes out (`live-host.ts`). */
export interface RoutedHost {
	sending(seq: number, held: Held): void;
	assertOwner(): void;
	mayWake(): boolean;
	ending(): boolean;
}

/** What the gate lends to a batch's send. */
export interface RoutedGate {
	send(message: Message, options: SendOptions): void | Promise<void>;
	release(held: Held): void;
	track(labels: string[], sending: void | Promise<void>): void;
	publish(): void;
}

/** Hands one batch to the transcript, yielding between slices. A model turn can outlive the handoff. */
export function sendRouted(batch: Batch<Held>, host: RoutedHost, gate: RoutedGate): void | Promise<void> {
	const entries = batch.entries;
	// The session starts typed input itself. buildBatch puts it first.
	const wake = batch.trigger && entries[0]?.type !== "input";
	const labels: string[] = [];
	let index = 0;
	let reported = false;
	const failed = (each: Held, error: unknown) => {
		if (host.ending() && !reported) {
			reported = true;
			process.stderr.write(`octocode: a held wake message was not sent at session end: ${errorMessage(error)}\n`);
		}
		each.done.reject(error);
	};
	const slice = (): boolean => {
		const limit = Math.min(index + SENDS_PER_TICK, entries.length);
		const deadline = entries.length <= SYNCHRONOUS_SENDS ? undefined : performance.now() + SEND_BUDGET_MS;
		while (index < limit) {
			const entry = entries[index++];
			if (entry.type !== "event") continue;
			const each = entry.carry;
			if (each.companion) {
				each.done.resolve();
				continue;
			}
			host.assertOwner();
			gate.release(each);
			host.sending(entry.seq, each);
			labels.push(...each.labels);
			const triggerTurn = wake && index === entries.length && host.mayWake();
			try {
				const result = gate.send(each.message, {
					...each.options,
					// A follow-up waits for a run in progress; a batch that wakes an idle session joins the turn it starts.
					deliverAs: !wake && each.options.deliverAs === "followUp" ? "followUp" : "steer",
					triggerTurn,
				});
				if (triggerTurn && labels.length > 0) gate.track(labels, result);
				if (isPromise(result)) result.then(each.done.resolve, (error: unknown) => failed(each, error));
				else each.done.resolve();
			} catch (error) {
				failed(each, error);
			}
			if (deadline !== undefined && performance.now() >= deadline) break;
		}
		gate.publish();
		return index === entries.length;
	};
	if (slice()) return;
	const remaining = async () => {
		do {
			await yieldToIO();
		} while (!slice());
	};
	return remaining();
}
