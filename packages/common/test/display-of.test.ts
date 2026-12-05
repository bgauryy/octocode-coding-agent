import { describe, expect, it } from "vitest";
import { displayOf, withoutSourceHeader } from "../src/text.ts";

describe("displayOf", () => {
	it("names the origin of the first header and returns the body after every header", () => {
		expect(displayOf("[src system:monitor ✓proven via in-process] t2\nci-watch is ongoing")).toEqual({
			origin: { kind: "system", id: "monitor" },
			body: "ci-watch is ongoing",
		});
		expect(displayOf("[src terminal:terminal ✓proven via terminal] t4 [src child:a] t1 hi")).toEqual({
			origin: { kind: "terminal", id: "terminal" },
			body: "hi",
		});
	});

	it("takes a header without an id and leaves unmarked or malformed text alone", () => {
		expect(displayOf("[src tty] t0\none")).toEqual({ origin: { kind: "tty", id: "" }, body: "one" });
		expect(displayOf("plain")).toEqual({ origin: undefined, body: "plain" });
		expect(displayOf("[src a] t9 hi")).toEqual({ origin: undefined, body: "[src a] t9 hi" });
		expect(withoutSourceHeader("[src a] t1 [src b] t2 hi")).toBe("hi");
	});
});
