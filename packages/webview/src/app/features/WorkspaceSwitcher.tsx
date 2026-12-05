import type { DaemonRepo } from "@octocodeai/octocode-contracts/daemon";
import {
	createContext,
	type ReactNode,
	useCallback,
	useContext,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { workspaceUrl } from "../../scope.ts";
import { createDaemonApi } from "../daemon/api.ts";
import { hasOpenModal, pushPath, useHotkeys } from "../hooks.ts";
import { readWebPrefs, togglePinned, withRecent, writeWebPrefs, type WebWorkspacesPrefs } from "../live/web-prefs.ts";
import { SearchIcon } from "../ui/icons.tsx";
import { cx, Kbd } from "../ui/primitives.tsx";
import { type WorkspaceRow, workspaceSections } from "./workspace-list.ts";

/** What the switcher, the header and ⌘K share for one page: the daemon's workspaces and the remembered lists. */
export interface WorkspaceSwitch {
	/** The page's workspace id: its scope's, or for a session page the one its board named. */
	current?: string;
	repos: readonly DaemonRepo[];
	prefs: WebWorkspacesPrefs;
	problem?: string;
	/** Goes to workspace `id` in place (one history entry), or opens it in a new tab; the view stays, filters do not. */
	switchTo(id: string, newTab?: boolean): void;
	togglePin(id: string): void;
	/** Reads the daemon's workspace list again. */
	reload(): void;
	/** A session page reports the workspace its board named. */
	observe(id: string | undefined): void;
}

const WorkspaceSwitchContext = createContext<WorkspaceSwitch | null>(null);

/** The page's switcher, or null where there is none (a session host's own page, a saved board). */
export function useWorkspaceSwitch(): WorkspaceSwitch | null {
	return useContext(WorkspaceSwitchContext);
}

const NO_PREFS: WebWorkspacesPrefs = { recent: [], pinned: [] };
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Loads the workspace list, the remembered lists and whether this token may save them, once per page: it sits above
 * the scoped app, which remounts on every switch. It records the current workspace as most recent when the token may
 * save preferences (only the launch token may; a view link reads them).
 */
export function WorkspaceSwitchProvider({
	access,
	current: scopeCurrent,
	children,
}: {
	access: string;
	current?: string;
	children: ReactNode;
}) {
	const api = useMemo(() => createDaemonApi(access), [access]);
	const [repos, setRepos] = useState<readonly DaemonRepo[]>([]);
	const [prefs, setPrefs] = useState<WebWorkspacesPrefs>(NO_PREFS);
	const [ready, setReady] = useState(false);
	const [writable, setWritable] = useState(false);
	const [problem, setProblem] = useState<string>();
	const [loadProblem, setLoadProblem] = useState<string>();
	const [observed, setObserved] = useState<string>();
	const current = scopeCurrent ?? observed;
	const reloading = useRef<AbortController>(undefined);
	useEffect(() => () => reloading.current?.abort(), []);

	const load = useCallback(
		(initialize: boolean) => {
			reloading.current?.abort();
			const own = new AbortController();
			reloading.current = own;
			Promise.all([
				api.repos(own.signal),
				initialize
					? Promise.all([readWebPrefs(access, own.signal), api.access(own.signal).then((value) => value.writable)])
					: undefined,
			]).then(
				([list, preferences]) => {
					if (own.signal.aborted) return;
					setRepos(list.repos);
					setLoadProblem(undefined);
					if (preferences) {
						setPrefs(preferences[0].workspaces);
						setWritable(preferences[1]);
						setReady(true);
					}
				},
				(error: unknown) => !own.signal.aborted && setLoadProblem(message(error)),
			);
			return () => own.abort();
		},
		[api, access],
	);
	useEffect(() => load(true), [load]);
	const reload = useCallback(() => {
		load(!ready);
	}, [load, ready]);

	const saveQueue = useRef(Promise.resolve());
	const saveRevision = useRef(0);
	const save = useCallback(
		(patch: Partial<WebWorkspacesPrefs>) => {
			const revision = ++saveRevision.current;
			// Preserve the order of pin edits and recent-workspace writes, including the host's final state.
			saveQueue.current = saveQueue.current
				.then(() => writeWebPrefs(access, { workspaces: patch }))
				.then(
					(saved) => {
						if (revision !== saveRevision.current) return;
						setPrefs(saved.workspaces);
						setProblem(undefined);
					},
					(error: unknown) => {
						if (revision === saveRevision.current) setProblem(message(error));
					},
				);
		},
		[access],
	);

	const recorded = useRef<string>(undefined);
	useEffect(() => {
		if (!ready || !writable || !current || recorded.current === current) return;
		recorded.current = current;
		const next = withRecent(prefs, current);
		setPrefs(next);
		save({ recent: next.recent });
	}, [ready, writable, current, prefs, save]);

	const value = useMemo<WorkspaceSwitch>(
		() => ({
			current,
			repos,
			prefs,
			problem: loadProblem ?? problem,
			switchTo: (id, newTab = false) => {
				const url = workspaceUrl(id, location.hash);
				if (newTab) {
					// The new tab copies this tab's session storage (the token), then loses its handle on this one.
					const tab = window.open(url, "_blank");
					if (tab) tab.opener = null;
				} else if (id !== current) pushPath(url);
			},
			togglePin: (id) => {
				const next = togglePinned(prefs, id);
				setPrefs(next);
				if (writable) save({ pinned: next.pinned });
				else setProblem("This link cannot save pins; they last until the page closes.");
			},
			reload,
			observe: setObserved,
		}),
		[current, repos, prefs, problem, loadProblem, writable, save, reload],
	);
	return <WorkspaceSwitchContext.Provider value={value}>{children}</WorkspaceSwitchContext.Provider>;
}

/** The current workspace's label in the list, else `fallback` (the board's repository name). */
function currentLabel(model: WorkspaceSwitch, fallback: string): string {
	const row = workspaceSections(model.repos, NO_PREFS, "")
		.flatMap((section) => section.rows)
		.find((entry) => entry.repo.id === model.current);
	return row?.label ?? fallback;
}

/**
 * The header's workspace name. With a switcher it is a button that opens a search over the workspaces (also with W):
 * arrows move, Enter switches in place, ⌘/Ctrl+Enter opens a new tab, Escape closes; each row has a pin toggle.
 */
export function WorkspaceSwitcher({ name }: { name: string }) {
	const model = useWorkspaceSwitch();
	const [open, setOpen] = useState(false);
	const trigger = useRef<HTMLButtonElement>(null);
	const reload = model?.reload;
	const show = useCallback(() => {
		setOpen(true);
		reload?.();
	}, [reload]);
	useHotkeys([{ key: "w", run: () => hasOpenModal() || show() }], model !== null && !open);
	if (!model) return <h1>{name}</h1>;
	const label = currentLabel(model, name);
	return (
		<div className="ws-switch">
			<h1>
				<button
					ref={trigger}
					type="button"
					className="ws-trigger"
					aria-haspopup="dialog"
					aria-expanded={open}
					aria-keyshortcuts="W"
					aria-label={`Switch workspace, current: ${label}`}
					title="Switch workspace (W)"
					onClick={() => (open ? setOpen(false) : show())}
				>
					<span className="ws-name">{label}</span>
					<span className="ws-caret" aria-hidden="true">
						▾
					</span>
				</button>
			</h1>
			{open && (
				<SwitcherPanel
					model={model}
					onClose={(refocus) => {
						setOpen(false);
						if (refocus) trigger.current?.focus();
					}}
				/>
			)}
		</div>
	);
}

function SwitcherPanel({ model, onClose }: { model: WorkspaceSwitch; onClose: (refocus: boolean) => void }) {
	const panel = useRef<HTMLDialogElement>(null);
	const input = useRef<HTMLInputElement>(null);
	const listId = useId();
	const [query, setQuery] = useState("");
	const [active, setActive] = useState(0);
	const sections = useMemo(() => workspaceSections(model.repos, model.prefs, query), [model.repos, model.prefs, query]);
	const rows = sections.flatMap((section) => section.rows);
	const selected = rows[Math.min(active, rows.length - 1)];
	const optionId = (row: WorkspaceRow) => `${listId}-${row.repo.id}`;
	const selectedId = selected ? optionId(selected) : undefined;

	useEffect(() => input.current?.focus(), []);
	useLayoutEffect(() => {
		if (selectedId) document.getElementById(selectedId)?.scrollIntoView?.({ block: "nearest" });
	}, [selectedId]);
	useEffect(() => {
		const outside = (event: PointerEvent) => {
			const root = panel.current?.parentElement;
			if (event.target instanceof Node && root && !root.contains(event.target)) onClose(false);
		};
		document.addEventListener("pointerdown", outside);
		return () => document.removeEventListener("pointerdown", outside);
	}, [onClose]);

	const choose = (row: WorkspaceRow | undefined, newTab: boolean) => {
		if (!row) return;
		onClose(!newTab && row.repo.id === model.current);
		model.switchTo(row.repo.id, newTab);
	};
	const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
		if (event.nativeEvent.isComposing) return;
		const move = { ArrowDown: 1, ArrowUp: -1 }[event.key];
		if (move && rows.length) {
			event.preventDefault();
			setActive((value) => (Math.min(value, rows.length - 1) + move + rows.length) % rows.length);
		} else if (event.key === "Enter") {
			event.preventDefault();
			choose(selected, event.metaKey || event.ctrlKey);
		} else if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			onClose(true);
		}
	};

	return (
		<dialog open ref={panel} className="ws-panel" aria-label="Workspaces">
			<div className="ws-search">
				<SearchIcon />
				<input
					ref={input}
					role="combobox"
					aria-expanded="true"
					aria-controls={listId}
					aria-autocomplete="list"
					aria-activedescendant={selectedId}
					aria-label="Search workspaces"
					placeholder="Search workspaces…"
					value={query}
					onChange={(event) => {
						setQuery(event.target.value);
						setActive(0);
					}}
					onKeyDown={onKeyDown}
					autoComplete="off"
					spellCheck={false}
				/>
			</div>
			{/* oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a combobox popup of rich rows; a native select cannot hold badges or follow aria-activedescendant. */}
			<div className="ws-list" id={listId} role="listbox" aria-label="Workspaces">
				{sections.map((section) => (
					// oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- an option group of the custom listbox above.
					<div key={section.title} role="group" aria-label={section.title}>
						<div className="palette-group" role="presentation">
							{section.title}
						</div>
						{section.rows.map((row) => {
							const pinned = model.prefs.pinned.includes(row.repo.id);
							const isCurrent = row.repo.id === model.current;
							return (
								<div key={row.repo.id} className={cx("ws-row", row.nested && "is-nested")} role="presentation">
									{/* oxlint-disable-next-line jsx-a11y/click-events-have-key-events -- rows are chosen from the combobox input with arrows and Enter. */}
									<div
										id={optionId(row)}
										// oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- an option of the custom listbox above.
										role="option"
										tabIndex={-1}
										data-label={row.label}
										aria-selected={row === selected}
										aria-current={isCurrent ? "true" : undefined}
										className={cx("palette-option", "ws-option", row === selected && "is-active")}
										onMouseMove={() => setActive(rows.indexOf(row))}
										onClick={(event) => choose(row, event.metaKey || event.ctrlKey)}
									>
										<span className="palette-label">{row.label}</span>
										{isCurrent && <span className="ws-here">current</span>}
										{row.repo.sessions > 0 && (
											<span className="ws-live" title={`${row.repo.sessions} live sessions`}>
												{row.repo.sessions} live
											</span>
										)}
									</div>
									<button
										type="button"
										className={cx("ws-pin", pinned && "is-pinned")}
										aria-pressed={pinned}
										aria-label={`${pinned ? "Unpin" : "Pin"} ${row.label}`}
										title={pinned ? "Unpin" : "Pin"}
										tabIndex={-1}
										onClick={() => model.togglePin(row.repo.id)}
									>
										{pinned ? "★" : "☆"}
									</button>
								</div>
							);
						})}
					</div>
				))}
				{!rows.length && (query || !model.problem) && (
					<p className="palette-empty">{query ? `No workspace matches “${query}”` : "Loading workspaces…"}</p>
				)}
			</div>
			{model.problem && <output className="ws-problem">{model.problem}</output>}
			<div className="palette-footer" aria-hidden="true">
				<span>
					<Kbd>↑</Kbd>
					<Kbd>↓</Kbd> move
				</span>
				<span>
					<Kbd>↵</Kbd> switch
				</span>
				<span>
					<Kbd>⌘↵</Kbd> new tab
				</span>
			</div>
		</dialog>
	);
}

/** ⌘K entries: “Switch to …” for every workspace but the current one, in the switcher's order. */
export function workspaceCommands(model: WorkspaceSwitch | null) {
	if (!model) return [];
	return workspaceSections(model.repos, model.prefs, "")
		.flatMap((section) => section.rows.map((row) => ({ row, section: section.title })))
		.filter(({ row }) => row.repo.id !== model.current)
		.map(({ row, section }) => ({
			id: `workspace:${row.repo.id}`,
			label: `Switch to ${row.label}`,
			group: "Workspaces" as const,
			hint: section === "All workspaces" ? undefined : section,
			keywords: "workspace project repository switch",
			run: () => model.switchTo(row.repo.id),
		}));
}
