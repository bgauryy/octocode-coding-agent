import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { AGENT_SCRATCH_ENV, READ_ONLY_ENV, SUBAGENT_ENV } from "@octocodeai/octocode-common/env";
import { renderPrompt } from "../../src/core/prompt-template.ts";
import { readOnlyRoleRefusal } from "../../src/octocode/permission/read-only-role.ts";
import { shellParserReady } from "../../src/octocode/permission/shell/mutation.ts";
import { LISTEN_EVENTS } from "../../src/octocode/timer/on.ts";
import { timerTool } from "../../src/octocode/native/tools/notify/tool.ts";
import { tmp } from "./helpers.ts";

const repo = () => {
	const dir = fs.realpathSync(tmp());
	execSync("git init -q", { cwd: dir });
	return dir;
};

beforeAll(shellParserReady);

describe("read-only write table agrees with the permission guard", () => {
	const dir = repo();
	const scratch = path.join(dir, ".octocode/agent/temp/agents/a");
	fs.mkdirSync(scratch, { recursive: true });
	const env = { [SUBAGENT_ENV]: "1", [READ_ONLY_ENV]: "1", [AGENT_SCRATCH_ENV]: scratch };
	const bash = (command: string) => readOnlyRoleRefusal({ toolName: "bash", input: { command } }, dir, env);
	const file = (p: string) => readOnlyRoleRefusal({ toolName: "write", input: { path: p, content: "x" } }, dir, env);
	const flags = { mcp: false, browserControl: false, desktopControl: false };
	const table = renderPrompt("policy/readonly.md", { ...flags, canSave: true, shell: true });

	it("lists the rows the guard accepts and rejects", () => {
		expect(table).toContain(".octocode/agent/<topic>/tmp/");
		// The system temp row: `file` no, bash yes. It names `/tmp` alone; a rendered prompt names no `/var/` path
		// (`e2e-agent-context.test.ts`), so `/var/tmp` and `$TMPDIR` are its "other system temp folders".
		expect(table).toMatch(/^\| `\/tmp`[^|]* \| no \| yes \|$/m);
		expect(file("/tmp/a.txt")).toMatch(/read-only/);
		expect(bash("echo x > /tmp/a.txt")).toBeUndefined();
		expect(bash("echo x > /var/tmp/a.txt")).toBeUndefined();
		expect(bash(`echo x > ${path.join(os.tmpdir(), "a.txt")}`)).toBeUndefined();
		expect(bash("echo x > .octocode/agent/notes.md")).toBeUndefined();
		expect(bash("echo x > .octocode/agent/notes.json")).toMatch(/read-only/);
		expect(bash("echo x > .octocode/agent/temp/data.json")).toBeUndefined();
		expect(bash("echo x > .octocode/agent/temp/sessions/s.json")).toMatch(/read-only/);
		expect(bash("echo x > src/a.ts")).toMatch(/read-only/);
	});

	it("keeps the fallback line's path under .octocode/agent", () => {
		const text = renderPrompt("policy/readonly.md", {
			mcp: false,
			browserControl: false,
			desktopControl: false,
			canSave: false,
			shell: true,
		});
		expect(text).toContain(".octocode/agent/<topic>/tmp/");
		expect(text).not.toMatch(/\.octocode\/<topic>/);
		expect(file(".octocode/agent/temp/data.json")).toBeUndefined();
	});
});

describe("when work needs a backlog item", () => {
	it("is one rule in the main prompt: work that ends in the session needs none, however many parts", () => {
		const main = fs.readFileSync(new URL("../../src/octocode/native/prompts/final/main.md", import.meta.url), "utf8");
		expect(main).toMatch(/finish this session needs no item, however many parts/);
		// Each of these sent work that ended in the same session to the board.
		expect(main).not.toMatch(/2\+ parts|parts as items|requests as items/);
	});
});

describe("notify description", () => {
	it("names every event with its filter keys", () => {
		const tool = timerTool({ db: () => undefined, children: () => [] } as never);
		const text = tool.description;
		for (const event of LISTEN_EVENTS) expect(text).toContain(event);
		for (const key of ["epic", "change", "perCoreBelow", "perCoreAbove", "for", "agent", "path", "command"])
			expect(text).toContain(key);
	});
});
