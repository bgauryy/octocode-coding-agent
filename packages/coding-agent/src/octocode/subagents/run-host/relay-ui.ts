import type { SessionUI } from "../../../core/features/index.ts";
import { outsideRunEnv } from "./scoped-env.ts";
import { ChildRelay, type RelayHost } from "../relay.ts";
import type { HeadlessPorts, PendingRequests, UiResponse } from "./session.ts";

/** The child's UI, answered by the parent through `ChildRelay`, and what ends it. */
export interface RelayUi {
	ui: SessionUI;
	relay: ChildRelay;
	/** The secret the child's permission module signs its headers with (`PERMISSION_NONCE_FILE_ENV`). */
	nonce: string;
	/** Closes every dialog still open: the child's pending questions are answered as cancelled. */
	close(): void;
}

/**
 * A subagent's dialogs and permission asks reach the parent the way a process child's do: the child's `SessionUI` is
 * the one RPC mode builds (`ports.createUi`), its requests go to the same `ChildRelay` that decodes a process child's
 * `extension_ui_request` records, and the relay's answers resolve the pending request. No pipe sits in between. The relay
 * runs outside the child's environment scope: it is the parent's code.
 */
export function relayUi(
	who: { id: string; role?: string | undefined; goal?: string | undefined },
	host: RelayHost | undefined,
	nonce: string,
	ports: Pick<HeadlessPorts, "createUi">,
): RelayUi {
	const pending: PendingRequests = new Map();
	const relay = new ChildRelay(who, host, {
		nonce,
		send: (response) => {
			const id = typeof response.id === "string" ? response.id : undefined;
			if (id) pending.get(id)?.resolve(response as UiResponse);
		},
		onWaiting: (waiting) => host?.awaitingApproval?.(who.id, waiting),
	});
	const ui = ports.createUi(
		(request: object) => outsideRunEnv(() => relay.handle(request as Record<string, unknown>)),
		pending,
	);
	return {
		ui,
		relay,
		nonce,
		close: () => {
			relay.end();
			for (const [id, request] of pending) request.resolve({ type: "extension_ui_response", id, cancelled: true });
			pending.clear();
		},
	};
}
