import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { processAlive } from "../../src/octocode/shared/process.ts";
import { tmp } from "./helpers.ts";

const posix = process.platform !== "win32";
const src = (rel: string): string => fileURLToPath(new URL(`../../src/${rel}`, import.meta.url));
const mcp = (rel: string): string => fileURLToPath(new URL(`../../../mcp/src/${rel}`, import.meta.url));

async function until(done: () => boolean, ms: number): Promise<boolean> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (done()) return true;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	return done();
}

describe.skipIf(!posix)("MCP stdio servers die with a SIGKILLed host", () => {
	it("no other session has to start a server first", async () => {
		const dir = tmp("octocode-mcp-reap-");
		const report = path.join(dir, "pid");
		const host = path.join(dir, "host.ts");
		fs.writeFileSync(
			host,
			`import fs from "node:fs";
import { installMcpCorePorts } from ${JSON.stringify(src("octocode/mcp-host/core.ts"))};
import { StdioTransport } from ${JSON.stringify(mcp("client/index.ts"))};
installMcpCorePorts();
const transport = new StdioTransport({ command: process.execPath, args: ["-e", "require('fs').writeFileSync(process.env.REPORT, String(process.pid));setInterval(()=>{},1000)"], env: { REPORT: ${JSON.stringify(report)} } });
await transport.start();
setInterval(() => {}, 1000);
`,
		);
		const child = spawn(process.execPath, [host], {
			stdio: "ignore",
			env: { ...process.env, OCTOCODE_HOME: dir, OCTOCODE_AGENT_DIR: dir },
		});
		let pid = 0;
		try {
			expect(await until(() => fs.existsSync(report), 20_000)).toBe(true);
			pid = Number(fs.readFileSync(report, "utf8"));
			expect(processAlive(pid)).toBe(true);
			child.kill("SIGKILL");
			expect(await until(() => !processAlive(pid), 15_000)).toBe(true);
		} finally {
			child.kill("SIGKILL");
			if (pid) {
				try {
					process.kill(-pid, "SIGKILL");
				} catch {
					// Already gone.
				}
			}
		}
	}, 40_000);
});
