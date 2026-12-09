import { afterEach, describe, expect, it } from "vitest";
import { startupScreenBinary } from "../src/cli/startup-screen.ts";

const original = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY };
const setTty = (stream: NodeJS.ReadStream | NodeJS.WriteStream, value: boolean | undefined) =>
	Object.defineProperty(stream, "isTTY", { value, configurable: true, writable: true });
const tty = (stdin: boolean, stdout: boolean) => {
	setTty(process.stdin, stdin);
	setTty(process.stdout, stdout);
};

describe("startupScreenBinary", () => {
	afterEach(() => {
		setTty(process.stdin, original.stdin);
		setTty(process.stdout, original.stdout);
	});

	const here = process.execPath;

	it("names the client when a terminal is on both ends and the binary exists", () => {
		tty(true, true);
		expect(startupScreenBinary({ OCTOCODE_RUST_TUI_BIN: here })).toBe(here);
	});

	it("asks plainly when stdout or stdin is not a terminal", () => {
		tty(true, false);
		expect(startupScreenBinary({ OCTOCODE_RUST_TUI_BIN: here })).toBeUndefined();
		tty(false, true);
		expect(startupScreenBinary({ OCTOCODE_RUST_TUI_BIN: here })).toBeUndefined();
	});

	it("asks plainly under --no-input, or when the named binary is missing", () => {
		tty(true, true);
		expect(startupScreenBinary({ OCTOCODE_RUST_TUI_BIN: here, OCTOCODE_NO_INPUT: "1" })).toBeUndefined();
		expect(startupScreenBinary({ OCTOCODE_RUST_TUI_BIN: "/no/such/octocode-tui" })).toBeUndefined();
	});
});
