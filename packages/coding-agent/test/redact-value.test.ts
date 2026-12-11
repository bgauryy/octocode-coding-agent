import { afterEach, describe, expect, it } from "vitest";
import { clearSecretValues, registerSecretValue } from "@octocodeai/octocode-common/sanitize";
import fixtures from "../../common/test/fixtures/secret-redaction.json" with { type: "json" };
import { redactValue } from "../src/core/session-manager/codec.ts";

const KEY = "synthetic0123456789abcdef0123456789";

/** A value of every shape redaction meets: strings at every depth, numbers, booleans, null, empty containers. */
function shaped(text: string) {
	return {
		type: "event",
		n: [1, 1.5, -0, 1e21, 0.000001],
		flag: true,
		none: null,
		empty: { list: [], map: {} },
		message: {
			role: "assistant",
			content: [
				{ type: "text", text },
				{ type: "image", data: text },
			],
			requestTrace: text,
		},
		deep: { a: { b: { c: [text, { d: text }] } } },
		"unicode ✓": "naïve 日本語 \ud83d\ude00",
	};
}

describe("redactValue (Rust)", () => {
	afterEach(clearSecretValues);

	it("gives the recorded value for every row of the shared credential table, at every depth", () => {
		expect(fixtures.length).toBeGreaterThan(10);
		for (const { input, expected } of fixtures) {
			expect(redactValue(shaped(input)), input).toEqual(JSON.parse(JSON.stringify(shaped(expected))));
		}
	});

	it("redacts registered values in JSON evidence, including the JSON-escaped form", () => {
		const awkward = 'quote"and\\slash-0123456789';
		registerSecretValue(KEY);
		registerSecretValue(awkward);
		const data = redactValue({ message: `bad ${KEY}`, nested: [`x ${awkward}`] });
		expect(JSON.stringify(data)).not.toContain(KEY);
		expect(JSON.stringify(data)).not.toContain("slash-0123456789");
	});

	it("removes registered credential values, as written and JSON-escaped", () => {
		const awkward = 'quote"and\\slash-0123456789';
		registerSecretValue(KEY);
		registerSecretValue(awkward);
		const value = shaped(`bad ${KEY} and ${awkward}`);
		const redacted = redactValue(value);
		expect(JSON.stringify(redacted)).not.toContain(KEY);
		expect(JSON.stringify(redacted)).not.toContain("slash-0123456789");
	});

	it("does not exempt traces or images, unlike a session line", () => {
		const key = `sk-${"q".repeat(24)}`;
		const redacted = redactValue(shaped(`use ${key}`));
		expect(JSON.stringify(redacted)).not.toContain(key);
	});
});

describe("redactValue on a large value", () => {
	it("redacts thousands of messages within a generous bound", () => {
		const prose = "The quick brown fox edits packages/db/src/x.ts and runs `yarn test`. token = getToken() ok. ".repeat(
			8,
		);
		const messages = Array.from({ length: 5000 }, (_, id) => ({
			id,
			content: [{ type: "text", text: id % 50 === 0 ? `${prose} sk-ant-api03-abcdefghijklmnopqrstuvwx` : prose }],
		}));
		redactValue({ warm: 1 });
		const started = performance.now();
		const redacted = redactValue({ messages });
		const elapsed = performance.now() - started;
		expect(JSON.stringify(redacted)).not.toContain("sk-ant-api03");
		expect(redacted.messages).toHaveLength(5000);
		// Measured well under 100 ms; the bound only catches a return to per-string regex scanning in the host.
		expect(elapsed).toBeLessThan(2_000);
	});
});
