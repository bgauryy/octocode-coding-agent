import { registerNativeFileLister } from "@octocodeai/octocode-common/native-file-lister";
import { requireRustCoreNapi } from "../../../core/rust-core/napi-bridge.ts";
import { registerNativeDescendantsProvider } from "../../shared/process-descendants.ts";

// Use the Rust process-table lister for descendant lookups.
registerNativeDescendantsProvider(async (pid) => {
	const rows = await requireRustCoreNapi().listProcessDescendants(pid);
	return rows.map(({ started, ...rest }) => ({
		...rest,
		started: typeof started === "number" ? String(Math.trunc(started)) : undefined,
	}));
});
// Use the Rust parallel walker for TUI @ file-index lookups.
registerNativeFileLister(async (root, maxEntries) => requireRustCoreNapi().listWorkspaceFiles(root, maxEntries));
