/**
 * A reply taller than the screen that finishes streaming on the main screen: it swaps from plain streaming text to
 * Markdown and folds past the fold threshold. The rows that scrolled away stay in the terminal's scrollback; the
 * screen never clears it (`ESC [ 3 J`) to replay the transcript.
 */
import type { AssistantMessage } from "@octocodeai/octocode-ai";
import { Container, type Component, TuiMainScreen } from "@octocodeai/octocode-tui";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { AssistantMessageComponent } from "../src/modes/rust-tui/host/components/assistant-message.ts";
import { RESPONSE_FOLD_THRESHOLD } from "../src/modes/rust-tui/host/components/long-response.ts";
import { initTheme } from "../src/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const SCROLLBACK_CLEAR = "\x1b[3J";

class RecordingTerminal extends VirtualTerminal {
	written = "";
	override write(data: string): void {
		this.written += data;
		super.write(data);
	}
}

class Rows implements Component {
	private readonly label: string;
	private readonly rows: number;
	constructor(label: string, rows: number) {
		this.label = label;
		this.rows = rows;
	}
	render(): string[] {
		return Array.from({ length: this.rows }, (_, row) => `${this.label} ${row}`);
	}
	invalidate(): void {}
}

function message(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-responses",
		provider: "openai",
		model: "gpt-4o-mini",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 0,
	};
}

const started: TuiMainScreen[] = [];

beforeAll(() => initTheme("dark"));
afterEach(() => {
	for (const ui of started.splice(0)) ui.stop();
});

describe("a long reply finishing on the main screen", () => {
	it.each([24, 40])("keeps scrollback when the reply folds at completion (%i rows)", async (height) => {
		const terminal = new RecordingTerminal(60, height);
		const ui = new TuiMainScreen(terminal);
		started.push(ui);
		const chat = new Container();
		ui.addChild(chat);
		ui.addChild(new Rows("editor", 3));
		chat.addChild(new Rows("earlier turn", 30));
		const reply = new AssistantMessageComponent(undefined, false, undefined, 1, [], {
			keepScrollbackOnCollapse: () => ui.keepScrollbackOnCollapse(),
		});
		chat.addChild(reply);
		ui.start();
		ui.renderNow();

		const lines = Array.from({ length: RESPONSE_FOLD_THRESHOLD * 3 }, (_, i) => `reply line ${i}`);
		for (let end = 10; end <= lines.length; end += 10) {
			reply.updateContent(message(lines.slice(0, end).join("\n")), true);
			ui.renderNow();
		}
		const streamed = terminal.written;
		expect(streamed.includes(SCROLLBACK_CLEAR)).toBe(false);

		reply.updateContent(message(lines.join("\n")), false);
		ui.renderNow();
		// The finished reply folded: the transcript is shorter than the streaming one was.
		expect(ui.render(60).length).toBeLessThan(lines.length);
		expect(terminal.written.slice(streamed.length).includes(SCROLLBACK_CLEAR)).toBe(false);
		// The screen shows the finished transcript's last rows.
		const shown = (await terminal.flushAndGetViewport()).map((row) => row.trimEnd());
		const expected = ui.render(60).map((row) => stripAnsi(row).trimEnd());
		expect(shown).toEqual(expected.slice(-height));
		expect(shown.some((row) => row.includes("lines hidden"))).toBe(true);
	});
});
