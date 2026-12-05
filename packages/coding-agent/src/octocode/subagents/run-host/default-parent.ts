import type { RunHostParent } from "./session.ts";

let loader: (() => Promise<RunHostParent>) | undefined;

/**
 * The composition root of the product (`main/native-features.ts`) registers what a run host takes from this process:
 * the native feature set every session registers and the terminal-layer pieces `modes/` owns. This layer must not
 * import `main/`, so it reads them through here; the loader runs on first use.
 */
export function registerDefaultRunHostParent(load: () => Promise<RunHostParent>): void {
	loader = load;
}

/** The registered parent. Throws when no composition root registered one: a run host never starts without native features. */
export async function defaultRunHostParent(): Promise<RunHostParent> {
	if (!loader)
		throw new Error(
			"No run host parent is registered: load `main/native-features.ts` (the product's composition root) before starting a session.",
		);
	return loader();
}
