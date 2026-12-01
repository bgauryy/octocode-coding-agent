import { describe, expect, it } from "vitest";
import { fuzzyFilter, hasTmuxSession } from "../src/terminal-text.ts";

describe("terminal-text", () => {
	it("detects tmux session from env", () => {
		expect(hasTmuxSession({ TMUX: "/tmp/tmux-1000/default,123,0" })).toBe(true);
		expect(hasTmuxSession({})).toBe(false);
	});

	it("filters and ranks items with fuzzyFilter", () => {
		const items = ["claude-sonnet-4", "gemini-2.5-pro", "gpt-5-codex"];
		expect(fuzzyFilter(items, "sonnet", (x) => x)).toEqual(["claude-sonnet-4"]);
		expect(fuzzyFilter(items, "g 2.5", (x) => x)).toEqual(["gemini-2.5-pro"]);
	});
});
