import type * as ChildProcess from "node:child_process";
import type * as Fs from "node:fs";
import { describe, expect, it, vi } from "vitest";

/** A host without /bin/bash but with bash on PATH (NixOS, Termux), where finding it costs a blocking `which`: both boundaries are recorded, not run. */
const seen = vi.hoisted(() => ({ which: 0 }));
vi.mock("node:fs", async (original) => {
	const real = await original<typeof Fs>();
	const accessSync = ((file: Fs.PathLike, mode?: number) => {
		if (file === "/bin/bash") throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
		return real.accessSync(file, mode);
	}) as typeof real.accessSync;
	return { ...real, default: { ...real, accessSync }, accessSync };
});
vi.mock("node:child_process", async (original) => {
	const real = await original<typeof ChildProcess>();
	const spawnSync = ((command: string, ...rest: unknown[]) => {
		if (command === "which" || command === "where") {
			seen.which++;
			return { status: 0, stdout: "/run/current-system/sw/bin/bash\n", stderr: "", pid: 0, output: [], signal: null };
		}
		return (real.spawnSync as (...args: unknown[]) => unknown)(command, ...rest);
	}) as typeof real.spawnSync;
	return { ...real, default: { ...real, spawnSync }, spawnSync };
});

const { getShellConfig } = await import("../../src/utils/shell.ts");

describe.skipIf(process.platform === "win32")("getShellConfig without /bin/bash", () => {
	it("looks bash up once, not on every bash call", () => {
		const first = getShellConfig();
		for (let n = 0; n < 20; n++) expect(getShellConfig()).toEqual(first);
		expect(seen.which).toBe(1);
	});
});
