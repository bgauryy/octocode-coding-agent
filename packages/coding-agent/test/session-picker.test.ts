import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PromptIO } from "../src/cli/plain-prompt.ts";
import { selectSession } from "../src/cli/session-picker.ts";
import type { SessionInfo } from "../src/core/session-manager.ts";
import type * as Liveness from "../src/octocode/shared/session-liveness.ts";

const { livePid } = vi.hoisted(() => ({ livePid: vi.fn() }));
vi.mock("../src/octocode/shared/session-liveness.ts", async (importOriginal) => ({
	...(await importOriginal<typeof Liveness>()),
	sessionFileRunningPid: livePid,
}));

function info(path: string, firstMessage: string, extra: Partial<SessionInfo> = {}): SessionInfo {
	return {
		path,
		id: path,
		cwd: "/w/app",
		created: new Date("2026-01-01"),
		modified: new Date("2026-01-02"),
		messageCount: 3,
		firstMessage,
		allMessagesText: firstMessage,
		...extra,
	};
}

function script(answers: Array<string | undefined>): PromptIO & { out: string[] } {
	const out: string[] = [];
	return { out, print: (text) => void out.push(text), ask: async () => answers.shift() };
}

const current = async () => [info("/s/a.jsonl", "fix the parser"), info("/s/b.jsonl", "add tests", { name: "Tests" })];
const all = async () => [...(await current()), info("/s/c.jsonl", "elsewhere", { cwd: "/other" })];

describe("startup session picker in the plain terminal", () => {
	beforeEach(() => livePid.mockReset().mockReturnValue(undefined));

	it("lists this folder's sessions, newest first as loaded, and returns the path typed", async () => {
		const io = script(["2"]);
		await expect(selectSession(current, all, io)).resolves.toBe("/s/b.jsonl");
		const shown = io.out.join("\n");
		expect(shown).toContain("fix the parser");
		expect(shown).toContain("Tests");
		expect(shown).not.toContain("elsewhere");
	});

	it("shows every folder's sessions after `a`", async () => {
		const io = script(["a", "3"]);
		await expect(selectSession(current, all, io)).resolves.toBe("/s/c.jsonl");
		expect(io.out.join("\n")).toContain("/other");
	});

	it("returns null on q, on end of input, and when there is nothing to resume", async () => {
		await expect(selectSession(current, all, script(["q"]))).resolves.toBeNull();
		await expect(selectSession(current, all, script([undefined]))).resolves.toBeNull();
		await expect(
			selectSession(
				async () => [],
				async () => [],
				script([]),
			),
		).resolves.toBeNull();
	});

	it("asks before resuming a session another process has open", async () => {
		livePid.mockReturnValue(42);
		const io = script(["1", "2"]);
		await expect(selectSession(current, all, io)).resolves.toBe("/s/a.jsonl");
		expect(io.out.join("\n")).toContain("pid 42");
	});

	it("goes back to the list when the live session is declined", async () => {
		livePid.mockReturnValueOnce(42).mockReturnValue(undefined);
		await expect(selectSession(current, all, script(["1", "1", "2"]))).resolves.toBe("/s/b.jsonl");
	});
});
