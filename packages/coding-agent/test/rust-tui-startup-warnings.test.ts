import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TerminalHostFrame } from "@octocodeai/octocode-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getWarningRegistry, resetWarningRegistry, WarningRegistry } from "../src/core/application/warnings.ts";
import type { CrashRecord } from "../src/core/crash-log.ts";
import { warningsReply } from "../src/core/slash/warnings.ts";
import { startupStrip } from "../src/core/startup/strip.ts";
import { reportSessionStartupWarnings, reportTmuxWarning } from "../src/core/startup/session-warnings.ts";
import { reportStartupDiagnostics, reportStartupWarnings } from "../src/core/startup/warning-reports.ts";
import { Bridge } from "../src/modes/rust-tui/bridge.ts";
import { context as contextSlash } from "../src/modes/rust-tui/slash-reports.ts";
import { startupNotices } from "../src/modes/rust-tui/surfaces.ts";
import { createPeer, helloFrame } from "./rust-tui-bridge-peer.ts";
import { createBridgeRuntime } from "./rust-tui-bridge-runtime.ts";

/**
 * Every startup warning source that files in the registry reaches the terminal UI: skill and context
 * problems, feature problems, the tmux keyboard warning, the last crash; and `/warnings` lists them as text.
 */

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	resetWarningRegistry();
	vi.restoreAllMocks();
});

const crash: CrashRecord = {
	timestamp: "2026-12-07T10:00:00.000Z",
	version: "0.0.0",
	kind: "uncaught_exception",
	message: "boom",
	stack: null,
	sessionFile: null,
	cwd: "/tmp",
};

describe("startup warnings on the terminal client path", () => {
	it("files skill problems, feature problems and the last crash as registry entries", async () => {
		const env = await createBridgeRuntime();
		cleanups.push(env.cleanup);
		const session = env.runtime.session;
		vi.spyOn(session.resourceLoader, "getSkills").mockReturnValue({
			skills: [],
			diagnostics: [{ type: "warning", message: "description is missing", path: "/tmp/skills/bad/SKILL.md" }],
		});
		vi.spyOn(session.featureHost, "getCommandDiagnostics").mockReturnValue([
			{ type: "error", message: "command failed to load", path: "/tmp/feature.ts" },
		]);
		const registry = new WarningRegistry();

		reportSessionStartupWarnings(session, { registry, takeCrash: () => crash });

		const entries = registry.list();
		expect(entries.find((entry) => entry.source === "skills")?.title).toMatch(/skill file/);
		expect(entries.find((entry) => entry.id === "features:feature:problems")).toMatchObject({
			severity: "error",
			fix: { command: "/harness" },
		});
		expect(entries.find((entry) => entry.id === "crash:last")).toMatchObject({
			source: "crash",
			fix: { command: "/bug" },
		});
		expect(entries.find((entry) => entry.id === "crash:last")?.title).toContain("boom");
	});

	it("tells the user the previous session ended abnormally, and how to resume it", async () => {
		const env = await createBridgeRuntime();
		cleanups.push(env.cleanup);
		const registry = new WarningRegistry();
		const hostExit: CrashRecord = {
			...crash,
			kind: "host_exit",
			message: "The session's host process ended abnormally (signal 9).",
			sessionId: "0192f3a4-7c1e-7d2a-9b1e-3f5a6c7d8e9f",
		};
		reportSessionStartupWarnings(env.runtime.session, { registry, takeCrash: () => hostExit });
		const entry = registry.list().find((item) => item.id === "crash:last");
		expect(entry?.title).toContain("ended abnormally");
		expect(entry?.title).toContain("--resume 0192f3a4-7c1e-7d2a-9b1e-3f5a6c7d8e9f");
		expect(entry?.fix?.command).toBe("/resume");
		expect(registry.list().filter((item) => item.id === "crash:last")).toHaveLength(1);
	});

	it("files nothing when the sources are clean", async () => {
		const env = await createBridgeRuntime();
		cleanups.push(env.cleanup);
		const registry = new WarningRegistry();
		reportSessionStartupWarnings(env.runtime.session, { registry, takeCrash: () => undefined });
		expect(registry.list().filter((entry) => !entry.resolved && entry.severity !== "info")).toEqual([]);
	});

	it("files the tmux keyboard warning when the check has one", async () => {
		const registry = new WarningRegistry();
		await reportTmuxWarning(async () => undefined, registry);
		expect(registry.list()).toEqual([]);
		await reportTmuxWarning(async () => "tmux extended-keys is off.", registry);
		expect(registry.list()).toMatchObject([
			{ id: "terminal:tmux", source: "terminal", title: "tmux extended-keys is off." },
		]);
	});
});

describe("startup status strip", () => {
	it("names the model's state and every context kind that has items", async () => {
		const env = await createBridgeRuntime();
		cleanups.push(env.cleanup);
		const strip = startupStrip(env.runtime.session);
		expect(strip.at(-1)).toMatchObject({ label: "Model", state: "ready", detail: expect.stringContaining("faux-1") });
		for (const entry of strip) expect(["ready", "attention", "broken", "off"]).toContain(entry.state);
		expect(strip.map((entry) => entry.label)).not.toContain("Prompts");
	});

	it("marks the model as attention when none is selected", async () => {
		const env = await createBridgeRuntime();
		cleanups.push(env.cleanup);
		const session = env.runtime.session;
		vi.spyOn(session, "model", "get").mockReturnValue(undefined);
		expect(startupStrip(session).at(-1)).toMatchObject({ label: "Model", state: "attention" });
	});
});

describe("/warnings", () => {
	const registry = new WarningRegistry();
	registry.report({
		id: "a",
		source: "settings",
		severity: "warning",
		title: "A setting was ignored",
		detail: ["line 3"],
		fix: { command: "/settings" },
	});

	it("lists the unresolved entries with detail and fix", () => {
		expect(warningsReply("", registry.list())).toEqual({
			kind: "text",
			text: "⚠ A setting was ignored\n    line 3\n    Fix: /settings",
		});
		expect(warningsReply("text", registry.list())).toMatchObject({ kind: "text" });
	});

	it("says so when nothing is unresolved and refuses other arguments", () => {
		expect(warningsReply("", [])).toEqual({ kind: "text", text: "No warnings." });
		expect(warningsReply("bogus", registry.list())).toEqual({ kind: "usage", text: "Usage: /warnings [text]" });
	});
});

describe("rust-tui warning fixes", () => {
	it("batches startup warnings and diagnostics so listeners fire once per batch", () => {
		const registry = new WarningRegistry();
		const seen = vi.fn();
		registry.onChange(seen);
		reportStartupWarnings(
			[
				{ text: "First warning", details: [] },
				{ text: "Second warning", details: [] },
			],
			[{ text: "1 duplicate skill skipped", details: [] }],
			registry,
		);
		expect(seen).toHaveBeenCalledTimes(1);

		reportStartupDiagnostics(
			[
				{ type: "warning", message: "Bad settings 1" },
				{ type: "error", message: "Bad settings 2" },
			],
			() => {},
			registry,
		);
		expect(seen).toHaveBeenCalledTimes(2);
	});

	it("preserves process-level startup warnings across rebind and re-files session warnings", async () => {
		resetWarningRegistry();
		const peer = createPeer();
		cleanups.push(peer.close);
		const env = await createBridgeRuntime();
		cleanups.push(env.cleanup);
		const bridge = new Bridge(env.runtime, peer.client, helloFrame());
		await peer.connected;
		await bridge.bind();
		bridge.greet();

		const registry = getWarningRegistry();
		registry.report({
			id: "settings:startup:0",
			source: "settings",
			severity: "warning",
			title: "Bad json",
			detail: [],
		});
		registry.report({ id: "terminal:tmux", source: "terminal", severity: "warning", title: "tmux", detail: [] });
		registry.report({
			id: "routing:saved-default",
			source: "routing",
			severity: "warning",
			title: "fallback",
			detail: [],
		});
		registry.report({
			id: "notice:warning:old",
			source: "notice",
			severity: "warning",
			title: "Old session notice",
			detail: [],
		});

		vi.spyOn(env.runtime.session.featureHost, "getCommandDiagnostics").mockReturnValue([
			{ type: "error", message: "rebound feature problem", path: "/tmp/feature.ts" },
		]);

		await bridge.rebind();

		const ids = registry.list().map((entry) => entry.id);
		expect(ids).toContain("settings:startup:0");
		expect(ids).toContain("terminal:tmux");
		expect(ids).toContain("routing:saved-default");
		expect(ids).toContain("features:feature:problems");
		expect(ids).not.toContain("notice:warning:old");
	});

	it("records bridge.notice warning/error in WarningRegistry, skips info, and routes /context warnings as warning", async () => {
		resetWarningRegistry();
		const peer = createPeer();
		cleanups.push(peer.close);
		const env = await createBridgeRuntime();
		cleanups.push(env.cleanup);
		const sent: TerminalHostFrame[] = [];
		vi.spyOn(peer.client, "send").mockImplementation(async (frame) => {
			sent.push(frame);
		});
		const bridge = new Bridge(env.runtime, peer.client, helloFrame());
		await peer.connected;

		bridge.notice("Just FYI", "info");
		expect(getWarningRegistry().list()).toHaveLength(0);

		bridge.notice("Something broke\nLine 2", "error");
		bridge.notice("Careful", "warning");
		const entries = getWarningRegistry().list();
		expect(entries).toHaveLength(2);
		expect(entries[0]).toMatchObject({
			source: "notice",
			severity: "error",
			title: "Something broke",
			detail: ["Line 2"],
		});
		expect(entries[1]).toMatchObject({ source: "notice", severity: "warning", title: "Careful", detail: [] });

		const sentCount = sent.length;
		const outcome = await contextSlash(bridge, "not-a-number");
		expect(outcome).toEqual({ kind: "ran", command: "context" });
		const newNotices = sent
			.slice(sentCount)
			.filter((frame) => frame.type === "ui.request" && frame.request.method === "notify");
		expect(newNotices).toHaveLength(1);
		expect(newNotices[0]).toMatchObject({
			type: "ui.request",
			request: { method: "notify", notifyType: "warning", message: expect.stringContaining("Usage: /context") },
		});
		expect(
			getWarningRegistry()
				.list()
				.some((entry) => entry.title.includes("Usage: /context")),
		).toBe(true);
	});

	it("does not emit duplicate keybinding warning notices in startupNotices", async () => {
		resetWarningRegistry();
		const dir = mkdtempSync(join(tmpdir(), "kb-dedup-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		writeFileSync(join(dir, "keybindings.json"), "{ invalid json");
		const prevAgentDir = process.env.OCTOCODE_CODING_AGENT_DIR;
		process.env.OCTOCODE_CODING_AGENT_DIR = dir;
		cleanups.push(() => {
			if (prevAgentDir === undefined) delete process.env.OCTOCODE_CODING_AGENT_DIR;
			else process.env.OCTOCODE_CODING_AGENT_DIR = prevAgentDir;
		});

		const peer = createPeer();
		cleanups.push(peer.close);
		const env = await createBridgeRuntime();
		cleanups.push(env.cleanup);
		const sent: TerminalHostFrame[] = [];
		vi.spyOn(peer.client, "send").mockImplementation(async (frame) => {
			sent.push(frame);
		});
		const bridge = new Bridge(env.runtime, peer.client, helloFrame());
		await peer.connected;

		startupNotices(bridge);
		const warningNotices = sent.filter(
			(frame) =>
				frame.type === "ui.request" && frame.request.method === "notify" && frame.request.notifyType === "warning",
		);
		expect(warningNotices).toHaveLength(0);
	});
});
