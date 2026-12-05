import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { processAlive } from "../../src/octocode/shared/process.ts";
import { tmp } from "./helpers.ts";

const posix = process.platform !== "win32";
const src = (rel: string): string => fileURLToPath(new URL(`../../src/${rel}`, import.meta.url));

async function until(done: () => boolean, ms: number): Promise<boolean> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (done()) return true;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	return done();
}

/** Runs `body` in a host that is then SIGKILLed; returns the pid the body published once it ran. */
async function killedHostLeaves(body: string): Promise<number> {
	const dir = tmp("octocode-fg-reap-");
	const report = path.join(dir, "pid");
	const host = path.join(dir, "host.ts");
	fs.writeFileSync(
		host,
		`import fs from "node:fs";
${body}
setInterval(() => {}, 1000);
`,
	);
	const child = spawn(process.execPath, [host], { stdio: "ignore", env: { ...process.env, REPORT: report } });
	expect(await until(() => fs.existsSync(report), 15_000)).toBe(true);
	const pid = Number(fs.readFileSync(report, "utf8"));
	try {
		expect(processAlive(pid)).toBe(true);
		child.kill("SIGKILL");
		expect(await until(() => !processAlive(pid), 15_000)).toBe(true);
	} finally {
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			// Already gone.
		}
	}
	return pid;
}

describe.skipIf(!posix)("foreground children die with a SIGKILLed host", () => {
	it("a foreground bash command", async () => {
		await killedHostLeaves(`import { createLocalBashOperations } from ${JSON.stringify(src("core/tools/bash/local-operations.ts"))};
void createLocalBashOperations({ unsandboxed: true }).exec("echo $$ > $REPORT.tmp; mv $REPORT.tmp $REPORT; exec sleep 300", process.cwd(), { onData() {} });`);
	}, 40_000);

	it("an exec'd command", async () => {
		await killedHostLeaves(`import { execCommand } from ${JSON.stringify(src("core/exec.ts"))};
void execCommand("sh", ["-c", "echo $$ > $REPORT.tmp; mv $REPORT.tmp $REPORT; exec sleep 300"], process.cwd());`);
	}, 40_000);

	it("a tracked process-child subagent group", async () => {
		await killedHostLeaves(`import { spawn } from "node:child_process";
import { trackDetachedChildPid } from ${JSON.stringify(src("utils/shell.ts"))};
const child = spawn("sh", ["-c", "echo $$ > $REPORT.tmp; mv $REPORT.tmp $REPORT; exec sleep 300"], { detached: true, stdio: "ignore" });
trackDetachedChildPid(child.pid!, { graceful: true });`);
	}, 40_000);

	it("a bash group of a process-child subagent, whose own process the host's watcher ends", async () => {
		const dir = tmp("octocode-sub-reap-");
		const child = path.join(dir, "subagent.ts");
		fs.writeFileSync(
			child,
			`import { createLocalBashOperations } from ${JSON.stringify(src("core/tools/bash/local-operations.ts"))};
void createLocalBashOperations({ unsandboxed: true }).exec("echo $$ > $REPORT.tmp; mv $REPORT.tmp $REPORT; exec sleep 300", process.cwd(), { onData() {} });
setInterval(() => {}, 1000);
`,
		);
		await killedHostLeaves(`import { spawn } from "node:child_process";
import { trackDetachedChildPid } from ${JSON.stringify(src("utils/shell.ts"))};
const sub = spawn(process.execPath, [${JSON.stringify(child)}], { detached: true, stdio: "ignore", env: { ...process.env, OCTOCODE_SHELL_GROUPS_FILE: ${JSON.stringify(path.join(dir, "groups"))} } });
trackDetachedChildPid(sub.pid!, { graceful: true });`);
	}, 60_000);
});
