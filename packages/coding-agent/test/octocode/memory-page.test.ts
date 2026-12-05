/** `/memory` page: Actions section, saved-count badge, empty hint, and flow notes. */
import type * as PageModule from "../../src/octocode/shared/page.ts";
import { describe, expect, it, vi } from "vitest";
import type { CommandContext } from "../../src/core/features/index.ts";
import { ADD_ROW, memoryListPage } from "../../src/octocode/memory/page.ts";
import type { Memory } from "../../src/octocode/memory/store.ts";

const page = vi.hoisted(() => ({
	show: vi.fn(
		async (
			_ui: unknown,
			_options: {
				sections: Array<{
					heading: string;
					rows: Array<{ id: string; badge?: string; empty?: string }>;
					empty?: string;
				}>;
				notes: string[];
			},
		): Promise<{ id: string } | undefined> => undefined,
	),
}));
vi.mock("../../src/octocode/shared/page.ts", async (original) => ({
	...(await original<typeof PageModule>()),
	showCommandPage: page.show,
}));

const ctx = {
	hasUI: true,
	mode: "tui",
	ui: { notify: vi.fn() },
} as unknown as CommandContext;

const memory = (id: number, overrides: Partial<Memory> = {}): Memory => ({
	id,
	scope: "project",
	repoKey: null,
	kind: "fact",
	title: `Memory ${id}`,
	body: `Body ${id}`,
	keywords: "",
	pinned: false,
	author: "test",
	sourceSession: null,
	createdAt: Date.now(),
	updatedAt: Date.now(),
	lastUsed: null,
	useCount: 0,
	readCount: 0,
	...overrides,
});

describe("memoryListPage", () => {
	it("shows an Actions section with Add and a saved-count badge", async () => {
		page.show.mockClear();
		await memoryListPage(ctx, [memory(1), memory(2)], "Test");
		const options = page.show.mock.calls[0][1];
		const actions = options.sections.find((s) => s.heading === "Actions");
		expect(actions).toBeDefined();
		expect(actions!.rows).toHaveLength(1);
		expect(actions!.rows[0].id).toBe(ADD_ROW);
		expect(actions!.rows[0].badge).toBe("2 saved");
	});

	it("groups memories by scope into sections", async () => {
		page.show.mockClear();
		const memories = [
			memory(1, { pinned: true }),
			memory(2, { scope: "workspace" }),
			memory(3, { scope: "project" }),
			memory(4, { scope: "global" }),
		];
		await memoryListPage(ctx, memories, "Test");
		const options = page.show.mock.calls[0][1];
		const headings = options.sections.map((s) => s.heading);
		expect(headings).toContain("Pinned");
		expect(headings).toContain("Workspace");
		expect(headings).toContain("Project");
		expect(headings).toContain("Global");
	});

	it("shows the empty hint when no memories exist", async () => {
		page.show.mockClear();
		await memoryListPage(ctx, [], "Test");
		const options = page.show.mock.calls[0][1];
		const empty = options.sections.find((s) => s.empty);
		expect(empty).toBeDefined();
		expect(empty!.empty).toContain("choose Add above");
	});

	it("shows flow notes", async () => {
		page.show.mockClear();
		await memoryListPage(ctx, [memory(1)], "Test");
		const options = page.show.mock.calls[0][1];
		expect(options.notes.length).toBeGreaterThan(0);
		expect(options.notes.join(" ")).toContain("Changes apply at once");
	});

	it("returns the chosen memory id", async () => {
		page.show.mockResolvedValueOnce({ id: "42" });
		const result = await memoryListPage(ctx, [memory(42)], "Test");
		expect(result).toBe("42");
	});

	it("returns ADD_ROW when Add is chosen", async () => {
		page.show.mockResolvedValueOnce({ id: ADD_ROW });
		const result = await memoryListPage(ctx, [], "Test");
		expect(result).toBe(ADD_ROW);
	});

	it("returns undefined on Escape", async () => {
		page.show.mockResolvedValueOnce(undefined);
		const result = await memoryListPage(ctx, [memory(1)], "Test");
		expect(result).toBeUndefined();
	});
});
