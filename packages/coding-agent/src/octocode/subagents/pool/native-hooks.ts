import { registerNativeFileLister } from "@octocodeai/octocode-common/native-file-lister";
import { loadRustCoreNapi } from "../../../core/rust-core/napi-bridge.ts";
import { registerNativeDescendantsProvider } from "../../shared/process-descendants.ts";

// Use the Rust process-table lister for descendant lookups when the addon is loaded.
registerNativeDescendantsProvider(async (pid) => {
	const rows = await loadRustCoreNapi()?.listProcessDescendants(pid);
	return rows?.map(({ started, ...rest }) => ({
		...rest,
		started: typeof started === "number" ? String(Math.trunc(started)) : undefined,
	}));
});
// Use the Rust parallel walker for TUI @ file-index fallback when the addon is loaded.
registerNativeFileLister(async (root, maxEntries) => loadRustCoreNapi()?.listWorkspaceFiles(root, maxEntries));
