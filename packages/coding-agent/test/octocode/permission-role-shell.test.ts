/**
 * A read-only role's shell commands, decided by Rust through the product path: the permission step asks the Rust addon
 * whether the command writes where the role may not, runs code through its options, changes something no path names,
 * runs a git call that is not a listed read or writes a target the guard cannot place, and renders the sentence for the
 * answer. The golden file holds what the TypeScript rule decided and said before Rust took it over (`permission-corpus/golden.ts`).
 */
import { goldenSuite } from "./permission-corpus/golden.ts";

goldenSuite({
	title: "a read-only role's shell commands",
	file: "role-shell.ndjson",
	chosen: (one) => one.step === "permission" && one.area === "read-only-role" && one.tool === "bash",
	minimum: 2000,
});
