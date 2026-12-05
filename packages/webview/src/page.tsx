/// <reference lib="dom" />
import type { Snapshot } from "@octocodeai/octocode-contracts/snapshot";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app/App.tsx";
import { createBacklogStore } from "./app/extension.ts";
import { live } from "./app/live/index.ts";
import { DaemonShell } from "./app/daemon/DaemonShell.tsx";
import { DaemonPage } from "./app/daemon/ScopedApp.tsx";
import { legacyScopeUrl } from "./scope.ts";

/** Browser entry: read the embedded snapshot, take the launch token (live only), then render. */
export function mountPage(): void {
	const access = live?.takeAccess() ?? "";
	const snapshot: Snapshot = JSON.parse(document.getElementById("data")?.textContent || "{}");
	const container = document.getElementById("app");
	if (!container) throw new Error("Missing element: app");
	const root = createRoot(container);
	// The user-level daemon serves this page too: with no scope it is the session list, otherwise the live app on the
	// scope in the address, which follows switches and back/forward without a reload.
	const daemon = live !== null && document.body.dataset.daemon === "true";
	if (daemon) {
		// An old `/?r=<id>#x` link or bookmark: the workspace now lives in the path.
		const moved = legacyScopeUrl(location.pathname, location.search, location.hash);
		if (moved) history.replaceState(null, "", moved);
	}
	root.render(
		<StrictMode>
			{daemon && live ? (
				<DaemonPage live={live} access={access} snapshot={snapshot} home={<DaemonShell access={access} />} />
			) : (
				<App backlog={createBacklogStore(snapshot, live === null)} live={live} access={access} />
			)}
		</StrictMode>,
	);
	const onPageHide = (event: PageTransitionEvent) => {
		// A cached document resumes on Back or Forward without running mountPage again.
		if (event.persisted) return;
		window.removeEventListener("pagehide", onPageHide);
		root.unmount();
	};
	window.addEventListener("pagehide", onPageHide);
}
