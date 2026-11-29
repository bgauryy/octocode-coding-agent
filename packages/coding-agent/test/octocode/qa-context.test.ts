import { describe, expect, it } from "vitest";
import { QA_CONTEXT_BYTES, qaItemContext } from "../../src/octocode/backlog/qa-context.ts";

const item = (over: Record<string, unknown> = {}) =>
	({
		ref: "B1",
		title: "T",
		plan: "the plan",
		evidence: ["a.ts:1 — x"],
		paths: ["a.ts"],
		links: [{ relation: "related", target: { resource: "backlogs", repositoryKey: "r", id: "B2" } }],
		dependsOn: [],
		...over,
	}) as never;
const store = (notes: { author: string; text: string }[], plans: Record<string, string> = {}) =>
	({
		repo: "r",
		// Like BacklogStore.notes: the newest `limit` notes, oldest first.
		notes: (_item: unknown, limit: number) => notes.slice(-limit),
		get: (ref: string) => (plans[ref] ? { ref, title: "Other", plan: plans[ref] } : undefined),
	}) as never;

describe("qaItemContext", () => {
	it("carries plan, evidence, links, paths, notes and the cited item's plan", () => {
		const ctx = qaItemContext(store([{ author: "a", text: "progress" }], { B2: "other plan" }), item());
		expect(ctx).toMatchObject({ plan: "the plan", paths: "a.ts" });
		expect(ctx.evidence).toContain("a.ts:1");
		expect(ctx.links).toContain("B2");
		expect(ctx.notes).toContain("a: progress");
		expect(ctx.cited).toContain("other plan");
	});

	it("lists the notes oldest first", () => {
		const ctx = qaItemContext(
			store([
				{ author: "a", text: "first" },
				{ author: "a", text: "second" },
				{ author: "a", text: "third" },
			]),
			item(),
		);
		expect(ctx.notes.split("\n").map((line) => line.replace("- a: ", ""))).toEqual(["first", "second", "third"]);
	});

	it("keeps only the last five notes, each cut, within the total cap", () => {
		const notes = Array.from({ length: 30 }, (_, i) => ({ author: "a", text: `n${i} ${"x".repeat(5000)}` }));
		const ctx = qaItemContext(
			store(notes),
			item({ plan: "p".repeat(50_000), evidence: Array(50).fill("e".repeat(5000)) }),
		);
		expect(ctx.notes.split("\n")).toHaveLength(5);
		expect(ctx.notes).toContain("n29");
		expect(ctx.notes).not.toContain("n24");
		const total = Object.values(ctx).reduce((sum, text) => sum + Buffer.byteLength(text), 0);
		expect(total).toBeLessThanOrEqual(QA_CONTEXT_BYTES);
	});

	it("keeps the cited plans when the plan and evidence are huge and multibyte", () => {
		const ctx = qaItemContext(
			store([{ author: "a", text: "note" }], { B2: "the cited plan" }),
			item({ plan: "漢".repeat(5000), evidence: Array(50).fill("é".repeat(400)) }),
		);
		expect(ctx.cited).toContain("the cited plan");
		expect(ctx.notes).toContain("a: note");
		const total = Object.values(ctx).reduce((sum, text) => sum + Buffer.byteLength(text), 0);
		expect(total).toBeLessThanOrEqual(QA_CONTEXT_BYTES);
	});

	it("keeps the newest notes, dropping whole oldest ones, when multibyte notes overflow", () => {
		const notes = Array.from({ length: 5 }, (_, i) => ({ author: "a", text: `n${i}${"漢".repeat(390)}` }));
		const ctx = qaItemContext(store(notes), item());
		const lines = ctx.notes.split("\n");
		expect(lines.at(-1)).toContain("n4");
		expect(ctx.notes).not.toContain("n0");
		expect(Buffer.byteLength(ctx.notes)).toBeLessThanOrEqual(2048);
	});

	it("ignores a link to another repository's item", () => {
		const foreign = { relation: "related", target: { resource: "backlogs", repositoryKey: "other", id: "B2" } };
		const ctx = qaItemContext(store([], { B2: "local plan of B2" }), item({ links: [foreign] }));
		expect(ctx.cited).toBe("");
		const local = qaItemContext(store([], { B2: "local plan of B2" }), item());
		expect(local.cited).toContain("local plan of B2");
	});

	it("puts each note on one line, so an overflow drops whole notes", () => {
		const ctx = qaItemContext(store([{ author: "a", text: "line one\n\nline two" }]), item());
		expect(ctx.notes).toBe("- a: line one line two");
	});

	it("carries the plan of an item named only in dependsOn", () => {
		const dep = { resource: "backlogs", repositoryKey: "r", id: "B9" };
		const ctx = qaItemContext(store([], { B9: "dependency plan" }), item({ links: [], dependsOn: [dep] }));
		expect(ctx.cited).toContain("dependency plan");
	});

	it("keeps the first ten evidence entries whole", () => {
		const evidence = Array.from({ length: 12 }, (_, i) => `e${i} ${"x".repeat(200)}`);
		const lines = qaItemContext(store([]), item({ evidence })).evidence.split("\n");
		expect(lines).toHaveLength(10);
		expect(lines[0]).toMatch(/^- e0 x+…?$/);
		expect(lines.at(-1)).toContain("e9");
		expect(lines.every((line) => line.startsWith("- e"))).toBe(true);
	});

	it("keeps three cited plans whole", () => {
		const links = ["B2", "B3", "B4"].map((id) => ({
			relation: "related",
			target: { resource: "backlogs", repositoryKey: "r", id },
		}));
		const plans = { B2: "a".repeat(900), B3: "b".repeat(900), B4: "c".repeat(900) };
		const ctx = qaItemContext(store([], plans), item({ links }));
		expect(ctx.cited.split("\n")).toHaveLength(3);
		expect(Buffer.byteLength(ctx.cited)).toBeLessThanOrEqual(2304);
	});
});
