/**
 * Writes the gate question fixtures the Rust mirror reads (`crates/octocode-core-contracts/fixtures/gate/`, one file per
 * kind and family: `question.<family>.ndjson`, `answer.ndjson`) and checks every line against the schemas. With
 * `OCTOCODE_TEST_UPDATE_WIRE_FIXTURES=1` the files are written; otherwise a file that differs fails.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { GATE_CODES, GATE_FAMILIES, parseGateAnswer, parseGateQuestion } from "../src/gate-question.ts";

const DIR = join(dirname(fileURLToPath(import.meta.url)), "../../../crates/octocode-core-contracts/fixtures/gate");
const UPDATE = process.env.OCTOCODE_TEST_UPDATE_WIRE_FIXTURES === "1";

const git = { subagent: true, isolated: false, peersKnown: false, orchestratorKnown: false };
const FIXTURES: Record<string, unknown[]> = {
	"question.git-state": [
		{ family: "git-state", tool: "bash", input: { command: "git stash" }, facts: git },
		{
			family: "git-state",
			tool: "bash",
			input: { command: "git worktree add ../x" },
			facts: { ...git, subagent: false, peersKnown: true, orchestratorKnown: true },
		},
	],
	"question.isolated-tree": [
		{
			family: "isolated-tree",
			tool: "file",
			facts: {
				mainTree: "/work/main",
				scratch: "/work/main/.octocode/agent/temp/agents/a-1",
				changes: [{ path: "../main/a.ts", target: "/work/main/a.ts" }],
			},
		},
		{ family: "isolated-tree", tool: "file", facts: { mainTree: "/work/main", changes: [] } },
	],
	"question.isolated-shell": [
		{
			family: "isolated-shell",
			tool: "bash",
			input: { command: "touch ../main/a.ts" },
			facts: {
				cwd: "/work/wt",
				home: "/home/me",
				mainTree: "/work/main",
				mainSpelled: "/work/main",
				scratch: "/work/main/.octocode/agent/temp/agents/a-1",
				envNames: ["HOME", "PATH"],
				cdPath: false,
			},
		},
	],
	"question.role-file-write": [
		{
			family: "role-file-write",
			tool: "file",
			facts: {
				cwd: "/work/repo",
				home: "/home/me",
				scratch: "/work/repo/.octocode/agent/temp/agents/r-1",
				agentDir: "/work/repo/.octocode/agent",
				tempDir: "/work/repo/.octocode/agent/temp",
				tmpFolder: "tmp",
				sessionsFolder: "sessions",
				agentStateNames: ["memory.md", "worktrees"],
				agentStatePrefix: "agents.txt",
				changes: [{ path: "src/a.ts" }],
			},
		},
	],
	"question.plan-tool": [
		{
			family: "plan-tool",
			tool: "memory",
			input: { op: "set" },
			facts: { native: true, mcpFeature: false, mcpRead: false },
		},
		{
			family: "plan-tool",
			tool: "mcp__docs__search",
			input: {},
			facts: { native: false, mcpFeature: true, mcpRead: true },
		},
	],
	"question.shell-mode": [
		{
			family: "shell-mode",
			tool: "bash",
			input: { command: "echo x > ../outside/x" },
			facts: {
				mode: "workspace",
				grants: [],
				cwd: "/work/repo",
				home: "/home/me",
				commandSandbox: false,
				workspace: "/work/repo",
				octocodeHome: "/home/me/.octocode/octocodecode",
				stores: {
					homes: ["/home/me/.octocode/octocodecode"],
					always: ["/home/me/.octocode/agent"],
					scratch: ["/home/me/.octocode/agent"],
				},
				memory: {
					globalFile: "/home/me/.octocode/octocodecode/MEMORY.md",
					workspaceFile: "/work/repo/.octocode/agent/MEMORY.md",
					workspaceRoot: "/work/repo",
					subagent: false,
				},
				sourceTargets: [
					{ kind: "write", raw: "$OUT", uncertain: "dynamic file target", allowed: false },
					{ kind: "write", raw: "out.txt", path: "out.txt", allowed: true },
					{ kind: "read", raw: "/etc/hosts", path: "/etc/hosts", allowed: false },
				],
				broadAllowance: false,
				envNames: ["HOME", "PATH"],
				cdPath: false,
			},
		},
	],
	"question.role-shell": [
		{
			family: "role-shell",
			tool: "bash",
			input: { command: "echo x > src/a.ts" },
			facts: {
				cwd: "/work/repo",
				home: "/home/me",
				root: "/work/repo",
				osTmp: "/tmp",
				throwaway: ["/tmp", "/var/tmp", "/dev"],
				scratch: "/work/repo/.octocode/agent/temp/agents/r-1",
				agentDir: "/work/repo/.octocode/agent",
				tempDir: "/work/repo/.octocode/agent/temp",
				tmpFolder: "tmp",
				sessionsFolder: "sessions",
				agentStateNames: ["memory.md", "worktrees"],
				agentStatePrefix: "agents.txt",
				envNames: ["HOME", "PATH"],
				cdPath: false,
			},
		},
	],
	"question.credential-read": [
		{
			family: "credential-read",
			tool: "bash",
			input: { command: "cat ~/.codex/auth.json" },
			facts: {
				cwd: "/work/repo",
				home: "/home/me",
				stores: ["/home/me/.octocode/octocodecode"],
				models: ["/work/repo/.octocode/models.json"],
				literalKeyModels: [],
				env: { CODEX_HOME: "/home/me/codex" },
				locations: [],
				grants: ["claude-code"],
			},
		},
	],
	"question.mcp-call": [
		{
			family: "mcp-call",
			tool: "mcp__docs__search",
			input: {},
			facts: { cwd: "/work/repo", workspace: "/work/repo", destructiveHint: false, declaredRead: true },
		},
		{
			family: "mcp-call",
			tool: "mcp__browser__cdp",
			input: { method: "DOM.setFileInputFiles", params: { files: ["/etc/hosts"] } },
			facts: {
				cwd: "/work/repo",
				destructiveHint: false,
				declaredRead: false,
				browser: {
					tool: "cdp",
					cdp: [{ method: "DOM.setFileInputFiles", params: { files: ["/etc/hosts"] } }],
					acts: [],
					scripts: [],
					chromePath: "/usr/bin/x",
					attach: false,
				},
			},
		},
	],
	answer: [
		{ decision: "allow" },
		{ decision: "allow", code: "mcp.call", params: { action: "mcp.read" } },
		{
			decision: "ask",
			code: "mcp.call",
			params: { action: "mcp.write" },
			findings: [
				{ kind: "cookies", form: "cdp", subject: "DOM.setFileInputFiles" },
				{ kind: "control", form: "cdp-download", subject: "Browser.setDownloadBehavior", detail: "/tmp" },
				{ kind: "upload", form: "upload", subject: "/etc/hosts" },
			],
		},
		{ decision: "ask", code: "credential.read", params: { found: "~/.aws/credentials" } },
		{ decision: "ask", code: "credential.vendor", params: { found: "~/.codex/auth.json", store: "codex" } },
		{ decision: "refuse", code: "git.shared-state", params: { what: "git stash" } },
		{ decision: "refuse", code: "git.worktree-add", params: { what: "git worktree add", by: "subagent" } },
		{
			decision: "refuse",
			code: "git.worktree-add",
			params: { what: "git worktree add", by: "orchestrator" },
			needs: "orchestrator",
		},
		{ decision: "ask", code: "git.peer-session", params: { what: "git stash" }, needs: "peers" },
		{ decision: "refuse", code: "isolated.main-tree", params: { subject: "/work/main/a.ts" } },
		{ decision: "refuse", code: "isolated.main-tree", params: { kind: "shell-write", subject: "../main/a.ts" } },
		{ decision: "refuse", code: "isolated.main-tree", params: { kind: "cd" } },
		{ decision: "refuse", code: "role.file-write", params: { subject: "src/a.ts" } },
		{ decision: "refuse", code: "plan.blocked" },
		{
			decision: "refuse",
			code: "shell.state-folder",
			params: { shown: "x", real: "/work/repo/.octocode/agent/sessions/x" },
		},
		{ decision: "refuse", code: "role.shell", params: { kind: "write", subject: "src/a.ts", unjoined: "false" } },
		{ decision: "refuse", code: "shell.memory-file", params: { shown: "MEMORY.md", subagent: "false" } },
		{
			decision: "ask",
			code: "shell.mode",
			shell: {
				action: "shell",
				destructive: false,
				classes: ["read.outside", "file.outside"],
				asks: ["read.outside", "file.outside"],
				reasons: ["shell.target"],
				places: [
					{ kind: "write", raw: "$OUT" },
					{ kind: "write", raw: "out.txt" },
					{ kind: "read", raw: "/etc/hosts" },
					{ kind: "write", raw: "../outside/x" },
				],
			},
		},
	],
};

describe("gate question fixtures", () => {
	it.each(Object.keys(FIXTURES))("%s matches what the schemas accept", (file) => {
		const lines = FIXTURES[file] ?? [];
		for (const line of lines) {
			const parsed = file.startsWith("question.") ? parseGateQuestion(line) : parseGateAnswer(line);
			expect(parsed.ok, JSON.stringify(parsed)).toBe(true);
		}
		const path = join(DIR, `${file}.ndjson`);
		const content = `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`;
		if (UPDATE) {
			mkdirSync(DIR, { recursive: true });
			writeFileSync(path, content);
			return;
		}
		expect(existsSync(path), `${file} is missing: run OCTOCODE_TEST_UPDATE_WIRE_FIXTURES=1 on this test`).toBe(true);
		expect(readFileSync(path, "utf8"), `${file} is stale: run OCTOCODE_TEST_UPDATE_WIRE_FIXTURES=1`).toBe(content);
	});

	it("has a question fixture per family and an answer per code", () => {
		for (const family of GATE_FAMILIES) expect(FIXTURES[`question.${family}`]?.length ?? 0).toBeGreaterThan(0);
		const codes = new Set((FIXTURES.answer as { code?: string }[]).map((answer) => answer.code));
		for (const code of GATE_CODES) expect(codes.has(code), code).toBe(true);
	});

	it("refuses an unknown family, an open object and an unknown code", () => {
		expect(parseGateQuestion({ family: "credentials", tool: "bash", input: {}, facts: {} }).ok).toBe(false);
		expect(parseGateQuestion({ ...(FIXTURES["question.plan-tool"]?.[0] as object), extra: 1 }).ok).toBe(false);
		expect(parseGateAnswer({ decision: "refuse", code: "made.up" }).ok).toBe(false);
		expect(parseGateAnswer({ decision: "maybe" }).ok).toBe(false);
	});
});
