import type { Snapshot } from "@octocodeai/octocode-contracts/snapshot";
import { type ComponentProps, type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { useStore } from "zustand";
import { App } from "../App.tsx";
import { type BacklogStore, createBacklogStore, type LiveExtension } from "../extension.ts";
import { useWorkspaceSwitch, WorkspaceSwitchProvider } from "../features/WorkspaceSwitcher.tsx";
import { usePagePath } from "../hooks.ts";
import { pageScope, type PageScope } from "../../scope.ts";
import { createDaemonApi } from "./api.ts";
import { daemonLive } from "./live.ts";

/**
 * The live app on one daemon scope. It asks the daemon whether its token may change the board and draws edit
 * controls only when the answer is yes: read-only until the answer arrives, and for a failed or refused request. The
 * daemon enforces the token on every write; this only decides what the page offers.
 */
export function DaemonScopedApp({
	live,
	scope,
	access,
	backlog,
}: {
	live: LiveExtension;
	scope: NonNullable<PageScope>;
	access: string;
} & Pick<ComponentProps<typeof App>, "backlog">) {
	const [rights, setRights] = useState<{ access: string; writable: boolean; terminalCommands: boolean }>();
	useEffect(() => {
		const controller = new AbortController();
		createDaemonApi(access)
			.access(controller.signal)
			.then(
				(value) =>
					!controller.signal.aborted &&
					setRights({ access, writable: value.writable, terminalCommands: value.terminalCommands === true }),
				() => undefined,
			);
		return () => controller.abort();
	}, [access]);
	const scoped = useMemo(
		() =>
			daemonLive(
				live,
				scope,
				rights?.access === access && rights.writable,
				rights?.access === access && rights.terminalCommands,
			),
		[live, scope, access, rights],
	);
	return <App backlog={backlog} live={scoped} access={access} />;
}

/** A session page tells the switcher which workspace its board belongs to. */
function ObserveWorkspace({ backlog }: { backlog: BacklogStore }) {
	const workspaceId = useStore(backlog, (state) => state.snapshot.workspaceId);
	const observe = useWorkspaceSwitch()?.observe;
	useEffect(() => {
		observe?.(workspaceId);
		return () => observe?.(undefined);
	}, [observe, workspaceId]);
	return null;
}

const scopeKey = (scope: PageScope) => (scope ? `${scope.kind}:${scope.id}` : undefined);

/**
 * The board a scope's store starts from. Only the first mount of the launch scope (the one the page loaded on) may start from the page-load
 * board, and only when the board names that workspace or names none (a session scope cannot check the name); every
 * later mount starts empty and waits for its live board, so a board from page load never paints after a switch.
 */
function seedBoard(snapshot: Snapshot, scope: NonNullable<PageScope>, first: boolean): Snapshot {
	const named = snapshot.workspaceId;
	const own = first && (scope.kind !== "repo" || named === undefined || named === scope.id);
	return own
		? snapshot
		: { repo: snapshot.repo, generatedAt: 0, states: snapshot.states, idleMs: snapshot.idleMs, items: [] };
}

/** One scope's page: its own board store, so nothing of a previous scope survives a switch. */
function ScopedWorkspace({
	live,
	scope,
	access,
	snapshot,
	seed,
	onSeeded,
}: {
	live: LiveExtension;
	scope: NonNullable<PageScope>;
	access: string;
	snapshot: Snapshot;
	/** Whether this is the first mount of the launch scope: only it may start from the page-load board. */
	seed: boolean;
	onSeeded: () => void;
}) {
	const [backlog] = useState(() => createBacklogStore(seedBoard(snapshot, scope, seed), false));
	useEffect(onSeeded, [onSeeded]);
	return (
		<>
			{scope.kind === "session" && <ObserveWorkspace backlog={backlog} />}
			<DaemonScopedApp live={live} scope={scope} access={access} backlog={backlog} />
		</>
	);
}

/**
 * The daemon's page: `home` without a scope, else the live app on the scope in the address (`/w/<id>/`, `?s=<id>`).
 * The scoped app is keyed by its scope, so a switch or back/forward unmounts the old one (its socket, store and
 * drafts) before the new one connects. The switcher sits above both and keeps its lists across switches. The
 * page-load board seeds only the first scoped mount: a later return to the same scope waits for its live board, so
 * a board from page load never paints over newer state.
 */
export function DaemonPage({
	live,
	access,
	snapshot,
	home,
}: {
	live: LiveExtension;
	access: string;
	snapshot: Snapshot;
	home: ReactNode;
}) {
	const path = usePagePath();
	const scope = useMemo(() => pageScope(path), [path]);
	const [launchKey] = useState(() => scopeKey(scope));
	// Set once the first scoped page has mounted; a scope's store reads its seed only when it is created.
	const [seeded, setSeeded] = useState(false);
	const markSeeded = useCallback(() => setSeeded(true), []);
	return (
		<WorkspaceSwitchProvider access={access} current={scope?.kind === "repo" ? scope.id : undefined}>
			{scope ? (
				<ScopedWorkspace
					key={scopeKey(scope)}
					seed={!seeded && scopeKey(scope) === launchKey}
					onSeeded={markSeeded}
					live={live}
					scope={scope}
					access={access}
					snapshot={snapshot}
				/>
			) : (
				home
			)}
		</WorkspaceSwitchProvider>
	);
}
