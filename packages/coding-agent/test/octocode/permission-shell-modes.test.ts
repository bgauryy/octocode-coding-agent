/**
 * Shell commands under the permission modes, decided by Rust through the product path: the permission check asks the Rust
 * addon what the command is (its action class, whether it is destructive), where it writes (outside the workspace, through
 * a hard link, into a file a later session loads, a place no check can name) and whether the write is refused in every mode
 * (Octocode's state, a curated memory file). The golden file holds what the TypeScript check decided and said before Rust
 * took these over, on real folders (`permission-corpus/golden.ts`).
 */
import { goldenSuite } from "./permission-corpus/golden.ts";

goldenSuite({
	title: "shell commands under the permission modes",
	file: "shell-modes.ndjson",
	// Every write-target case, and every shell command the mode table decides.
	chosen: (one) =>
		one.step === "permission" && ((one.area === "mode" && one.tool === "bash") || one.area === "shell-targets"),
	minimum: 350,
});
