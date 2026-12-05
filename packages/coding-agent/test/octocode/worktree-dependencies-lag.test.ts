import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { linkDependencies } from "../../src/octocode/worktrees/dependencies.ts";
import { tmp } from "./helpers.ts";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** The longest gap between two ticks of a 1 ms timer while `work` runs: how long the event loop was held. */
async function longestStall(work: () => Promise<unknown>): Promise<number> {
	let last = performance.now();
	let worst = 0;
	const timer = setInterval(() => {
		const now = performance.now();
		worst = Math.max(worst, now - last);
		last = now;
	}, 1);
	try {
		await work();
	} finally {
		clearInterval(timer);
	}
	return worst;
}

describe("linking dependencies into a worktree", () => {
	it("leaves the event loop free while it mirrors a large node_modules", async () => {
		const source = fs.realpathSync(tmp("octocode-deps-lag-"));
		git(source, "init", "-q", "-b", "main");
		git(source, "config", "user.name", "Test");
		git(source, "config", "user.email", "test@example.com");
		fs.writeFileSync(path.join(source, ".gitignore"), "node_modules\n");
		git(source, "add", "-A");
		git(source, "commit", "-q", "-m", "init");
		const bin = path.join(source, "node_modules/.bin");
		fs.mkdirSync(bin, { recursive: true });
		fs.writeFileSync(path.join(source, "node_modules/tool.js"), "1\n");
		for (let i = 0; i < 30_000; i++) fs.symlinkSync("../tool.js", path.join(bin, `b${i}`));
		const destination = fs.realpathSync(tmp("octocode-deps-lag-dest-"));
		fs.mkdirSync(path.join(destination, "node_modules"), { recursive: true });
		fs.rmSync(path.join(destination, "node_modules"), { recursive: true });
		fs.copyFileSync(path.join(source, ".gitignore"), path.join(destination, ".gitignore"));
		git(destination, "init", "-q", "-b", "main");

		const stall = await longestStall(() => linkDependencies(source, destination));
		expect(fs.readdirSync(path.join(destination, "node_modules/.bin")).length).toBe(30_000);
		expect(stall).toBeLessThan(100);
	}, 60_000);
});
