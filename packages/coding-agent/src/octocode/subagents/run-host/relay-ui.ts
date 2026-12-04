import type { SessionUI } from "../../../core/features/index.ts";
import type { HeadlessPorts, PendingRequests, UiResponse } from "./session.ts";

/** A child's `SessionUI` (the one RPC mode builds) whose requests go to `output`, and the answers that resolve them. */
export interface RequestUi {
	ui: SessionUI;
	/** Resolves the pending request the response names (`ChildRelay`'s `send`). */
	answer(response: Record<string, unknown>): void;
	/** Answers every request still open as cancelled. */
	cancelAll(): void;
}

/** The child's request UI: each dialog is sent through `output` as an `extension_ui_request` record and waits for `answer`. */
export function requestUi(ports: Pick<HeadlessPorts, "createUi">, output: (request: object) => void): RequestUi {
	const pending: PendingRequests = new Map();
	return {
		ui: ports.createUi(output, pending),
		answer: (response) => {
			const id = typeof response.id === "string" ? response.id : undefined;
			if (id) pending.get(id)?.resolve(response as UiResponse);
		},
		cancelAll: () => {
			for (const [id, request] of pending) request.resolve({ type: "extension_ui_response", id, cancelled: true });
			pending.clear();
		},
	};
}
