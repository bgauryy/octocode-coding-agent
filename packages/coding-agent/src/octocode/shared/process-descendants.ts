import { validPid } from "../../utils/process-id.ts";
import { type ProcessRow, readProcessTable } from "./process-table.ts";

type NativeDescendantsProvider = (pid: number) => Promise<ProcessRow[] | undefined>;
let nativeDescendantsProvider: NativeDescendantsProvider | undefined;

/** Register an optional native (Rust napi-rs) descendant lister without coupling `shared/` to `core/`. */
export function registerNativeDescendantsProvider(provider: NativeDescendantsProvider | undefined): void {
	nativeDescendantsProvider = provider;
}

async function nativeRows(pid: number): Promise<ProcessRow[] | undefined> {
	if (!nativeDescendantsProvider) return undefined;
	try {
		return await nativeDescendantsProvider(pid);
	} catch {
		return undefined;
	}
}

/**
 * An ancestry snapshot, before an exit can reparent detached descendants. Fresh by default (a decision to signal);
 * `fresh: false` accepts the shared table of the last second, for a background poll.
 */
export async function descendantRows(
	pid: number | undefined,
	includeRoot = false,
	options: { fresh?: boolean; retryUnavailable?: boolean } = {},
): Promise<ProcessRow[]> {
	if (!validPid(pid) || process.platform === "win32") return [];
	const native = includeRoot ? undefined : await nativeRows(pid);
	if (native) return native;
	let table = await readProcessTable({ fresh: options.fresh ?? true });
	// Before EOF we still own the child. A failed read says nothing about its descendants.
	// Retry once while they are attributable. A successful empty snapshot needs no retry.
	if (!table && options.retryUnavailable) table = await readProcessTable({ fresh: true });
	if (!table) return [];
	const found = new Map<number, ProcessRow>();
	const children = new Map<number, ProcessRow[]>();
	for (const row of table.rows.values()) {
		// An exited group leader can leave running members reparented to init. Capture their
		// identities before TERM so that escalation can still verify the original group.
		if (includeRoot && !table.rows.has(pid) && row.pgid === pid && !row.stat.startsWith("Z")) {
			found.set(row.pid, row);
		}
		if (!row.pid || !row.ppid) continue;
		const siblings = children.get(row.ppid);
		if (siblings) siblings.push(row);
		else children.set(row.ppid, [row]);
	}
	for (let queue = [pid, ...found.keys()]; queue.length > 0;) {
		const next = queue
			.flatMap((each) => children.get(each) ?? [])
			.filter((row) => !found.has(row.pid) && row.pid !== pid);
		for (const row of next) found.set(row.pid, row);
		queue = next.map((row) => row.pid);
	}
	return [...(includeRoot && table.rows.has(pid) ? [table.rows.get(pid)!] : []), ...found.values()];
}
