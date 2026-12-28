import { knownToolDisplayBlock, type Question, type Reply } from "@octocodeai/octocode-contracts";
import { describe, expect, it } from "vitest";
import { displayOf } from "../../src/octocode/native/tools/render/compile.ts";
import { registerRender } from "../../src/octocode/native/tools/render/tool.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";

const host = fakeHost();
registerRender(host.api, { isSubagent: false });
const render = host.tools.get("render");

/** A host that draws questions itself (as the web and RPC do): `answer` replies to what it was asked. */
function session(answer: (questions: Question[]) => Reply[], hasUI = true) {
	const asked: Question[][] = [];
	const ctx = Object.assign(
		fakeCtx({
			cwd: ".",
			hasUI,
			ui: {
				ask: async (questions: Question[]) => {
					asked.push(questions);
					return answer(questions);
				},
			},
		}),
		{ mode: "rpc" },
	);
	return { ctx, asked };
}
const run = (params: object, ctx: unknown) => render.execute("1", params, undefined, undefined, ctx);
const pickFirst = (questions: Question[]): Reply[] =>
	questions.map((q) =>
		q.options?.length ? { id: q.id, picks: [q.options[0].id] } : { id: q.id, picks: [], text: "typed" },
	);

describe("render tool", () => {
	it("is not declared in a subagent session", () => {
		const child = fakeHost();
		registerRender(child.api, { isSubagent: true });
		expect(child.tools.has("render")).toBe(false);
	});

	it("draws a status or table without asking anything", async () => {
		const { ctx, asked } = session(pickFirst);
		const result = await run(
			{
				type: "table",
				title: "Totals",
				rows: [
					["a", "b"],
					["1", "22"],
				],
			},
			ctx,
		);
		expect(asked).toEqual([]);
		expect(result.content[0].text).toBe("Shown.");
		const shown = render.display({
			args: {
				type: "table",
				title: "Totals",
				rows: [
					["a", "b"],
					["1", "22"],
				],
			},
			result: result,
		});
		expect(shown.blocks[0].text).toBe("a  b\n-  --\n1  22");
	});

	it("asks for a confirm and reports a refusal as not accepted", async () => {
		const yes = session(pickFirst);
		const accepted = await run({ type: "confirm", title: "Deploy?" }, yes.ctx);
		expect(yes.asked[0]).toHaveLength(1);
		expect(accepted.details).toMatchObject({ accepted: true });
		const no = session((questions) => questions.map((q) => ({ id: q.id, cancelled: "declined" as const })));
		const refused = await run({ type: "confirm", title: "Deploy?" }, no.ctx);
		expect(refused.details).toMatchObject({ accepted: false });
		expect(refused.content[0].text).toContain("Not accepted");
	});

	it("asks a form as one batch and returns each field's answer", async () => {
		const { ctx, asked } = session(pickFirst);
		const result = await run(
			{
				type: "form",
				title: "Setup",
				fields: [
					{ id: "name", label: "Name?" },
					{ id: "env", label: "Env?", options: ["dev", "prod"] },
				],
			},
			ctx,
		);
		expect(asked[0].map((q) => q.id)).toEqual(["name", "env"]);
		expect(result.content[0].text).toContain("typed");
		expect(result.content[0].text).toContain("dev");
	});

	it("adds an accept step after a form only when permission is true", async () => {
		const fields = [{ id: "name", label: "Name?" }];
		const off = session(pickFirst);
		await run({ type: "form", title: "Setup", fields, permission: false }, off.ctx);
		expect(off.asked[0].map((q) => q.id)).toEqual(["name"]);
		const on = session(pickFirst);
		const result = await run({ type: "form", title: "Setup", fields, permission: true }, on.ctx);
		expect(on.asked[0].map((q) => q.id)).toEqual(["name", "proceed"]);
		expect(result.details).toMatchObject({ accepted: true });
	});

	it("a status with permission waits for the accept and never skips it", async () => {
		const declined = session((questions) => questions.map((q) => ({ id: q.id, cancelled: "declined" as const })));
		const result = await run({ type: "status", title: "About to wipe", permission: true }, declined.ctx);
		expect(declined.asked).toHaveLength(1);
		expect(result.details).toMatchObject({ accepted: false });
	});

	it("refuses without a UI, asking nothing", async () => {
		const { ctx, asked } = session(pickFirst, false);
		await expect(run({ type: "confirm", title: "Deploy?" }, ctx)).rejects.toThrow(/has none/);
		expect(asked).toEqual([]);
	});

	it("rejects a form with reserved or repeated ids", async () => {
		const { ctx } = session(pickFirst);
		const fields = [
			{ id: "a", label: "A" },
			{ id: "a", label: "B" },
		];
		await expect(run({ type: "form", title: "x", fields }, ctx)).rejects.toThrow(/repeated/);
	});

	it("rejects field IDs that would collide after clipping and never asks a partial form", async () => {
		const { ctx, asked } = session(pickFirst);
		const base = "a".repeat(128);
		const fields = ["x", "y"].map((label) => ({ id: base + label, label }));
		await expect(run({ type: "form", title: "x", fields }, ctx)).rejects.toThrow(/128/);
		expect(asked).toHaveLength(0);
		await run({ type: "form", title: "x", fields: [{ id: base, label: "Valid" }] }, ctx);
		expect(asked[0][0].id).toBe(base);
	});

	it("is registered as a tool the main session owns", () => {
		expect(render.name).toBe("render");
	});

	it("reports the two cell limits independently and counts only displayed rows", async () => {
		const { ctx } = session(pickFirst);
		const rows = [["header"], ...[40, 41, 160, 161].map((size) => ["x".repeat(size)])];
		const result = await run({ type: "table", title: "Widths", rows }, ctx);
		expect(result.details).toMatchObject({ clippedCells: 3, richClippedCells: 1 });
		expect(result.content[0].text).toContain("1 cell clipped in the table");
		expect(result.content[0].text).toContain("3 cells clipped in plain text");
		const short = await run({ type: "table", title: "Plain only", rows: rows.slice(0, -1) }, ctx);
		expect(short.content[0].text).toBe("Shown, 2 cells clipped in plain text.");
		const overflow = await run(
			{
				type: "table",
				title: "Tall",
				rows: [...Array.from({ length: 51 }, () => ["x"]), ["z".repeat(180), "surplus"]],
			},
			ctx,
		);
		expect(overflow.details).toMatchObject({ columns: { shown: 1, total: 2 }, clippedCells: 0, richClippedCells: 0 });
	});

	it("emits a structured table block with numeric auto-align, 160-char cells, and plain text fallback", () => {
		const numeric = displayOf(
			{
				type: "table",
				title: "Totals",
				rows: [
					["a", "b"],
					["1", "22"],
				],
			},
			"Shown.",
			false,
		);
		const numericBlock = knownToolDisplayBlock(numeric.blocks[0]);
		expect(numericBlock).toEqual({
			type: "table",
			header: ["a", "b"],
			rows: [["1", "22"]],
			align: ["right", "right"],
			text: "a  b\n-  --\n1  22",
		});

		const longText = "x".repeat(80);
		const mixed = displayOf(
			{
				type: "table",
				title: "Metrics",
				rows: [
					["Item", "Delta", "Cost", "Rate", "Latency"],
					[longText, "-3.5", "≈$0.41", "95%", "12ms"],
					["second", "$12.40", "$1.00", "100%", "4ms"],
				],
			},
			"Shown.",
			false,
		);
		const mixedBlock = knownToolDisplayBlock(mixed.blocks[0]);
		expect(mixedBlock?.type).toBe("table");
		if (mixedBlock?.type === "table") {
			expect(mixedBlock.align).toEqual(["left", "right", "right", "right", "right"]);
			expect(mixedBlock.rows[0][0]).toBe(longText);
			expect(mixedBlock.text).not.toContain(longText);
		}
	});

	it("emits a markdown block for status and confirm bodies", () => {
		const body = "## Ready\n- **Checks**: green\n- `deploy` pending";
		const status = displayOf({ type: "status", title: "Release", body }, "Shown.", false);
		expect(knownToolDisplayBlock(status.blocks[0])).toEqual({ type: "markdown", text: body });

		const confirm = displayOf({ type: "confirm", title: "Deploy?", body }, '"Deploy?" → Yes', false);
		expect(knownToolDisplayBlock(confirm.blocks[0])).toEqual({ type: "markdown", text: body });
	});

	it("emits a structured fields block for form answers and falls back to text when unstructured", async () => {
		const { ctx } = session(pickFirst);
		const params = {
			type: "form" as const,
			title: "Setup",
			fields: [
				{ id: "name", label: "Name?" },
				{ id: "env", label: "Env?", options: ["dev", "prod"] },
			],
		};
		const result = await run(params, ctx);
		const shown = render.display({ args: params, result });
		expect(shown.outcome?.text).toBe('"Name?" → (typed) typed');
		expect(knownToolDisplayBlock(shown.blocks[0])).toEqual({
			type: "fields",
			entries: [{ label: "Env?", value: "dev" }],
			text: '"Env?" → dev',
		});

		const colonForm = displayOf(params, "Submitted\nName: Alice\nEnv: prod", false);
		expect(colonForm.outcome?.text).toBe("Submitted");
		expect(knownToolDisplayBlock(colonForm.blocks[0])).toEqual({
			type: "fields",
			entries: [
				{ label: "Name", value: "Alice" },
				{ label: "Env", value: "prod" },
			],
			text: "Name: Alice\nEnv: prod",
		});

		const unstructured = displayOf(params, "Cancelled (declined).\nContinue work covered by authorization.", false);
		expect(knownToolDisplayBlock(unstructured.blocks[0])).toEqual({
			type: "text",
			text: "Continue work covered by authorization.",
		});
	});

	it("matches permission proceed by step id rather than label, validates table rows, and preserves table truncation with permission", async () => {
		const { ctx } = session((questions) => [
			{ id: questions[0].id, picks: [questions[0].options![0].id] },
			{ id: questions[1].id, picks: [questions[1].options![1].id] },
		]);
		const collision = await run(
			{
				type: "form",
				title: "Deploy",
				permission: true,
				fields: [{ id: "step1", label: "Proceed: Deploy?", options: ["Yes", "No"] }],
			},
			ctx,
		);
		expect(collision.details).toMatchObject({ accepted: false, step: "proceed" });
		expect(collision.content[0]?.text).toContain("Not accepted:");

		await expect(run({ type: "table", title: "Empty", rows: [] }, ctx)).rejects.toThrow(/table needs rows/);

		const { ctx: yesCtx } = session((questions) => [
			{ id: questions.at(-1)!.id, picks: [questions.at(-1)!.options![0].id] },
		]);
		const hugeRows = [["id"], ...Array.from({ length: 65 }, (_, i) => [`r${i}`])];
		const tableWithPerm = await run({ type: "table", title: "Big", rows: hugeRows, permission: true }, yesCtx);
		expect(tableWithPerm.details).toMatchObject({
			accepted: true,
			table: { rows: { shown: 50, total: 65 } },
		});
		expect(tableWithPerm.content[0]?.text).toContain("Shown, cut to 50 of 65 rows");
	});
});
