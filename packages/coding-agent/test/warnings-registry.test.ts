import { describe, expect, it, vi } from "vitest";
import type { WarningInput } from "@octocodeai/octocode-contracts";
import { WARNING_LIMIT, WarningRegistry } from "../src/core/application/warnings.ts";
import { formatWarnings } from "../src/core/application/warnings-format.ts";

const input = (id: string, extra: Partial<WarningInput> = {}): WarningInput => ({
	id,
	source: "settings",
	severity: "warning",
	title: `Problem ${id}`,
	detail: [],
	...extra,
});

describe("WarningRegistry", () => {
	it("dedupes by id: a repeat updates lastSeen and count and keeps firstSeen", () => {
		const registry = new WarningRegistry();
		registry.report(input("a"), 10);
		registry.report(input("a", { title: "New text" }), 20);
		registry.report(input("b"), 30);
		expect(registry.list()).toEqual([
			expect.objectContaining({ id: "a", title: "New text", firstSeen: 10, lastSeen: 20, count: 2 }),
			expect.objectContaining({ id: "b", count: 1 }),
		]);
	});

	it("resolves an entry, keeps it listed, and clears resolved when it is reported again", () => {
		const registry = new WarningRegistry();
		registry.report(input("a"));
		expect(registry.resolve("a")).toBe(true);
		expect(registry.resolve("a")).toBe(false);
		expect(registry.resolve("missing")).toBe(false);
		expect(registry.list()[0]?.resolved).toBe(true);
		registry.report(input("a"));
		expect(registry.list()[0]).not.toHaveProperty("resolved");
		expect(registry.list()[0]?.count).toBe(2);
	});

	it("tells listeners about each change until they unsubscribe, and survives a throwing listener", () => {
		const registry = new WarningRegistry();
		const seen = vi.fn();
		registry.onChange(() => {
			throw new Error("boom");
		});
		const stop = registry.onChange(seen);
		registry.report(input("a"));
		registry.resolve("a");
		expect(seen).toHaveBeenCalledTimes(2);
		expect(registry.revision).toBe(2);
		stop();
		registry.report(input("b"));
		expect(seen).toHaveBeenCalledTimes(2);
	});

	it("returns copies and bounds the list, dropping resolved entries first", () => {
		const registry = new WarningRegistry();
		registry.report(input("first"));
		registry.report(input("second"));
		registry.resolve("second");
		registry.list()[0]!.title = "changed";
		expect(registry.list()[0]?.title).toBe("Problem first");
		for (let i = 0; i < WARNING_LIMIT - 1; i++) registry.report(input(`n${i}`));
		const ids = registry.list().map((entry) => entry.id);
		expect(ids).toHaveLength(WARNING_LIMIT);
		expect(ids).toContain("first");
		expect(ids).not.toContain("second");
	});
});

describe("formatWarnings", () => {
	it("lists unresolved entries errors first with mark, detail and fix", () => {
		const registry = new WarningRegistry();
		registry.report(input("w", { title: "Slow", detail: ["a", "b"], fix: { command: "/mcp" } }));
		registry.report(input("e", { severity: "error", title: "Broken", fix: { url: "https://x.test" } }));
		registry.report(input("i", { severity: "info", title: "FYI" }));
		registry.report(input("gone"));
		registry.resolve("gone");
		expect(formatWarnings(registry.list())).toEqual([
			"✗ Broken",
			"    Fix: https://x.test",
			"⚠ Slow",
			"    a",
			"    b",
			"    Fix: /mcp",
			"ℹ FYI",
		]);
	});
});
