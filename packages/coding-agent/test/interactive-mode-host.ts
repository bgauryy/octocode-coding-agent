/**
 * Fake InteractiveMode hosts for tests that drive one collaborator module directly. Like the mode's own host, the
 * fake gets every module-backed method, except the ones the test defines on it.
 */

import type { InteractiveModeHost } from "../src/modes/rust-tui/host/host.ts";
import { createInteractiveModeControllers } from "../src/modes/rust-tui/host/host-controllers.ts";
import * as loginFlow from "../src/modes/rust-tui/host/login-flow.ts";
import { createUiStore } from "../src/modes/rust-tui/host/state/store.ts";

/** The host methods whose implementations the Rust terminal host still runs, each taking the host first. */
const interactiveModeMethodImplementations: Record<string, unknown> = {
	getLoginProviderOptions: loginFlow.getLoginProviderOptions,
	handleProvidersCommand: loginFlow.handleProvidersCommand,
	showOAuthSelector: loginFlow.showOAuthSelector,
};

/**
 * Adds the missing host methods to `fake`, and a UI store when it has none (the mode's host always has one), and
 * returns it typed as a host.
 */
export function createFakeHost<T extends object>(fake: T): T & InteractiveModeHost {
	if (!("uiStore" in fake)) Object.assign(fake, { uiStore: createUiStore() });
	const methods = fake as Record<string, unknown>;
	for (const [name, implementation] of Object.entries(interactiveModeMethodImplementations)) {
		if (name in fake) continue;
		const call = implementation as (host: T, ...args: unknown[]) => unknown;
		methods[name] = (...args: unknown[]) => call(fake, ...args);
	}
	if (!("controllers" in fake)) {
		methods.controllers = createInteractiveModeControllers(fake as unknown as InteractiveModeHost);
	}
	return fake as T & InteractiveModeHost;
}
