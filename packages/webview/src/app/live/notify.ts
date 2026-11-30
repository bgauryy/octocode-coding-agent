import { NOTICE_PATH, NOTIFICATION_OPEN_MESSAGE, SERVICE_WORKER_ROUTE } from "../../service-worker.ts";
import type { Notice } from "../model/notifications.ts";

export type PermissionState = "unsupported" | "default" | "granted" | "denied";

/** Notifications need the Notification API and a service worker; both exist only in a secure context. */
export function permissionState(): PermissionState {
	if (typeof Notification === "undefined" || typeof navigator === "undefined" || !("serviceWorker" in navigator))
		return "unsupported";
	return Notification.permission;
}

/** Browsers allow the prompt only from a user gesture: call this from a click handler, never on load. */
export async function requestPermission(): Promise<PermissionState> {
	if (permissionState() === "unsupported") return "unsupported";
	await Notification.requestPermission();
	return permissionState();
}

export function registerWorker(): Promise<ServiceWorkerRegistration> {
	return navigator.serviceWorker.register(SERVICE_WORKER_ROUTE, { scope: "/" });
}

/** Shows one OS notification; its `tag` is the event key, so the OS replaces rather than repeats it. */
export function showNotice(registration: ServiceWorkerRegistration, notice: Notice): Promise<void> {
	return registration.showNotification(notice.title, {
		body: notice.body,
		tag: notice.key,
		data: { path: location.pathname, search: location.search, hash: notice.hash },
	});
}

const NOTICE_SEARCH = /^(?:\?[\w=&.-]*)?$/;
const NOTICE_HASH = /^#[\w=&?./-]*$/;

/**
 * Where a clicked notice sends this window: only the hash when it names this page's scope, else its page. An
 * unrecognized path or query keeps this page; an unrecognized hash opens no view.
 */
export function notificationTarget(
	data: { path?: unknown; search?: unknown; hash?: unknown },
	here: { pathname: string; search: string },
): { hash: string } | { url: string } {
	const path = typeof data.path === "string" && NOTICE_PATH.test(data.path) ? data.path : here.pathname;
	const search = typeof data.search === "string" && NOTICE_SEARCH.test(data.search) ? data.search : here.search;
	const hash = typeof data.hash === "string" && NOTICE_HASH.test(data.hash) ? data.hash : "";
	return path === here.pathname && search === here.search ? { hash } : { url: `${path}${search}${hash}` };
}

/** A click on a notification: the worker focused this window; open the session view it named. */
export function onNotificationOpen(): () => void {
	const listener = (event: MessageEvent) => {
		const data: unknown = event.data;
		if (typeof data !== "object" || data === null || (data as { type?: unknown }).type !== NOTIFICATION_OPEN_MESSAGE)
			return;
		const target = notificationTarget(data, location);
		if ("url" in target) location.assign(target.url);
		else location.hash = target.hash;
	};
	const container = navigator.serviceWorker;
	container.addEventListener("message", listener);
	return () => container.removeEventListener("message", listener);
}
