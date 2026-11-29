import { builtinHarness, type HarnessDocument } from "./harness-document.ts";

let active: HarnessDocument | undefined;

/**
 * The resolved harness document child launches read: what the session loaded last (`useHarness`), else the built-in
 * one. Documents saved later reach sessions started after the save; a running session keeps what it loaded.
 */
export const activeHarness = (): HarnessDocument => active ?? builtinHarness();

/** Make `document` the one launches read; `undefined` returns to the built-in document. */
export function useHarness(document: HarnessDocument | undefined): void {
	active = document;
}

/** Run `read` with `document` active, then restore the previous one: a resolver reads its own document without changing the session's. */
export function withHarness<T>(document: HarnessDocument, read: () => T): T {
	const before = active;
	active = document;
	try {
		return read();
	} finally {
		active = before;
	}
}
