import type * as WebviewModule from "@octocodeai/octocode-webview";

let loaded: Promise<typeof WebviewModule> | undefined;

/**
 * Loads `@octocodeai/octocode-webview` on demand so terminal sessions never compile or parse the web UI bundle
 * (React app, markdown worker, Mermaid script). In the Node bundle (`scripts/build/build-coding-agent.mjs`), this
 * dynamic import resolves to the sidecar `webview.js` file beside `octocode.js`.
 */
export function loadWebview(): Promise<typeof WebviewModule> {
	return (loaded ??= import("@octocodeai/octocode-webview"));
}
