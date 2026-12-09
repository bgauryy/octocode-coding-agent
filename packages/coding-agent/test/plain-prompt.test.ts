import { describe, expect, it } from "vitest";
import { chooseOne, type PromptIO } from "../src/cli/plain-prompt.ts";

/** A scripted terminal: each `ask` takes the next answer (undefined is end of input); `print` is recorded. */
function script(answers: Array<string | undefined>): PromptIO & { out: string[]; asked: string[] } {
	const out: string[] = [];
	const asked: string[] = [];
	return {
		out,
		asked,
		print: (text) => void out.push(text),
		ask: async (prompt) => {
			asked.push(prompt);
			return answers.shift();
		},
	};
}

const rows = [
	{ label: "Not now", note: "exit", value: "not-now" },
	{ label: "Trust", value: "folder" },
];

describe("plain terminal choice", () => {
	it("numbers the rows and returns the one typed", async () => {
		const io = script(["2"]);
		await expect(chooseOne(io, { title: "Trust?", body: ["why"], rows })).resolves.toBe("folder");
		const shown = io.out.join("\n");
		expect(shown).toContain("Trust?");
		expect(shown).toContain("why");
		expect(shown).toContain("1. Not now  exit");
		expect(shown).toContain("2. Trust");
	});

	it("takes the default row on a bare Enter (the first unless told)", async () => {
		await expect(chooseOne(script([""]), { title: "t", rows })).resolves.toBe("not-now");
		await expect(chooseOne(script(["  "]), { title: "t", rows, defaultIndex: 1 })).resolves.toBe("folder");
	});

	it("asks again on an answer that is no row, and says what is valid", async () => {
		const io = script(["9", "x", "1"]);
		await expect(chooseOne(io, { title: "t", rows })).resolves.toBe("not-now");
		expect(io.asked).toHaveLength(3);
		expect(io.out.join("\n")).toContain("Type a number from 1 to 2");
	});

	it("cancels on q or on the end of input", async () => {
		await expect(chooseOne(script(["q"]), { title: "t", rows })).resolves.toBeUndefined();
		await expect(chooseOne(script([undefined]), { title: "t", rows })).resolves.toBeUndefined();
	});

	it("strips terminal controls from text it did not write", async () => {
		const io = script(["1"]);
		await chooseOne(io, {
			title: "t",
			body: ["a\u001b[31mred\u001b]0;x\u0007"],
			rows: [{ label: "x\u0000y", value: 1 }],
		});
		expect(io.out.join("\n")).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f]/);
		expect(io.out.join("\n")).toContain("red");
	});
});
