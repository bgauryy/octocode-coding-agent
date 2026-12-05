import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { clearSecretValues, redactSecrets, registerSecretValue } from "@octocodeai/octocode-common/sanitize";
import { SecretStream } from "../src/core/secret-stream.ts";

interface RecordedStream {
	limit: number;
	pieces: string[];
	released: (string | null)[];
}

/** Every release in order, then the flushed rest. */
function stream(pieces: string[], limit = 4096): (string | null)[] {
	const secrets = new SecretStream(limit);
	return [...pieces.map((piece) => secrets.push(piece) ?? null), secrets.flush()];
}

describe("SecretStream", () => {
	afterEach(clearSecretValues);

	// Recorded from the TypeScript stream the Rust one replaced; the Rust crate checks the same file.
	const recorded = JSON.parse(
		readFileSync(new URL("../../common/test/fixtures/secret-stream.json", import.meta.url), "utf8"),
	) as RecordedStream[];

	it("releases what the recorded streams released, piece by piece", () => {
		expect(recorded.length).toBeGreaterThan(50);
		for (const { limit, pieces, released } of recorded) expect(stream(pieces, limit)).toEqual(released);
	});

	it("releases credential splits only once redacted, matching whole-text redaction", () => {
		const pieces = ["key sk-proj-", "ABCDEFGHIJ", "KLMNOPQRSTUVWX ", "done "];
		const released = stream(pieces);
		expect(released.join("")).toBe(redactSecrets(pieces.join("")));
		expect(released.join("")).toContain("[redacted]");
	});

	it("holds only the unfinished word of plain prose", () => {
		const secrets = new SecretStream();
		expect(secrets.push("Hello wor")).toBe("Hello ");
		expect(secrets.held).toBe(3);
		expect(secrets.push("ld again")).toBe("world ");
		expect(secrets.flush()).toBe("again");
	});

	it("reports when the held text passes its bound", () => {
		const secrets = new SecretStream(16);
		expect(secrets.push("a".repeat(10))).toBe("");
		expect(secrets.push("a".repeat(10))).toBeUndefined();
	});

	it("redacts a registered credential value split across pieces", () => {
		const key = "synthetic0123456789abcdef0123456789";
		registerSecretValue(key);
		const secrets = new SecretStream();
		const released = [
			secrets.push(`bad key ${key.slice(0, 10)}`),
			secrets.push(`${key.slice(10)} done`),
			secrets.flush(),
		];
		expect(released.join("")).toBe("bad key [redacted] done");
	});
});
