import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { TerminalHostFrame } from "@octocodeai/octocode-contracts";
import { describe, expect, it } from "vitest";
import { openForClient, SentText } from "../src/modes/rust-tui/open.ts";

const cwd = join(homedir(), "work", "project");
const shown = (text: string): TerminalHostFrame => ({
	type: "ui.request",
	request: { type: "extension_ui_request", id: "n", method: "notify", message: text, notifyType: "info" },
});
const fileUrl = (path: string) => pathToFileURL(path).href;
const notices = {
	settingsManager: { getExternalEditorCommand: () => "", getReferenceOpener: () => "system" },
	showStatus: () => {},
	showError: () => {},
	showWarning: () => {},
};

describe("open targets", () => {
	it("refuses a file whose relative name is only a substring of shown text", async () => {
		const sent = new SentText();
		sent.record(shown("see src/data.ts for details"), cwd);
		expect(sent.shows(fileUrl(join(cwd, "src", "data.ts")))).toBe(true);
		expect(sent.shows(fileUrl(join(cwd, "a.ts")))).toBe(false);
		expect(sent.shows(fileUrl(join(cwd, "src", "data")))).toBe(false);
		expect(sent.shows(fileUrl(join(cwd, "data.ts")))).toBe(false);
		await expect(openForClient({ sent, notices }, fileUrl(join(cwd, "a.ts")))).rejects.toThrow();
	});

	it("opens a path shown exactly: relative, home-relative, absolute, with a line, and a link in a report", () => {
		const sent = new SentText();
		sent.record(shown("edited `src/a.ts:12` and ~/notes/todo.md"), cwd);
		sent.record(
			{
				type: "response",
				id: "r",
				ok: true,
				data: { kind: "report", markdown: "[docs](https://example.com/docs) /etc/hosts.txt" },
			},
			cwd,
		);
		expect(sent.shows(`${fileUrl(join(cwd, "src", "a.ts"))}#L12`)).toBe(true);
		expect(sent.shows(fileUrl(join(homedir(), "notes", "todo.md")))).toBe(true);
		expect(sent.shows("https://example.com/docs")).toBe(true);
		expect(sent.shows(fileUrl("/etc/hosts.txt"))).toBe(true);
		expect(sent.shows("https://example.com/other")).toBe(false);
	});

	it("keeps a bounded set of targets however many frames are sent", () => {
		const sent = new SentText();
		for (let index = 0; index < 50_000; index++) sent.record(shown(`https://example.com/page/${index}`), cwd);
		expect(sent.shows("https://example.com/page/49999")).toBe(true);
		expect(sent.shows("https://example.com/page/0")).toBe(false);
		expect(sent.size).toBeLessThanOrEqual(20_000);
	});
});
