import { bindToCurrentContext } from "@octocodeai/octocode-common/async-context";
import { envFlag, SUBAGENT_ENV } from "@octocodeai/octocode-common/env";
import type { ApplicationHandle } from "./handle.ts";
import { RustApplicationService } from "./rust-service.ts";
import { ApplicationService } from "./service.ts";
import type { ApplicationSession } from "./session-port.ts";

const services = new WeakMap<ApplicationSession, ApplicationHandle>();
const registered = new Set<ApplicationHandle>();
const openedListeners = new Set<(service: ApplicationHandle) => void>();

/**
 * Calls `listener` each time a port is opened, after it is registered and started (a subagent's: registered), so a
 * feature that publishes domain events can give a port that appears later (a host attaching to a running session)
 * what it published before. Returns the function that removes the listener.
 */
export function onApplicationPortOpened(listener: (service: ApplicationHandle) => void): () => void {
	const bound = bindToCurrentContext(listener);
	openedListeners.add(bound);
	return () => openedListeners.delete(bound);
}

export function getApplicationPort(session: ApplicationSession): ApplicationHandle {
	let service = services.get(session);
	if (!service) {
		const onDispose = (disposed: ApplicationHandle): void => {
			registered.delete(disposed);
			services.delete(session);
		};
		// A session the process runs (it can be watched and attached to) is projected by the Rust runtime; a subagent's
		// session, which only follows from its first observer, keeps the TypeScript projection.
		const main = typeof session.subscribe === "function" && !envFlag(process.env, SUBAGENT_ENV);
		service = main ? new RustApplicationService(session, onDispose) : new ApplicationService(session, onDispose);
		services.set(session, service);
		registered.add(service);
		// A view may attach to a running session (every other session has an attach endpoint), and then sees the
		// streamed text and tool progress so far: the port follows from the start. A subagent's session has no endpoint,
		// so its port follows from its first observer, if one ever comes (`ApplicationService.attach`).
		if (main) service.start();
		for (const listener of openedListeners) listener(service);
	}
	return service;
}

/** Close the session's port if one is open; never opens one (opening subscribes and projects the transcript). */
export function disposeApplicationPort(session: ApplicationSession): void {
	services.get(session)?.dispose();
}

export function getApplicationPortForSession(sessionId: string): ApplicationHandle | undefined {
	const matches = [...registered].filter((service) => service.sessionId === sessionId);
	if (matches.length > 1) throw new Error("Multiple active application sessions share this session ID");
	return matches[0];
}
