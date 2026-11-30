/**
 * The launch capability in the browser: keep it in session storage and attach it to requests. The launch door stores it
 * and opens the page on a plain route; only a browser whose storage the door could not use brings it in the fragment.
 * The browser only carries the token it was given; the host decides what it authorizes.
 */
import { LAUNCH_ACCESS_KEY, launchHash } from "@octocodeai/octocode-contracts";

/** A launch with `#access=…&view=…`: the token moves to session storage and the hash becomes the route it names. */
export function readLaunch(hash: string): { access: string; hash: string } | null {
	if (!hash.startsWith("#access=")) return null;
	const launch = new URLSearchParams(hash.slice(1));
	return { access: launch.get("access") ?? "", hash: launchHash(launch.get("view"), launch.get("item")) };
}

/** Moves a launch token from the URL into session storage and returns the current one. */
export function takeAccess(): string {
	const launch = readLaunch(location.hash);
	try {
		if (launch) {
			sessionStorage.setItem(LAUNCH_ACCESS_KEY, launch.access);
			history.replaceState(null, "", launch.hash);
			return launch.access;
		}
		return sessionStorage.getItem(LAUNCH_ACCESS_KEY) ?? "";
	} catch {
		if (launch) location.hash = launch.hash;
		return launch?.access ?? "";
	}
}

/** The only place the token becomes a request header. */
export function bearer(access: string): { Authorization: string } {
	return { Authorization: `Bearer ${access}` };
}
