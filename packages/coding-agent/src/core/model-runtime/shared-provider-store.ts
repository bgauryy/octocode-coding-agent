/** Provider state remains usable in memory when its shared database is unavailable.
 * Retry access on later calls, but report only the first failure per store.
 */
export function sharedProviderStore<S>(open: () => S, onError: (error: unknown) => void) {
	let store: S | undefined;
	let reported = false;
	function report(error: unknown) {
		if (reported) return;
		reported = true;
		onError(error);
	}
	function read<T>(use: (store: S) => T): T | undefined {
		try {
			store ??= open();
			return use(store);
		} catch (error) {
			report(error);
			return undefined;
		}
	}
	function write(save: (store: S) => Promise<void>) {
		void read(save)?.catch(report);
	}
	return { read, write };
}
