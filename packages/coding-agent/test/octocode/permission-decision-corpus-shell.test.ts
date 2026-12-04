/**
 * The decision files of shell commands and their targets (`crates/octocode-core-policy/fixtures/decisions/`), checked or written like the rest of
 * the corpus (`permission-decision-corpus.test.ts`); they have a test file of their own so that vitest runs them in parallel.
 */
import { describe } from "vitest";
import { decisionFileTests, SPLIT_FAMILIES } from "./permission-corpus/decision-files.ts";

describe("the permission decision corpus: shell commands and their targets", () => {
	decisionFileTests(SPLIT_FAMILIES["shell"]);
});
