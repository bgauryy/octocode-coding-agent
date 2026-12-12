import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";

/**
 * Configuration routes return the complete list on both reads and writes. Keep the current rows during a refresh,
 * but never apply a previous workspace's reply or let a slow refresh undo a successful edit.
 */
export function useConfigList<T>(load: (() => Promise<T>) | undefined, reloadKey: string, repoId?: string) {
	const enabled = load !== undefined;
	// A fresh identity prevents an A → B → A switch from briefly showing an obsolete snapshot.
	const scope = useMemo(() => ({ enabled, repoId }), [enabled, repoId]);
	const [result, setResult] = useState<{ scope: typeof scope; list?: T; error?: string }>();
	const writes = useRef({ next: 0, applied: 0 });

	useEffect(() => {
		const revisions = writes.current;
		return () => {
			revisions.applied = ++revisions.next;
		};
	}, [scope]);

	// The page may recreate its route callbacks on any render. Only an explicit reload or scope change reads again.
	const read = useEffectEvent(async () => load?.());
	useEffect(() => {
		if (!enabled) return;
		let active = true;
		const revision = writes.current.applied;
		read().then(
			(list) => {
				if (active && writes.current.applied === revision && list !== undefined) setResult({ scope, list });
			},
			(caught: unknown) => {
				if (active && writes.current.applied === revision) setResult({ scope, error: errorMessage(caught) });
			},
		);
		return () => {
			active = false;
		};
	}, [enabled, scope, reloadKey]);

	async function update(request: Promise<T>) {
		const id = ++writes.current.next;
		const list = await request;
		// Different rows can save concurrently. A later refusal must not hide an earlier successful edit.
		if (id <= writes.current.applied) return;
		writes.current.applied = id;
		setResult({ scope, list });
	}

	const current = enabled && result?.scope === scope ? result : undefined;
	return { list: current?.list, error: current?.error, update };
}
