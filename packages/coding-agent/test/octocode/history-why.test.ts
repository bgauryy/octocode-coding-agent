import { describe, expect, it } from "vitest";
import { whyMatched } from "../../src/octocode/history/why.ts";

describe("why a hit matched", () => {
	const repair = { why: "corrected", to: ["compact"], words: ["compactoin"] } as const;

	it("an unrepaired query: all words or some words", () => {
		expect(whyMatched("The queue worker retries", ["queue", "worker"])).toBe("all words");
		expect(whyMatched("The queue is empty", ["queue", "worker"])).toBe("some words");
	});

	it("in a repair pass a hit holding the user's own words keeps all words or some words", () => {
		expect(whyMatched("lock handling during compactoin recovery", ["lock", "compactoin"], repair)).toBe("all words");
		expect(whyMatched("lock handling in the store", ["lock", "compactoin"], repair)).toBe("some words");
	});

	it("only a hit found through the repaired term is corrected or prefix", () => {
		expect(whyMatched("compaction summary of the store", ["lock", "compactoin"], repair)).toBe("corrected");
		expect(whyMatched("lock and compaction together", ["lock", "compactoin"], repair)).toBe("corrected");
		expect(whyMatched("harness startup", ["harn"], { why: "prefix", to: ["harness"], words: ["harn"] })).toBe("prefix");
	});
});
