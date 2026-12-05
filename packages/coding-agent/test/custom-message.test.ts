import { Text } from "@octocodeai/octocode-tui";
import { describe, expect, test } from "vitest";
import type { MessageRenderer, MessageRenderOptions } from "../src/core/features/types.ts";
import type { CustomMessage } from "../src/core/messages.ts";
import { CustomMessageComponent } from "../src/modes/interactive/components/custom-message.ts";
import { getMarkdownTheme, initTheme } from "../src/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

describe("CustomMessageComponent", () => {
	test("provides output padding to custom renderers and updates it", () => {
		initTheme("dark");
		const optionsSeen: MessageRenderOptions[] = [];
		const renderer: MessageRenderer = (_message, options) => {
			optionsSeen.push(options);
			return new Text("custom", options.outputPad, 0);
		};
		const message: CustomMessage = {
			role: "custom",
			customType: "test",
			content: "custom",
			display: true,
			timestamp: Date.now(),
		};
		const component = new CustomMessageComponent(message, renderer, undefined, 1);

		expect(optionsSeen).toEqual([{ expanded: false, outputPad: 1 }]);
		expect(
			component
				.render(40)
				.map(stripAnsi)
				.some((line) => line.startsWith(" custom")),
		).toBe(true);

		component.setOutputPad(0);

		expect(optionsSeen.at(-1)).toEqual({ expanded: false, outputPad: 0 });
		expect(
			component
				.render(40)
				.map(stripAnsi)
				.some((line) => line.startsWith("custom")),
		).toBe(true);
	});

	test("draws a one-line message without a renderer as one row, a longer one with its body right under the label", () => {
		initTheme("dark");
		const message = (content: string): CustomMessage => ({
			role: "custom",
			customType: "wake",
			content,
			display: true,
			timestamp: Date.now(),
		});
		const rows = (content: string) =>
			new CustomMessageComponent(message(content), undefined, undefined, 1)
				.render(80)
				.map((line) => stripAnsi(line).trimEnd())
				.filter(Boolean);
		expect(rows("Timer fired: check the build log.")).toEqual([" [wake] Timer fired: check the build log."]);
		expect(rows("first line\nsecond line")).toEqual([" [wake]", " first line", " second line"]);
	});

	test("keeps inline markdown in a one-line body on the label row", () => {
		initTheme("dark");
		const message: CustomMessage = {
			role: "custom",
			customType: "wake",
			content: "Run `yarn check` and **retry**.",
			display: true,
			timestamp: Date.now(),
		};
		const lines = new CustomMessageComponent(message, undefined, undefined, 1).render(80);
		const rows = lines.map((line) => stripAnsi(line).trimEnd()).filter(Boolean);
		expect(rows).toEqual([" [wake] Run yarn check and retry."]);
		const row = lines.find((line) => stripAnsi(line).includes("[wake]"))!;
		expect(row).toContain(getMarkdownTheme().code("yarn check"));
		// Bold wraps the word already in the message color: the bold opener, then color codes, then the word.
		expect(row).toMatch(/\x1b\[1m(?:\x1b\[[0-9;]*m)*retry/);
	});

	test("labels an internal id as words instead of the raw type", () => {
		initTheme("dark");
		const rows = (customType: string) =>
			new CustomMessageComponent(
				{ role: "custom", customType, content: "done", display: true, timestamp: Date.now() },
				undefined,
				undefined,
				1,
			)
				.render(80)
				.map((line) => stripAnsi(line).trimEnd())
				.filter(Boolean);
		expect(rows("octocode-rewind")).toEqual([" [rewind] done"]);
		expect(rows("octocode-merge-notice")).toEqual([" [merge notice] done"]);
	});

	test("shows the text of a message without the source header the model reads", () => {
		initTheme("dark");
		const message: CustomMessage = {
			role: "custom",
			customType: "octocode-monitor-notice",
			content: "[src system:monitor \u2713proven via in-process] t2\nmonitor ci-watch is ongoing and yours.",
			display: true,
			timestamp: Date.now(),
		};

		const text = new CustomMessageComponent(message).render(80).map(stripAnsi).join("\n");

		expect(text).toContain("monitor ci-watch is ongoing");
		expect(text).not.toContain("[src");
	});

	test("keeps a long host notice to one row ending in an ellipsis, as the Rust client does", () => {
		initTheme("dark");
		const long =
			"ci-watch is ongoing and yours: three events since the last look, read them with monitor read or stop it.";
		const message: CustomMessage = {
			role: "custom",
			customType: "octocode-monitor-notice",
			content: `[src system:monitor \u2713proven via in-process] t2\n${long}`,
			display: true,
			timestamp: Date.now(),
		};
		const rows = new CustomMessageComponent(message)
			.render(60)
			.map((line) => stripAnsi(line).trimEnd())
			.filter(Boolean);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.endsWith("…")).toBe(true);
		const routing = new CustomMessageComponent({ ...message, customType: "octocode-routing", content: long })
			.render(60)
			.map(stripAnsi)
			.filter((row) => row.trim());
		expect(routing.length).toBeGreaterThan(1);
	});

	test("draws a notice the host wrote as one dim row, the text on expand", () => {
		initTheme("dark");
		const message: CustomMessage = {
			role: "custom",
			customType: "octocode-monitor-notice",
			content: "[src system:monitor \u2713proven via in-process] t2\nci-watch is ongoing\nand has 3 events.",
			display: true,
			timestamp: Date.now(),
		};
		const component = new CustomMessageComponent(message);
		const collapsed = component
			.render(80)
			.map(stripAnsi)
			.filter((row) => row.trim() !== "");
		expect(collapsed).toEqual([expect.stringMatching(/^ *· monitor notice: ci-watch is ongoing/)]);
		component.setExpanded(true);
		expect(component.render(80).map(stripAnsi).join("\n")).toContain("and has 3 events.");
	});
});
