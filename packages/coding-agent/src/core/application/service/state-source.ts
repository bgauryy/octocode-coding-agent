import type { ApplicationStateSource, ApplicationStateStore } from "../state.ts";

/**
 * The state store without `setState`: a view reads and follows what it draws but cannot write it. `observed` runs
 * before every read and subscription, so the service starts following its session for the view. A view hears each
 * published change once, when the service commits it (`revision`): an event first writes its collection, then the
 * delivery bumps the revision, and only the second write holds the whole event.
 */
export function readOnlyApplicationState(
	store: ApplicationStateStore,
	observed: () => void = () => undefined,
): ApplicationStateSource {
	return {
		getState: () => {
			observed();
			return store.getState();
		},
		subscribe: (listener) => {
			observed();
			return store.subscribe((state, previous) => {
				if (state.revision !== previous.revision) listener();
			});
		},
	};
}

/** A read-only state source that also counts active view subscriptions so the Rust projection knows views follow it. */
export function countedApplicationState(
	store: ApplicationStateStore,
	observed: () => void,
): { source: ApplicationStateSource; hasViews: () => boolean } {
	const inner = readOnlyApplicationState(store, observed);
	let views = 0;
	return {
		hasViews: () => views > 0,
		source: {
			getState: inner.getState,
			subscribe: (listener) => {
				views++;
				const stop = inner.subscribe(listener);
				let open = true;
				return () => {
					if (!open) return;
					open = false;
					views--;
					stop();
				};
			},
		},
	};
}
