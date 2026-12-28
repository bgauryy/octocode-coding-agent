import type * as Fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearShellConfigs, getShellConfig } from "../src/utils/shell.ts";

vi.mock("node:fs", async (importOriginal) => ({
	...(await importOriginal<typeof Fs>()),
	accessSync: () => {},
}));

const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;

beforeEach(() => {
	// Each case stubs a different filesystem under the same environment: resolve afresh.
	clearShellConfigs();
	Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
});

afterEach(() => {
	Object.defineProperty(process, "platform", platformDescriptor);
	vi.unstubAllEnvs();
});

describe("Windows Bash selection", () => {
	it.each([
		["D:\\WinNT\\", "d:/WINNT/System32/BASH.EXE", true],
		["D:\\WinNT", "D:\\WinNT\\Sysnative\\bash.exe", true],
		[undefined, "E:\\Windows\\System32\\bash.exe", true],
		["D:\\WinNT", "D:\\Git\\bin\\bash.exe", false],
		["D:\\WinNT", "E:\\Windows\\System32\\bash.exe", false],
		["WinNT", "C:\\Windows\\System32\\bash.exe", false],
	] as const)("resolves %j / %j with unsupported launcher=%j", (systemRoot, shell, unsupported) => {
		vi.stubEnv("SystemRoot", systemRoot);

		if (unsupported) expect(() => getShellConfig(shell)).toThrow(/launcher is unsupported/);
		else expect(getShellConfig(shell)).toEqual({ shell, args: ["-c"] });
	});
});
