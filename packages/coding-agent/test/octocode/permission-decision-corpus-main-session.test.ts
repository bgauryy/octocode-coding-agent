/**
 * The decision files of the main session (`crates/octocode-core-policy/fixtures/decisions/`), checked or written like the rest of
 * the corpus (`permission-decision-corpus.test.ts`); they have a test file of their own so that vitest runs them in parallel.
 */
import { describe } from "vitest";
import { decisionFileTests, SPLIT_FAMILIES } from "./permission-corpus/decision-files.ts";

describe("the permission decision corpus: the main session", () => {
	decisionFileTests(SPLIT_FAMILIES["main-session"]);
});
