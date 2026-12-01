import { afterEach, describe, expect, it, vi } from "vitest";
import { getApplicationPort, getWarningRegistry, resetWarningRegistry } from "../../src/core/application/index.ts";
import type { AgentSession } from "../../src/core/agent-session.ts";
import { warningsCommand } from "../../src/octocode/workspace/command.ts";
import { registerWebNotices } from "../../src/octocode/ui/web-notices.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";

afterEach(() => resetWarningRegistry());
const entries = () => getWarningRegistry().list();
const report = () =>
	getWarningRegistry().report({
		id: "mcp:browser",
		source: "mcp",
		severity: "warning",
		title: "MCP server browser failed",
		detail: ["exit 1"],
		fix: { command: "/mcp" },
	});

describe("/warnings", () => {
	it("opens the warnings page through the daemon and prints nothing when it opened", async () => {
		report();
		const daemon = vi.fn(async () => ({ opened: true, pid: 1 }));
		const ctx = fakeCtx({ cwd: "/tmp" });
		await warningsCommand(daemon, entries).handler("", ctx);
		expect(daemon).toHaveBeenCalledWith(ctx, "warnings");
		expect(ctx.ui.notes).toEqual([]);
	});

	it("prints the list when only the address was given", async () => {
		report();
		const ctx = fakeCtx({ cwd: "/tmp" });
		await warningsCommand(async () => ({ opened: false, pid: 1 }), entries).handler("", ctx);
		expect(ctx.ui.notes.at(-1)?.message).toBe("⚠ MCP server browser failed\n    exit 1\n    Fix: /mcp");
	});

	it("prints the list when the daemon cannot open", async () => {
		report();
		const ctx = fakeCtx({ cwd: "/tmp" });
		await warningsCommand(async () => {
			throw new Error("no daemon");
		}, entries).handler("", ctx);
		expect(ctx.ui.notes.map((note) => note.message)).toEqual([
			expect.stringContaining("no daemon"),
			expect.stringContaining("MCP server browser failed"),
		]);
	});

	it("says so, without opening, when nothing is unresolved, and rejects unknown arguments", async () => {
		const daemon = vi.fn();
		const ctx = fakeCtx({ cwd: "/tmp" });
		await warningsCommand(daemon, entries).handler("", ctx);
		await warningsCommand(daemon, entries).handler("nope", ctx);
		expect(daemon).not.toHaveBeenCalled();
		expect(ctx.ui.notes.map((note) => note.message)).toEqual(["No warnings.", "Usage: /warnings [text]"]);
	});
});

describe("warning notices", () => {
	it("records a warning or error ui_notice in the registry, counts a repeat, ignores info, with no port open", async () => {
		const fake = fakeHost();
		registerWebNotices(fake.api);
		const ctx = fakeCtx({ cwd: "/x" });
		await fake.emit("ui_notice", { message: "Bad hook\nline two", level: "warning" }, ctx);
		await fake.emit("ui_notice", { message: "Bad hook\nline two", level: "warning" }, ctx);
		await fake.emit("ui_notice", { message: "Saved", level: "info" }, ctx);
		expect(entries()).toEqual([
			expect.objectContaining({
				source: "notice",
				severity: "warning",
				title: "Bad hook",
				detail: ["line two"],
				count: 2,
			}),
		]);
	});

	it("tells a port's views when the registry changes", () => {
		const session = {
			sessionId: "session-warn",
			messages: [],
			isStreaming: false,
			subscribe: () => () => undefined,
		} as unknown as AgentSession;
		const service = getApplicationPort(session);
		try {
			report();
			const ping = service.getSnapshot().activities?.find((activity) => activity.id === "warnings");
			expect(ping?.data).toEqual({ revision: 1 });
			expect(service.readWarnings("session-warn").warnings).toHaveLength(1);
		} finally {
			service.dispose();
		}
	});
});
