/**
 * A shell command in plan mode, decided by Rust through the product path: the plan step asks the Rust addon whether a
 * native `bash` call, or a `notify` that waits on a command, is a foreground read-only command, and renders the sentence
 * for a refusal. The golden file holds what the TypeScript rule decided and said before Rust took it over, through the
 * whole pipeline: a credential store still refuses at the permission step, which is not this family's
 * (`permission-corpus/golden.ts`).
 */
import { goldenSuite } from "./permission-corpus/golden.ts";

goldenSuite({
	title: "a shell command in plan mode",
	file: "plan-shell.ndjson",
	chosen: (one) => one.step === "plan-mode" && one.area === "plan-reader" && one.tool === "bash",
	minimum: 2000,
});
