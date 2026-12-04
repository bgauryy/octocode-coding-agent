/**
 * The decision files of a read-only role (`crates/octocode-core-policy/fixtures/decisions/`), checked or written like the rest of
 * the corpus (`permission-decision-corpus.test.ts`); they have a test file of their own so that vitest runs them in parallel.
 */
import { describe } from "vitest";
import { decisionFileTests, SPLIT_FAMILIES } from "./permission-corpus/decision-files.ts";

describe("the permission decision corpus: a read-only role", () => {
	decisionFileTests(SPLIT_FAMILIES["read-only-role"]);
});
