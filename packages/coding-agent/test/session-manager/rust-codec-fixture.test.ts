import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { clearSecretValues, registerSecretValue } from "@octocodeai/octocode-common/sanitize";
import { SessionCodec } from "../../src/core/session-manager/codec.ts";

/**
 * The lines the TypeScript codec wrote for every entry type before the writer moved to Rust (`fixtures/session-lines.json`
 * of the session crate, which its own tests also reproduce). Both owners must write them byte for byte.
 */
const FIXTURE = join(import.meta.dirname, "../../../../crates/octocode-core-session/fixtures/session-lines.json");

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "rust-codec-fixture-"));
});
afterEach(() => {
	clearSecretValues();
	rmSync(dir, { recursive: true, force: true });
});

it("encodes every entry type as the stored fixture lines", () => {
	const fixture = JSON.parse(readFileSync(FIXTURE, "utf8")) as {
		registeredSecrets: string[];
		savedOutput: { text: string; placeholder: string };
		entries: string[];
		lines: string[];
	};
	for (const secret of fixture.registeredSecrets) registerSecretValue(secret);
	const saved = join(dir, "full.txt");
	writeFileSync(saved, fixture.savedOutput.text);
	const here = (text: string) =>
		text.replaceAll(JSON.stringify(fixture.savedOutput.placeholder).slice(1, -1), JSON.stringify(saved).slice(1, -1));
	const codec = new SessionCodec();
	fixture.entries.forEach((entry, index) => {
		const record = JSON.parse(here(entry)) as object;
		const line = codec.line(record);
		codec.observe(record);
		expect(line, `entry ${index}`).toBe(here(fixture.lines[index]));
	});
});
