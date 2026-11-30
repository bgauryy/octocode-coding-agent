import vm from "node:vm";
import { LAUNCH_ACCESS_KEY } from "@octocodeai/octocode-contracts";

export interface DoorLanding {
	/** Where the door page sent the tab. */
	to: URL;
	/** The token the door page left in session storage for the page ("" when it stored none). */
	access: string;
	/** Session storage as the door page left it. */
	storage: Map<string, string>;
	/** The door page's one inline script, as served. */
	script: string;
}

/**
 * Follows a page server's one-time door (`GET /open/<code>`) as a browser tab does: runs the door page's inline script
 * against a stub `document`, `sessionStorage` and `location`, and returns where it sent the tab and what it stored.
 * `blockedStorage` plays a browser whose session storage throws. Relative targets resolve against `base`.
 */
export async function followDoor(
	door: Response,
	options: { base?: string; blockedStorage?: boolean } = {},
): Promise<DoorLanding> {
	const html = await door.text();
	const data = /<script type="application\/json" id="launch">([\s\S]*?)<\/script>/.exec(html)?.[1];
	const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1];
	if (data === undefined || script === undefined)
		throw new Error(`The door answered ${door.status} without a launch page: ${html.slice(0, 200)}`);
	const storage = new Map<string, string>();
	const replaced: string[] = [];
	const sandbox = {
		document: { getElementById: (id: string) => (id === "launch" ? { textContent: data } : null) },
		location: { replace: (url: string) => void replaced.push(url) },
	};
	Object.defineProperty(sandbox, "sessionStorage", {
		get() {
			if (options.blockedStorage) throw new Error("SecurityError: storage is blocked");
			return { setItem: (key: string, value: string) => void storage.set(key, value) };
		},
	});
	vm.runInNewContext(script, sandbox);
	if (replaced.length !== 1) throw new Error(`The door page navigated ${replaced.length} times.`);
	return {
		to: new URL(replaced[0], options.base ?? door.url),
		access: storage.get(LAUNCH_ACCESS_KEY) ?? "",
		storage,
		script,
	};
}
