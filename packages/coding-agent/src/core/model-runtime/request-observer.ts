import type { LazyStreamObserver } from "@octocodeai/octocode-ai";

/** One observer that hands each stream event and result to every step's observer, in order. */
export function requestObserver(...observers: LazyStreamObserver[]): LazyStreamObserver {
	return {
		onEvent: (event) => {
			for (const observer of observers) observer.onEvent?.(event);
		},
		onResult: (result) => {
			for (const observer of observers) observer.onResult?.(result);
		},
	};
}
