import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { redactSecrets } from "../src/sanitize.ts";

/** The table `crates/octocode-core-session/src/redact.rs` reads too: both redactions must agree on every row. */
it("redacts every row of the shared credential table as recorded", () => {
	const rows: { input: string; expected: string }[] = JSON.parse(
		readFileSync(join(import.meta.dirname, "fixtures", "secret-redaction.json"), "utf8"),
	);
	expect(rows.length).toBeGreaterThan(10);
	for (const { input, expected } of rows) expect(redactSecrets(input), input).toBe(expected);
});
