import { describe, expect, it } from "vitest";
import { sayIfLive } from "../../src/octocode/shared/util.ts";

/** A context like the one a feature captured: `ui` throws once a reload or session switch has replaced the session. */
function capturedContext(stale: false | "stale" | "broken") {
	const shown: string[] = [];
	const ctx = {
		hasUI: true,
		get ui() {
			if (stale === "stale") throw new Error("This feature ctx is stale after session replacement or reload.");
			if (stale === "broken") throw new Error("disk full");
			return { notify: (text: string) => shown.push(text) } as never;
		},
	};
	return { ctx, shown };
}

describe("a late notice from a captured context", () => {
	it("shows in the live session", () => {
		const { ctx, shown } = capturedContext(false);
		sayIfLive(ctx, "job 3 failed", "warning");
		expect(shown).toEqual(["job 3 failed"]);
	});

	it("is dropped once the session it captured was replaced", () => {
		const { ctx } = capturedContext("stale");
		expect(() => sayIfLive(ctx, "job 3 failed", "warning")).not.toThrow();
	});

	it("is dropped when there is no session yet", () => {
		expect(() => sayIfLive(undefined, "job 3 failed", "warning")).not.toThrow();
	});

	it("still fails loudly for any other error", () => {
		const { ctx } = capturedContext("broken");
		expect(() => sayIfLive(ctx, "job 3 failed", "warning")).toThrow("disk full");
	});
});
