import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeSharedAgentDb } from "../../db/src/api.ts";
import { createCommandSettingsManager } from "../src/package-manager-cli/settings.ts";
import { resolveFolderTrust } from "../src/octocode/trust/resolve.ts";
import { sharedAgentDb } from "../src/storage/database.ts";

let home: string;
let saved: string | undefined;
beforeEach(() => {
	saved = process.env.OCTOCODE_HOME;
	home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pm-trust-")));
	process.env.OCTOCODE_HOME = home;
});
afterEach(() => {
	vi.restoreAllMocks();
	closeSharedAgentDb();
	if (saved === undefined) delete process.env.OCTOCODE_HOME;
	else process.env.OCTOCODE_HOME = saved;
	fs.rmSync(home, { recursive: true, force: true });
});

describe("--trust on a package or config command", () => {
	it("records the grant after another process's 800 ms lock frees instead of warning", async () => {
		const cwd = path.join(home, "project");
		fs.mkdirSync(cwd);
		const agent = sharedAgentDb();
		const holder = spawn(
			process.execPath,
			[
				"-e",
				`const { DatabaseSync } = require("node:sqlite");
				 const db = new DatabaseSync(${JSON.stringify(agent.file)});
				 db.exec("PRAGMA journal_mode=WAL; BEGIN IMMEDIATE"); process.stdout.write("held\\n");
				 setTimeout(() => db.exec("COMMIT"), 800);`,
			],
			{ stdio: ["ignore", "pipe", "inherit"] },
		);
		try {
			await new Promise<void>((resolve) => holder.stdout.once("data", () => resolve()));
			const { projectTrustWarnings } = await createCommandSettingsManager({
				cwd,
				agentDir: path.join(home, "agent"),
				trust: true,
			});
			expect(projectTrustWarnings).toEqual([]);
			expect(resolveFolderTrust(cwd).state).toBe("trusted");
		} finally {
			if (holder.exitCode === null) holder.kill();
		}
	});
});
