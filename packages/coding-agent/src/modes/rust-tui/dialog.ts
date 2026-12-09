/**
 * One `ui.request` dialog the bridge itself asks (folder trust, the session picker), on the same pending map as the
 * feature dialogs `createSessionUI` sends, so one `ui.response` path answers both and the client-mode signal closes both.
 */

import { randomUUID } from "node:crypto";
import type { TerminalUiRequest, TerminalUiResponse } from "@octocodeai/octocode-contracts";
import type { PendingUiRequests } from "../rpc/rpc-mode/ui-context.ts";
import type { RpcExtensionUIResponse } from "../rpc/rpc-types.ts";
import { PendingDialogs } from "./pending-dialogs.ts";
import { TransportClosedError } from "./transport.ts";

export interface DialogPorts {
	pending: PendingUiRequests;
	/** Sends one `ui.request`; throws `TransportClosedError` once the client has gone. */
	request(request: TerminalUiRequest): void;
	/** Sends `ui.dismiss` for a dialog closed by anything but its answer; throws as `request` does. */
	dismiss(id: string): void;
	/** Aborted when the client exits: an open dialog then resolves with its default. */
	signal: AbortSignal;
}

/** The requests of the dialogs still open: a client that lost track (`resync`) is asked each again, under its id. */
export class OpenDialogs {
	private readonly requests = new Map<string, TerminalUiRequest>();
	private readonly pending: PendingDialogs;

	constructor(pending: PendingUiRequests) {
		this.pending = PendingDialogs.of(pending);
	}

	/** A request on its way to the client: kept for as long as something waits for its answer. */
	sent(request: TerminalUiRequest): void {
		if (this.pending.has(request.id)) this.requests.set(request.id, request);
	}

	/** The requests still waiting for an answer, oldest first. */
	open(): TerminalUiRequest[] {
		for (const id of this.requests.keys()) if (!this.pending.has(id)) this.requests.delete(id);
		return [...this.requests.values()];
	}

	/** Clears tracked open dialogs, returning those still waiting so a session switch can dismiss them. */
	clear(): TerminalUiRequest[] {
		const open = this.open();
		this.requests.clear();
		return open;
	}
}

type DialogRequest = TerminalUiRequest extends infer R
	? R extends { id: string; type: "extension_ui_request" }
		? Omit<R, "id" | "type">
		: never
	: never;

/**
 * Asks `request` and resolves with `parse(answer)`, or `fallback` when the client cancels, the client goes away or the
 * signal aborts. `onOpen` gets the request id before the request is sent (a picker's rows are served by that id).
 * Rejects when the request cannot be sent for any reason but a client that has gone.
 */
export function askDialog<T>(
	ports: DialogPorts,
	request: DialogRequest,
	parse: (answer: TerminalUiResponse) => T,
	fallback: T,
	onOpen?: (id: string) => () => void,
): Promise<T> {
	if (ports.signal.aborted) return Promise.resolve(fallback);
	const pending = PendingDialogs.of(ports.pending);
	const id = randomUUID();
	const release = onOpen?.(id) ?? (() => {});
	return new Promise<T>((resolve, reject) => {
		const closeDialog = () => {
			pending.release(id);
			ports.signal.removeEventListener("abort", aborted);
			release();
		};
		const finish = (value: T) => {
			closeDialog();
			resolve(value);
		};
		const aborted = () => {
			try {
				ports.dismiss(id);
			} catch (error) {
				// A client that has already gone has nothing left to close.
				if (!(error instanceof TransportClosedError)) throw error;
			} finally {
				finish(fallback);
			}
		};
		ports.signal.addEventListener("abort", aborted, { once: true });
		pending.register(id, (response: RpcExtensionUIResponse) => {
			finish("cancelled" in response ? fallback : parse(response));
		});
		try {
			ports.request({ type: "extension_ui_request", id, ...request });
		} catch (error) {
			if (error instanceof TransportClosedError) return finish(fallback);
			closeDialog();
			reject(error instanceof Error ? error : new Error(String(error)));
		}
	});
}
