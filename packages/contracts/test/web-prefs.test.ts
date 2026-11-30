import { expect, it } from "vitest";
import { Value } from "typebox/value";
import { normalizeWebWorkspaces, WEB_PINNED_CAP, WEB_RECENT_CAP, WebWorkspacesPrefsSchema } from "../src/index.ts";

const ids = (count: number, prefix = "w") => Array.from({ length: count }, (_, index) => `${prefix}${index}`);

it("caps recent at 8 and pinned at 20 by truncation, keeping the newest first", () => {
	expect([WEB_RECENT_CAP, WEB_PINNED_CAP]).toEqual([8, 20]);
	const prefs = normalizeWebWorkspaces({ recent: ids(12), pinned: ids(25, "p") });
	expect(prefs.recent).toEqual(ids(8));
	expect(prefs.pinned).toEqual(ids(20, "p"));
});

it("drops non-strings and duplicates (keeping the first), and ids `known` refuses, before capping", () => {
	const prefs = normalizeWebWorkspaces(
		{ recent: ["a", 3, "b", "a", null, "gone", ...ids(8)], pinned: ["b", "b", {}, "gone"] },
		(id) => id !== "gone",
	);
	expect(prefs.recent).toEqual(["a", "b", ...ids(6)]);
	expect(prefs.pinned).toEqual(["b"]);
});

it("never rejects: anything that is not the shape reads as empty lists", () => {
	for (const bad of [undefined, null, 3, "x", [], { recent: "a", pinned: 4 }])
		expect(normalizeWebWorkspaces(bad)).toEqual({ recent: [], pinned: [] });
	expect(normalizeWebWorkspaces({ recent: ["a"] })).toEqual({ recent: ["a"], pinned: [] });
});

it("has a schema that accepts a normalized value and rejects lists over the caps", () => {
	expect(Value.Check(WebWorkspacesPrefsSchema, normalizeWebWorkspaces({ recent: ids(20), pinned: ids(30) }))).toBe(
		true,
	);
	expect(Value.Check(WebWorkspacesPrefsSchema, { recent: ids(9), pinned: [] })).toBe(false);
	expect(Value.Check(WebWorkspacesPrefsSchema, { recent: [], pinned: ids(21) })).toBe(false);
});
