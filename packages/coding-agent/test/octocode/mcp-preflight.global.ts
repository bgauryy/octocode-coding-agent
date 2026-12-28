import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { resolveOctocodeCli } from "../../src/octocode/cli/resolve.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Probe the same launcher as the agent, even if package exports hide its manifest. */
export default async function probeOctocodeMcp(): Promise<void> {
	const entry = resolveOctocodeCli()?.bin;
	if (!entry) return;
	const home = mkdtempSync(join(tmpdir(), "octocode-mcp-preflight-"));
	try {
		const failure = await initializeFailure(entry, home);
		if (failure)
			console.warn(
				[
					"",
					"┌─ Octocode MCP server preflight failed ─────────────────────────────────",
					`│ ${entry}`,
					`│ ${failure.slice(0, 400)}`,
					"│ The native MCP and skill integration tests that start this server will fail.",
					"│ Check the installed @octocodeai/octocode-mcp launcher and its native binary.",
					"└────────────────────────────────────────────────────────────────────────",
					"",
				].join("\n"),
			);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
}

/** Undefined when the server answers `initialize`; otherwise the reason it gave, or a timeout. */
function initializeFailure(entry: string, home: string): Promise<string | undefined> {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, [entry], {
			cwd: home,
			env: { ...process.env, HOME: home, WORKSPACE_ROOT: home },
			stdio: ["pipe", "pipe", "pipe"],
		});
		let output = "";
		let finished = false;
		const done = (failure: string | undefined) => {
			if (finished) return;
			finished = true;
			clearTimeout(timer);
			if (child.exitCode !== null || child.signalCode !== null || !child.pid) return resolve(failure);
			child.stdin.end();
			const stop = setTimeout(() => child.kill("SIGKILL"), 2000);
			child.once("exit", () => {
				clearTimeout(stop);
				resolve(failure);
			});
		};
		const timer = setTimeout(() => done("no response to initialize within 20 s"), 20_000);
		const read = (chunk: Buffer) => {
			output += String(chunk);
			if (/"result"\s*:/.test(output)) done(undefined);
			else if (/initialization failed|Contract drift|Error:/i.test(output))
				done(output.trim().split("\n")[0] ?? output);
		};
		child.stdin.on("error", (error) => done(error.message));
		child.stdout.on("data", read);
		child.stderr.on("data", read);
		child.on("error", (error) => done(error.message));
		child.on("exit", (code) =>
			done(code === 0 ? "exited before answering" : `exited with code ${code}: ${output.trim().slice(0, 300)}`),
		);
		child.stdin.write(
			`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "preflight", version: "1" } } })}\n`,
		);
	});
}
