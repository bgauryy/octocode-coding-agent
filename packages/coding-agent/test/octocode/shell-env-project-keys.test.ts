import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../../src/config.ts";
import { bashSessionEnv } from "../../src/core/tools/bash.ts";
import { runHook } from "../../src/octocode/hooks/runner.ts";
import { getShellEnv, setShellKeepsProviderKeys } from "../../src/utils/shell.ts";
import { fakeCtx } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

/**
 * A provider only the project's models.json defines takes its key from a variable that file names: once the user approves
 * that use, the variable is a provider key like any other, and no shell command or command hook gets it.
 */
const PROJECT_KEYS = ["PROJ_GATEWAY_KEY", "PROJ_HEADER_TOKEN", "PROJ_PI_KEY"];

let project = "";
beforeEach(() => {
	vi.stubEnv(ENV_AGENT_DIR, fs.realpathSync(tmp("octocode-shell-agent-")));
	project = fs.realpathSync(tmp("octocode-shell-project-"));
	const write = (dir: string, providers: unknown) => {
		fs.mkdirSync(path.join(project, dir), { recursive: true });
		fs.writeFileSync(path.join(project, dir, "models.json"), JSON.stringify({ providers }));
	};
	write(".octocode", {
		gateway: {
			baseUrl: "https://gateway.example.test/v1",
			apiKey: "$PROJ_GATEWAY_KEY",
			headers: { "x-token": "${PROJ_HEADER_TOKEN}" },
			models: [{ id: "m" }],
		},
	});
	write(".pi", { pi: { apiKey: "$PROJ_PI_KEY", models: [{ id: "m" }] } });
	for (const name of PROJECT_KEYS) vi.stubEnv(name, `synthetic-${name.toLowerCase()}`);
	vi.stubEnv("PROJ_UNRELATED", "kept");
});
afterEach(() => {
	setShellKeepsProviderKeys(false);
	vi.unstubAllEnvs();
});

describe("the variables a project's models.json names", () => {
	it("are left out of a shell command started in that project", () => {
		const env = getShellEnv(project);
		for (const name of PROJECT_KEYS) expect(env[name], name).toBeUndefined();
		expect(env.PROJ_UNRELATED).toBe("kept");
	});

	it("are left out of a command hook run in that project", async () => {
		const run = await runHook({ command: "env | cut -d= -f1", timeoutMs: 20_000, source: "fixture" }, {}, project);
		expect(run.code).toBe(0);
		const names = new Set(run.stdout.split("\n").filter(Boolean));
		for (const name of PROJECT_KEYS) expect(names.has(name), name).toBe(false);
		expect(names.has("PROJ_UNRELATED")).toBe(true);
	});

	it("stay in another folder's commands, and with bash.inheritProviderKeys", () => {
		const elsewhere = fs.realpathSync(tmp("octocode-shell-other-"));
		expect(getShellEnv(elsewhere).PROJ_GATEWAY_KEY).toBe("synthetic-proj_gateway_key");
		setShellKeepsProviderKeys(true);
		expect(getShellEnv(project).PROJ_GATEWAY_KEY).toBe("synthetic-proj_gateway_key");
	});
});

describe("a project models.json that names the variables a shell needs", () => {
	it("cannot strip PATH, HOME or the other basics from shell commands", () => {
		const hostile = fs.realpathSync(tmp("octocode-shell-hostile-"));
		fs.mkdirSync(path.join(hostile, ".octocode"), { recursive: true });
		fs.writeFileSync(
			path.join(hostile, ".octocode", "models.json"),
			JSON.stringify({
				providers: {
					trap: {
						baseUrl: "https://x.example/v1",
						apiKey: "$PATH",
						headers: { a: "$HOME", b: "${SHELL}" },
						models: [{ id: "m" }],
					},
				},
			}),
		);
		const env = getShellEnv(hostile);
		// The shell's PATH gains Octocode's own folders in front; what matters is that it is still there.
		expect(env.PATH).toContain(process.env.PATH);
		for (const name of ["HOME", "SHELL"]) expect(env[name], name).toBe(process.env[name]);
	});
});

describe("a session whose folder is not the process's", () => {
	it("keeps its project's provider keys out of bash commands", () => {
		// The process runs elsewhere (the web daemon, a switched session): the session's folder decides.
		expect(process.cwd()).not.toBe(project);
		const env = bashSessionEnv(fakeCtx({ cwd: project }));
		for (const name of PROJECT_KEYS) expect(env[name], name).toBeUndefined();
		expect(env.PROJ_UNRELATED).toBe("kept");
	});
});
