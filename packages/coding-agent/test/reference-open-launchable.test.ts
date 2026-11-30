/**
 * One click on a file reference, with no IDE or GUI editor on PATH, hands the file to the system's default app. A file
 * that app would run or install (a script, an executable, an app bundle) is never handed over as is: macOS shows it as
 * text or reveals it in Finder, and other systems open its folder.
 */
import type * as ChildProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { openFileWithSystem, type OpenerHost } from "../src/modes/interactive/reference-launcher.ts";

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof ChildProcess>()),
	spawn,
}));

import { openReference } from "../src/modes/interactive/reference-opener.ts";

class FakeChild extends EventEmitter {
	unref = vi.fn();
}

beforeEach(() => {
	spawn.mockReset();
	spawn.mockImplementation(() => {
		const child = new FakeChild();
		queueMicrotask(() => child.emit("exit", 0));
		return child;
	});
});

/** No IDE and nothing on PATH: `auto` falls through to the system opener. */
function systemHost(
	platform: NodeJS.Platform,
	files: { executables?: string[]; directories?: string[] } = {},
): OpenerHost {
	return {
		env: platform === "linux" ? { DISPLAY: ":0" } : { SystemRoot: "C:\\Windows" },
		platform,
		isExecutable: (file) => files.executables?.includes(file) === true,
		isDirectory: (file) => files.directories?.includes(file) === true,
		findOnPath: () => undefined,
		readText: () => undefined,
	};
}

function ui() {
	return {
		ui: { stop: vi.fn(), start: vi.fn(), requestRender: vi.fn(), terminal: {} },
		settingsManager: { getReferenceOpener: () => "auto", getExternalEditorCommand: () => "nvim" },
		showStatus: vi.fn(),
		showError: vi.fn(),
		showWarning: vi.fn(),
	};
}

/** The program and arguments each started process got. */
const started = () => spawn.mock.calls.map((call) => [call[0], call[1]] as [string, string[]]);

describe("a click on a file the system would run", () => {
	it.each([
		["/work/setup.command", {}],
		["/work/run.sh", {}],
		["/work/tool", { executables: ["/work/tool"] }],
		["/work/x.app", { directories: ["/work/x.app"] }],
		["/work/Installer.pkg", {}],
	])("macOS never runs `open %s`", async (file, files) => {
		await openReference(ui() as never, `file://${file}`, systemHost("darwin", files));
		expect(spawn).toHaveBeenCalled();
		for (const [command, args] of started()) {
			expect(command).toBe("open");
			expect(args).toContain(file);
			expect(args.length === 1 && args[0] === file).toBe(false);
			expect(args.some((arg) => arg === "-R" || arg === "-t")).toBe(true);
		}
	});

	it.each([
		["/work/run.sh", {}],
		["/work/tool", { executables: ["/work/tool"] }],
		["/work/app.desktop", {}],
		["/work/App.AppImage", {}],
	])("Linux never runs `xdg-open %s`: it opens the folder", async (file, files) => {
		await openReference(ui() as never, `file://${file}`, systemHost("linux", files));
		expect(started()).toEqual([["xdg-open", ["/work"]]]);
	});

	it.each(["C:\\work\\setup.exe", "C:\\work\\run.bat", "C:\\work\\install.msi", "C:\\work\\x.lnk", "C:\\work\\a.js"])(
		"Windows never hands %s to the file handler: it opens the folder",
		async (file) => {
			await openFileWithSystem(file, { host: systemHost("win32"), spawn: spawn as never });
			expect(started()).toEqual([["C:\\Windows\\System32\\rundll32.exe", ["url.dll,FileProtocolHandler", "C:\\work"]]]);
		},
	);

	it("a document still opens with its default app", async () => {
		await openReference(ui() as never, "file:///work/report.pdf", systemHost("darwin"));
		await openReference(ui() as never, "file:///work/a.ts", systemHost("linux"));
		expect(started()).toEqual([
			["open", ["/work/report.pdf"]],
			["xdg-open", ["/work/a.ts"]],
		]);
	});
});
