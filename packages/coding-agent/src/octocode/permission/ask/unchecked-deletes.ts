import type { PermissionRequest } from "../request.ts";
import type { Decided } from "./types.ts";

/** Calls whose `shell.catastrophic` ask the user (or the user's hook) answered yes and that have not started: their `rm` runs unchecked (`cli/rm-guard.ts`). */
export class UncheckedDeletes {
	readonly #ids = new Set<string>();

	/** Records a decision. The last decision on an id holds: a provider may use one again for a later call. */
	record(request: PermissionRequest, verdict: Decided): void {
		const id = request.toolCallId ?? request.invocation?.toolCallId;
		if (id === undefined) return;
		this.#ids.delete(id);
		if (
			verdict.allowed &&
			(verdict.via === "user" || verdict.via === "hook") &&
			request.also?.includes("shell.catastrophic")
		)
			this.#ids.add(id);
	}

	/** Whether the call `id` was approved; an approval is spent by asking. */
	take(id: string): boolean {
		return this.#ids.delete(id);
	}

	clear(): void {
		this.#ids.clear();
	}
}
