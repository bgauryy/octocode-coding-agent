import { describe, expect, it } from "vitest";
import { askTitle } from "../src/ask-title.ts";

describe("askTitle", () => {
	it("is the question for one and counts a batch", () => {
		expect(askTitle([{ question: "Q1?" }])).toBe("Q1?");
		const batch = askTitle([{ question: "Q1?" }, { question: "Q2?" }, { question: "Q3?" }]);
		expect(batch).toContain("3");
		expect(batch).toContain("Q1?");
		expect(askTitle([])).toBe("");
	});
});
