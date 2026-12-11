import { createSseDecoder } from "@octocodeai/octocode-ai";
import { describe, expect, it } from "vitest";
import { registerRustModelPlanner } from "../src/core/rust-core/model-planner.ts";

describe("registerRustModelPlanner", () => {
	it("registers a working Rust SSE decoder for the app", () => {
		registerRustModelPlanner();
		const decoder = createSseDecoder();
		expect(decoder.push(new TextEncoder().encode("data: a\ndata: b\n\n"))).toEqual([{ data: "a\nb" }]);
		expect(decoder.push(new TextEncoder().encode("data: tail"))).toEqual([]);
		expect(decoder.finish()).toEqual([{ data: "tail" }]);
	});
});
