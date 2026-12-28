import {
	type RefObject,
	useCallback,
	useEffect,
	useEffectEvent,
	useLayoutEffect,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { useNow } from "./live/profiler/use-now.ts";
import { hashFor, type Params, parseHash, type Route } from "./model/route.ts";

function subscribeHash(onChange: () => void): () => void {
	window.addEventListener("hashchange", onChange);
	return () => window.removeEventListener("hashchange", onChange);
}
const readHash = () => location.hash;

/** The current hash route. Filter edits use `replaceHash`, which deliberately does not notify subscribers. */
export function useHashRoute(): Route {
	const hash = useSyncExternalStore(subscribeHash, readHash, () => "");
	return parseHash(hash);
}

export function navigate(hash: string): void {
	if (location.hash !== hash) location.hash = hash;
}

function subscribePath(onChange: () => void): () => void {
	window.addEventListener("popstate", onChange);
	return () => window.removeEventListener("popstate", onChange);
}
const readPath = () => `${location.pathname}${location.search}`;

/** The page's path and query (`/w/abc/`), following back, forward and `pushPath`. The hash is `useHashRoute`'s. */
export function usePagePath(): string {
	return useSyncExternalStore(subscribePath, readPath, () => "/");
}

/** Moves to another page path in place (a workspace switch): one history entry, and `usePagePath` readers re-render. */
export function pushPath(url: string): void {
	history.pushState(null, "", url);
	window.dispatchEvent(new PopStateEvent("popstate"));
}

/** Keep the hash in step with in-view filters without adding history entries or remounting the view. */
export function replaceHash(name: string, params: Params): void {
	try {
		history.replaceState(null, "", hashFor(name, params));
	} catch {
		// A browser that refuses: the page still works, the hash just does not follow.
	}
}

function isTypingTarget(target: EventTarget | null): boolean {
	return (
		target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))
	);
}

interface Hotkey {
	key: string;
	/** ⌘ on macOS, Ctrl elsewhere. */
	mod?: boolean;
	/** Also fire while focus is in a text field. */
	allowInInput?: boolean;
	run: (event: KeyboardEvent) => void;
}
export function useHotkeys(hotkeys: readonly Hotkey[], enabled = true): void {
	const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
		if (event.defaultPrevented || event.isComposing) return;
		for (const hotkey of hotkeys) {
			const mod = event.metaKey || event.ctrlKey;
			if (event.key.toLowerCase() !== hotkey.key.toLowerCase() || Boolean(hotkey.mod) !== mod || event.altKey) continue;
			if (!hotkey.allowInInput && isTypingTarget(event.target)) continue;
			event.preventDefault();
			hotkey.run(event);
			return;
		}
	});
	useEffect(() => {
		if (!enabled) return;
		const listener = (event: KeyboardEvent) => onKeyDown(event);
		document.addEventListener("keydown", listener);
		return () => document.removeEventListener("keydown", listener);
	}, [enabled]);
}

type CopyState = "idle" | "copied" | "failed";
export function useCopy(text: string | (() => string)): [CopyState, () => Promise<void>] {
	const [state, setState] = useState<CopyState>("idle");
	const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
	useEffect(() => () => clearTimeout(timer.current), []);
	const copy = useCallback(async () => {
		clearTimeout(timer.current);
		try {
			await navigator.clipboard.writeText(typeof text === "string" ? text : text());
			setState("copied");
			timer.current = setTimeout(() => setState("idle"), 2000);
		} catch {
			setState("failed");
		}
	}, [text]);
	return [state, copy];
}

const FOCUSABLE = "a[href], button, summary, input, select, textarea, [tabindex]";
function focusable(container: HTMLElement): HTMLElement[] {
	return [...container.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
		(element) =>
			!(element as HTMLButtonElement).disabled &&
			element.tabIndex >= 0 &&
			!element.closest("[inert]") &&
			element.getClientRects().length > 0,
	);
}

/** Open modals, innermost last: only the innermost one handles Escape and Tab. */
interface ModalEntry {
	openers: HTMLElement[];
	container: RefObject<HTMLElement | null>;
	wasInert: boolean;
}
const modals: ModalEntry[] = [];
// A replacement dialog may mount in the same commit that removed its predecessor.
let closing: ModalEntry | undefined;
function updateModalLayers(): void {
	for (const [index, modal] of modals.entries()) {
		modal.container.current?.toggleAttribute("inert", modal.wasInert || index !== modals.length - 1);
	}
}
let originalOverflow: string | undefined;
export function hasOpenModal(): boolean {
	return modals.length > 0;
}

/** Return focus from a closed modal to its opener, else to the next modal down; read once that modal is interactive. */
function restoreFocus(removed: ModalEntry): void {
	const activeDialog = modals.at(-1)?.container.current;
	const active = document.activeElement;
	if (active && active !== document.body && (!activeDialog || activeDialog.contains(active))) return;
	for (const opener of removed.openers) {
		if (!opener.isConnected || opener.closest("[inert], [hidden]")) continue;
		if (activeDialog && !activeDialog.contains(opener)) continue;
		// Opening a dialog from a disclosure moves focus out of the disclosure and may collapse it.
		const target = opener.closest("details:not([open])")?.querySelector("summary") ?? opener;
		target.focus({ preventScroll: true });
		if (document.activeElement === target) return;
	}
	activeDialog?.focus({ preventScroll: true });
}

/**
 * Modal behavior for a `<dialog open>` not opened with `showModal` (jsdom and older engines lack it): Tab and Shift+Tab wrap inside it, Escape closes it,
 * the page behind stops scrolling, and focus returns to the opener when it closes.
 */
export function useModal(
	container: RefObject<HTMLElement | null>,
	onClose: () => void,
	initialFocus?: () => HTMLElement | null,
	focusKey?: string,
) {
	const close = useEffectEvent(onClose);
	const focusInitial = useEffectEvent(() => (initialFocus?.() ?? container.current)?.focus({ preventScroll: true }));
	useLayoutEffect(() => {
		const element = container.current;
		const opener = document.activeElement;
		const inherited = (closing ?? modals.at(-1))?.openers ?? [];
		const openers = inherited.filter((target) => target.isConnected && target !== opener);
		if (opener instanceof HTMLElement && opener !== document.body) openers.unshift(opener);
		if (!modals.length) originalOverflow = document.body.style.overflow;
		const entry: ModalEntry = {
			openers,
			container,
			wasInert: element?.hasAttribute("inert") ?? false,
		};
		closing = undefined;
		modals.push(entry);
		updateModalLayers();
		document.body.style.overflow = "hidden";
		function onKeyDown(event: KeyboardEvent) {
			const root = container.current;
			if (!root || modals.at(-1) !== entry || event.defaultPrevented || event.isComposing) return;
			if (event.key === "Escape") {
				event.preventDefault();
				close();
				return;
			}
			if (event.key !== "Tab") return;
			const controls = focusable(root);
			if (!controls.length) {
				event.preventDefault();
				return;
			}
			const first = controls[0];
			const last = controls[controls.length - 1];
			const active = document.activeElement;
			const outside = !(active instanceof Node) || !root.contains(active) || !controls.includes(active as HTMLElement);
			if (event.shiftKey && (active === first || outside)) {
				event.preventDefault();
				last.focus();
			} else if (!event.shiftKey && (active === last || outside)) {
				event.preventDefault();
				first.focus();
			}
		}
		document.addEventListener("keydown", onKeyDown);
		return () => {
			document.removeEventListener("keydown", onKeyDown);
			const index = modals.indexOf(entry);
			if (index < 0) return;
			const top = index === modals.length - 1;
			const [removed] = modals.splice(index, 1);
			element?.toggleAttribute("inert", removed.wasInert);
			updateModalLayers();
			if (!modals.length) {
				document.body.style.overflow = originalOverflow ?? "";
				originalOverflow = undefined;
			}
			if (!top) return;
			// React removes the background's inert attribute later in the same commit; restore focus afterward.
			closing = removed;
			queueMicrotask(() => {
				if (closing !== removed) return;
				closing = undefined;
				restoreFocus(removed);
			});
		};
	}, [container]);
	useLayoutEffect(() => {
		if (modals.at(-1)?.container === container) focusInitial();
	}, [container, focusKey]);
}

/**
 * Milliseconds since `since` (a host timestamp), ticking once a second while `active` on the shared host-skewed clock,
 * and frozen at the last tick once it is not.
 */
export function useElapsed(since: number, active: boolean): number {
	const now = useNow();
	const [last, setLast] = useState(now);
	if (active && last !== now) setLast(now);
	return Math.max(0, (active ? now : last) - since);
}

const BOTTOM_SLACK = 32;
const jumpBehavior = (): ScrollBehavior =>
	window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
/**
 * Keep a scrolling log pinned to its newest line while the reader is at the bottom; scrolling up releases it, and
 * `jump` returns to the end. `content` is whatever changes when new lines arrive.
 */
export function useStickToBottom<T extends HTMLElement>(content: unknown) {
	// The element, not a ref object: the log may mount after the first render (an empty transcript shows a placeholder),
	// and the scroll listener must attach whenever it does.
	const [element, setElement] = useState<T | null>(null);
	// The same node for writes: React state is read-only, a ref may be mutated in effects.
	const node = useRef<T | null>(null);
	const ref = useCallback((current: T | null) => {
		node.current = current;
		setElement(current);
	}, []);
	const [atBottom, setAtBottom] = useState(true);
	const pinned = useRef(true);
	useEffect(() => {
		if (!element) return;
		const onScroll = () => {
			pinned.current = element.scrollHeight - element.scrollTop - element.clientHeight <= BOTTOM_SLACK;
			setAtBottom(pinned.current);
		};
		element.addEventListener("scroll", onScroll, { passive: true });
		return () => element.removeEventListener("scroll", onScroll);
	}, [element]);
	// Re-pin when the log mounts and whenever new content arrives.
	useLayoutEffect(() => {
		const log = node.current;
		if (log && pinned.current) log.scrollTop = log.scrollHeight;
	}, [element, content]);
	const jump = useCallback(() => {
		if (!element) return;
		pinned.current = true;
		setAtBottom(true);
		element.scrollTo({ top: element.scrollHeight, behavior: jumpBehavior() });
	}, [element]);
	return { ref, atBottom, jump };
}

const pageGap = () => document.documentElement.scrollHeight - window.scrollY - window.innerHeight;
const toPageEnd = (behavior: ScrollBehavior) =>
	window.scrollTo({ top: document.documentElement.scrollHeight, behavior });

/**
 * Follow the newest entry of a feed that grows at the end of the page: while the reader is at the page bottom, new
 * content keeps the end in view; scrolled up, the count of entries that arrived since is reported for a jump chip.
 * `content` changes whenever the feed does, `latest` names its newest entry (it changes only for a new entry) and
 * `count` is the number of entries, so a batch counts as several.
 */
export function useFollowLatest(content: unknown, latest: string | undefined, count: number, enabled = true) {
	const pinned = useRef(true);
	// Zero means the current entry grew. Only new entries increase the count.
	const [pending, setPending] = useState<number | null>(null);
	const last = useRef({ latest, count });
	useEffect(() => {
		if (!enabled) return;
		const onScroll = () => {
			pinned.current = pageGap() <= BOTTOM_SLACK;
			if (pinned.current) setPending(null);
		};
		onScroll();
		window.addEventListener("scroll", onScroll, { passive: true });
		return () => window.removeEventListener("scroll", onScroll);
	}, [enabled]);
	useLayoutEffect(() => {
		const before = last.current;
		last.current = { latest, count };
		if (!enabled) return;
		if (pinned.current) {
			toPageEnd("auto");
			return;
		}
		setPending((current) => {
			if (latest === undefined) return null;
			if (latest === before.latest) return current ?? 0;
			return (current ?? 0) + Math.max(1, count - before.count);
		});
	}, [enabled, content, latest, count]);
	const jump = useCallback(() => {
		pinned.current = true;
		setPending(null);
		toPageEnd(jumpBehavior());
	}, []);
	return { unseen: pending ?? 0, updated: pending === 0, jump };
}
