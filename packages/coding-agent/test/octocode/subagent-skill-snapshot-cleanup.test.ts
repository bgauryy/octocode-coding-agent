import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type * as RoleModule from "../../src/octocode/native/prompts/role.ts";
import { writeRolePrompt } from "../../src/octocode/native/prompts/role.ts";
import { runSubagent } from "../../src/octocode/subagents/process.ts";
import { tmp } from "./helpers.ts";
import { subagentProcessEnv } from "../../src/octocode/subagents/process/env.ts";
vi.mock("../../src/octocode/native/prompts/role.ts", async (original) => ({
	...(await original<typeof RoleModule>()),
	writeRolePrompt: vi.fn(),
}));
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});
const empty = { version: 1 as const, resources: [], explicitSkills: [] };
it("cleans snapshot when later role preparation throws", async () => {
	const scratch = tmp();
	const error = new Error("role failed");
	vi.mocked(writeRolePrompt).mockImplementation(() => {
		expect(fs.readdirSync(scratch).some((name) => name.startsWith("skills-"))).toBe(true);
		throw error;
	});
	await expect(
		runSubagent({
			task: "task",
			args: [],
			cwd: scratch,
			profile: { prompt: "role" } as never,
			identity: { id: "cleanup", scratch, skillResources: empty },
			onProgress: () => {},
		}),
	).rejects.toBe(error);
	expect(fs.readdirSync(scratch)).toEqual([]);
});
it.each(["skills", "mcp-servers"])(
	"cleans a partially written %s handoff and preserves its write error",
	async (prefix) => {
		const scratch = tmp();
		const error = new Error("write failed");
		const open = fs.promises.open.bind(fs.promises);
		let partial: string | undefined;
		vi.spyOn(fs.promises, "open").mockImplementation(async (...args: Parameters<typeof fs.promises.open>) => {
			const handle = await open(...args);
			if (typeof args[0] === "string" && path.basename(args[0]).startsWith(prefix + "-")) {
				partial = args[0];
				const write = handle.writeFile.bind(handle);
				vi.spyOn(handle, "writeFile").mockImplementation(async () => {
					await write("partial");
					throw error;
				});
			}
			return handle;
		});
		await expect(
			runSubagent({
				task: "task",
				args: [],
				cwd: scratch,
				identity: { id: "cleanup", scratch, skillResources: empty, mcpServers: { fixture: { command: "echo" } } },
				onProgress: () => {},
			}),
		).rejects.toBe(error);
		expect(partial).toBeDefined();
		expect(fs.existsSync(partial!)).toBe(false);
		expect(fs.readdirSync(scratch)).toEqual([]);
	},
);
it("does not allocate a snapshot for a pre-cancelled child and clears inherited transport", async () => {
	const scratch = tmp();
	await expect(
		runSubagent({
			task: "task",
			args: [],
			cwd: scratch,
			identity: { id: "cleanup", scratch, skillResources: empty },
			signal: AbortSignal.abort(),
			onProgress: () => {},
		}),
	).rejects.toThrow("cancelled");
	expect(fs.readdirSync(scratch)).toEqual([]);
	expect(
		subagentProcessEnv(undefined, { OCTOCODE_SKILL_SNAPSHOT_FILE: path.join(scratch, "stale") }, { id: "cleanup" }),
	).not.toHaveProperty("OCTOCODE_SKILL_SNAPSHOT_FILE");
});
