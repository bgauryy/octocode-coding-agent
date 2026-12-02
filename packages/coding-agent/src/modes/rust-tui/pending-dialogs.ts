/**
 * The dialogs waiting for the client's answer, with one owner. `createSessionUI` (`rpc-mode/ui-context.ts`) registers the
 * feature dialogs it sends in a plain map and removes them itself; the bridge's own dialogs, the client's answers, the
 * offered-options filter and the close at shutdown all go through here, over that same map (`registry`).
 */

import type { RpcExtensionUIResponse } from "../rpc/rpc-types.ts";
import type { PendingUiRequests } from "../rpc/rpc-mode/ui-context.ts";

const owners = new WeakMap<PendingUiRequests, PendingDialogs>();

export class PendingDialogs {
	/** The map `createSessionUI` is handed: the boundary to the code that owns its own entries. */
	readonly registry: PendingUiRequests;

	constructor(registry: PendingUiRequests = new Map()) {
		this.registry = registry;
		owners.set(registry, this);
	}

	/** The owner of `registry`: the same one for the same map. */
	static of(registry: PendingUiRequests): PendingDialogs {
		return owners.get(registry) ?? new PendingDialogs(registry);
	}

	get size(): number {
		return this.registry.size;
	}

	has(id: string): boolean {
		return this.registry.has(id);
	}

	/** Waits for the answer to dialog `id`; `resolve` runs once, with the answer or the cancellation. */
	register(id: string, resolve: (response: RpcExtensionUIResponse) => void): void {
		this.registry.set(id, { resolve });
	}

	/** Forgets dialog `id` without answering it (its dialog closed some other way). */
	release(id: string): void {
		this.registry.delete(id);
	}

	/** Gives the client's `response` to its dialog and forgets the dialog; false when none waits under that id. */
	resolve(id: string, response: RpcExtensionUIResponse): boolean {
		const waiting = this.registry.get(id);
		if (!waiting) return false;
		this.registry.delete(id);
		waiting.resolve(response);
		return true;
	}

	/**
	 * Makes dialog `id` accept only one of `options`, verbatim: any other `value` closes it as cancelled, so an approval
	 * or a choice never resolves to something the dialog did not offer.
	 */
	answerOnlyOffered(id: string, options: unknown): void {
		const waiting = this.registry.get(id);
		if (!waiting) return;
		const offered = new Set(Array.isArray(options) ? options.filter((option) => typeof option === "string") : []);
		this.register(id, (response) =>
			waiting.resolve(
				"value" in response && !offered.has(response.value)
					? { type: "extension_ui_response", id, cancelled: true }
					: response,
			),
		);
	}

	/** Nothing can answer the open dialogs any more (the client has gone): each closes with its default. */
	cancelAll(): void {
		const open = [...this.registry];
		this.registry.clear();
		for (const [id, waiting] of open) waiting.resolve({ type: "extension_ui_response", id, cancelled: true });
	}
}
