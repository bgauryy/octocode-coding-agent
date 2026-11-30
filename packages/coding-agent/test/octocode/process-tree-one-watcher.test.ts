import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { processAlive } from "../../src/octocode/shared/process.ts";
import { tmp } from "./helpers.ts";

const posix = process.platform !== "win32";
const treeModule = fileURLToPath(new URL("../../src/utils/process-tree.ts", import.meta.url));
const TREES = 3;

async function until(done: () => boolean, ms: number): Promise<boolean> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (done()) return true;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	return done();
}

/** The processes whose parent is `pid`, from one `ps`. */
function childrenOf(pid: number): number[] {
	const table = execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" });
	return table
		.split("\n")
		.map((line) => line.trim().split(/\s+/).map(Number))
		.filter(([, ppid]) => ppid === pid)
		.map(([child]) => child);
}

describe.skipIf(!posix)("watching several process trees", () => {
	it("uses one watcher that starts nothing while the parent lives, and ends every tree once the parent is killed", async () => {
		const dir = tmp("octocode-reap-many-");
		const report = path.join(dir, "pids.json");
		const stubborn = path.join(dir, "stubborn.js");
		fs.writeFileSync(stubborn, 'process.on("SIGTERM",()=>{});process.on("SIGHUP",()=>{});setInterval(()=>{},1000);\n');
		const parent = path.join(dir, "parent.ts");
		fs.writeFileSync(
			parent,
			`import { spawn } from "node:child_process";
import fs from "node:fs";
import { reapWithParent } from ${JSON.stringify(treeModule)};
const clis = [];
const watchers = [];
for (let i = 0; i < ${TREES}; i++) {
	const cli = spawn(process.execPath, [${JSON.stringify(stubborn)}], { stdio: "ignore", detached: true });
	clis.push(cli.pid);
	watchers.push(reapWithParent(cli.pid));
}
fs.writeFileSync(${JSON.stringify(`${report}.tmp`)}, JSON.stringify({ clis, watchers }));
fs.renameSync(${JSON.stringify(`${report}.tmp`)}, ${JSON.stringify(report)});
setInterval(() => {}, 1000);
`,
		);
		const host = spawn(process.execPath, [parent], { stdio: "ignore" });
		const { clis, watchers } = await (async () => {
			expect(await until(() => fs.existsSync(report), 10_000)).toBe(true);
			return JSON.parse(fs.readFileSync(report, "utf8")) as { clis: number[]; watchers: number[] };
		})();
		try {
			expect(clis.every(processAlive)).toBe(true);
			// One watcher for every tree, not one per tree.
			expect(new Set(watchers).size).toBe(1);
			// It waits on its input: no `ps`, no `sleep`, while the parent lives.
			const samples: number[][] = [];
			for (let i = 0; i < 20; i++) {
				samples.push(childrenOf(watchers[0]));
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
			expect(samples.flat()).toEqual([]);
			host.kill("SIGKILL");
			expect(await until(() => clis.every((pid) => !processAlive(pid)), 8000)).toBe(true);
			expect(await until(() => !processAlive(watchers[0]), 4000)).toBe(true);
		} finally {
			host.kill("SIGKILL");
			for (const pid of [...clis, ...watchers]) {
				try {
					process.kill(pid, "SIGKILL");
				} catch {
					// Already gone.
				}
			}
		}
	}, 30_000);
});
