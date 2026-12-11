/**
 * What the host sends for a custom message a renderer describes, end to end: each renderer's cards on a message frame.
 * With `OCTOCODE_TEST_UPDATE_WIRE_FIXTURES=1` the messages are written to `crates/octocode-tui/fixtures/cards/message-*.json`,
 * where the Rust client draws them (`ui/cells/summary.rs`); otherwise each file must match.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type ApplicationFrame,
	type ApplicationMessage,
	parseApplicationMessage,
} from "@octocodeai/octocode-contracts";
import { describe, expect, it } from "vitest";
import type { MessageRenderer } from "../../src/core/features/index.ts";
import { renderFrameMessages } from "../../src/modes/rust-tui/message-render.ts";
import { registerExternalMessageRenderer } from "../../src/octocode/api/bridge/renderer.ts";
import { jobMessageDisplay } from "../../src/octocode/files/display.ts";
import { taskMessageDisplay } from "../../src/octocode/jobs/render.ts";
import { registerStopRenderer } from "../../src/octocode/hooks/register/stop.ts";
import { resumeMessageDisplay } from "../../src/octocode/sessions/register.ts";
import { agentMessageDisplay } from "../../src/octocode/subagents/display.ts";
import { mailDisplays } from "../../src/octocode/team/tools/message-rows.ts";
import { timerMessageDisplay } from "../../src/octocode/timer/render.ts";
import { fenceUntrusted } from "../../src/octocode/shared/fence.ts";

const CARDS = join(dirname(fileURLToPath(import.meta.url)), "../../../../crates/octocode-tui/fixtures/cards");
// Clocks in a card (`formatClock`) are local time: the fixtures are written for UTC.
process.env.TZ = "UTC";
const UPDATE = process.env.OCTOCODE_TEST_UPDATE_WIRE_FIXTURES === "1";

/** The message as the Rust client receives it, drawn through the host's real path. */
function sent(customType: string, text: string, renderer: MessageRenderer, details?: unknown): ApplicationMessage {
	const frame: ApplicationFrame = {
		protocolVersion: 1,
		cursor: { sessionId: "s", epoch: "e", sequence: 1 },
		at: 0,
		type: "event",
		event: {
			type: "message.completed",
			message: { id: customType, role: "custom", customType, text, complete: true, ...(details ? { details } : {}) },
		},
	};
	const out = renderFrameMessages(frame, () => renderer);
	return (out as { event: { message: ApplicationMessage } }).event.message;
}

function fixture(name: string, message: ApplicationMessage): void {
	expect(parseApplicationMessage(message), `${name} fits the contract`).toBeDefined();
	expect(message.cards?.length, `${name} has cards`).toBeGreaterThan(0);
	const path = join(CARDS, `message-${name}.json`);
	const body = `${JSON.stringify(message, null, 2)}\n`;
	if (UPDATE) {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, body);
		return;
	}
	expect(existsSync(path), `message-${name}.json is missing: run with OCTOCODE_TEST_UPDATE_WIRE_FIXTURES=1`).toBe(true);
	expect(readFileSync(path, "utf8")).toBe(body);
}

function captured(register: (api: never) => void): MessageRenderer {
	let renderer: MessageRenderer | undefined;
	register({ renderers: { message: (_type: string, r: MessageRenderer) => (renderer = r) } } as never);
	return renderer!;
}

describe("custom message cards the Rust client reads", () => {
	it("background bash job", () => {
		const log = "~/.octocode/sessions/abc/bash/bash-1.log";
		const text = `[exit 1 · 61s · log: ${log}]\nBackground bash bash-1 failed with exit code 1 after 1m01s: yarn build\n[+48173 earlier lines in the log]\nerror TS2322: nope`;
		const details = {
			id: "bash-1",
			command: "yarn build",
			log,
			how: "failed with exit code 1",
			ok: false,
			seconds: 61,
			why: "Check the build after the refactor",
		};
		fixture(
			"bash-job",
			sent("octocode-bash-job", text, (m) => jobMessageDisplay(String(m.content), m.details), details),
		);
	});

	it("finished background task", () => {
		const details = {
			id: "task-1",
			tool: "mcp__web__fetch",
			title: "fetch the docs",
			how: "finished",
			ok: true,
			seconds: 3,
		};
		fixture(
			"task",
			sent(
				"octocode-task",
				"Task task-1 finished\n\nthe page text\nsecond line",
				(m) => taskMessageDisplay(String(m.content), m.details),
				details,
			),
		);
	});

	it("timer wake", () => {
		const details = {
			id: 7,
			kind: "until",
			status: "done",
			reason: "ci is green",
			note: "check the PR now",
			runs: 2,
			maxRuns: null,
			exit: 0,
			output: "all passed\nsecond line",
		};
		fixture(
			"timer",
			sent("octocode-timer-wake", "timer 7 fired", (m) => timerMessageDisplay(m.details, String(m.content)), details),
		);
	});

	it("stop hook", () => {
		const renderer = captured((api) => registerStopRenderer(api));
		fixture("stop-hook", sent("octocode-stop-hook", "Stop hook feedback:\nrun the tests before you stop", renderer));
	});

	it("external message", () => {
		const renderer = captured((api) => registerExternalMessageRenderer(api));
		fixture(
			"external",
			sent(
				"octocode-external",
				fenceUntrusted("Message from an external client", "hello\nsecond line", { marker: "untrusted-fixed" }),
				renderer,
				{
					from: "cli",
					at: 0,
					external: { name: "vscode", pid: 42 },
				},
			),
		);
	});

	it("team mail", () => {
		const details = {
			messages: [
				{
					at: 0,
					id: 51,
					from: "ink",
					sender: { role: "implementer" },
					to: "kraken",
					text: "done\nsee the diff",
					replyRequired: true,
				},
				{ at: 0, id: 52, from: "kelp", to: "kraken", text: "FYI" },
			],
		};
		fixture(
			"mail",
			sent("octocode-agent-message", "mail", (m) => mailDisplays(m), details),
		);
	});

	it("background subagent report", () => {
		const details = {
			id: "general-0001",
			status: "done",
			summary: "Done (1 tool call)",
			durationMs: 3_000,
			goal: "fix login flow",
			task: "Fix login\nin src/auth.ts",
		};
		fixture(
			"agent-report",
			sent(
				"octocode-agent-result",
				"Background subagent general-0001 finished:\nAll fixed.",
				(m) => agentMessageDisplay(m),
				details,
			),
		);
	});

	it("resume brief", () => {
		fixture(
			"resume",
			sent("octocode-resume", "[resume] Resuming the session\nlast: fixed login\nnext: tests", (m) =>
				resumeMessageDisplay(String(m.content)),
			),
		);
	});
});
