import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sha256 } from "@octocodeai/octocode-common/atomic-file";
import { READ_ONLY_ENV, SUBAGENT_ENV, TEAM_WORKSPACE_ENV } from "@octocodeai/octocode-common/env";
import { captureToolInvocation } from "../../src/core/tools/tool-invocation.ts";
import { renderPrompt } from "../../src/core/prompt-template.ts";
import { FileGuard } from "../../src/octocode/files/tool/guard.ts";
import { MAX_LARGE_FILE_BYTES } from "../../src/octocode/files/tool/queries.ts";
import { registerCollab } from "../../src/octocode/native/tools/coordinate/tool.ts";
import { registerFileTool } from "../../src/octocode/native/tools/file/tool.ts";
import { registerModelsTool } from "../../src/octocode/native/tools/models/tool.ts";
import { classify } from "../../src/octocode/permission/gate/classify.ts";
import { isolatedTreeRefusal } from "../../src/octocode/permission/isolated-tree.ts";
import { setMcpReadOnlyTools } from "../../src/octocode/permission/mcp-reads.ts";
import { readOnlyRoleRefusal } from "../../src/octocode/permission/read-only-role.ts";
import { operations } from "../../src/octocode/permission/source-policy/match.ts";
import { untilCommand, untilCommands } from "../../src/octocode/shared/until-command.ts";
import { fakeCtx, fakeHost, fakePermission } from "./fake-host.ts";

describe("B627 core tools audit fixes", () => {
	const dirs: string[] = [];
	const savedReadOnly = process.env[READ_ONLY_ENV];
	const savedSubagent = process.env[SUBAGENT_ENV];

	afterEach(() => {
		if (savedReadOnly === undefined) delete process.env[READ_ONLY_ENV];
		else process.env[READ_ONLY_ENV] = savedReadOnly;
		if (savedSubagent === undefined) delete process.env[SUBAGENT_ENV];
		else process.env[SUBAGENT_ENV] = savedSubagent;
		setMcpReadOnlyTools(() => new Set());
		vi.restoreAllMocks();
		for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
	});

	function makeDir(prefix = "b627-"): string {
		const dir = fs.mkdtempSync(join(tmpdir(), prefix));
		dirs.push(dir);
		return dir;
	}

	it("collects every command from top-level filter and batch items in notify gates", () => {
		const input = {
			op: "on",
			filter: { command: "ls" },
			items: [
				{ event: "check.result", filter: { command: "git status" } },
				{ event: "check.result", filter: { command: "rm -rf build" } },
			],
		};
		expect(untilCommands(input)).toEqual(["ls", "git status", "rm -rf build"]);
		expect(untilCommand({ op: "on", items: [{ filter: { command: "echo hi" } }] })).toBe("echo hi");

		const ops = operations(captureToolInvocation("id-1", "notify", input)!);
		expect(ops).toEqual([
			{ name: "notify", input },
			{ name: "Bash", input: { command: "ls" } },
			{ name: "Bash", input: { command: "git status" } },
			{ name: "Bash", input: { command: "rm -rf build" } },
		]);

		const dir = makeDir();
		const env = { [SUBAGENT_ENV]: "1", [READ_ONLY_ENV]: "1" };
		expect(readOnlyRoleRefusal({ toolName: "notify", input }, dir, env)).toMatch(/read-only/i);

		const mainTree = makeDir("main-");
		const worktree = makeDir("wt-");
		const isolatedInput = {
			op: "on",
			items: [
				{ event: "check.result", filter: { command: "ls" } },
				{ event: "check.result", filter: { command: `touch ${join(mainTree, "x.txt")}` } },
			],
		};
		expect(
			isolatedTreeRefusal({ toolName: "notify", input: isolatedInput }, worktree, {
				[SUBAGENT_ENV]: "1",
				[TEAM_WORKSPACE_ENV]: mainTree,
			}),
		).toMatch(/worktree/i);
	});

	it("restricts coordinate in read-only roles and removes the nonexistent deadline claim from guidelines", async () => {
		expect(renderPrompt("tools/coordinate/guidelines.md", { readOnly: false })).toContain(
			"lock all of a step's paths in one call;",
		);
		expect(renderPrompt("tools/coordinate/guidelines.md", { readOnly: false })).not.toContain("with a deadline");

		process.env[SUBAGENT_ENV] = "1";
		process.env[READ_ONLY_ENV] = "1";
		const dir = makeDir();
		const host = fakeHost();
		registerCollab(host.api, { id: "scout", role: "researcher" } as never);
		const coord = host.tools.get("coordinate")!;
		const actionSchema = (coord.parameters as { properties: { action: { enum: string[] } } }).properties.action;
		// Every subagent role declares the same actions (one cached tool array); `execute` and the gate refuse the writes.
		expect(actionSchema.enum).toEqual(["list", "lock", "unlock", "changes"]);
		await expect(
			coord.execute(
				"c1",
				{ action: "lock", paths: ["a.ts"], reason: "try" },
				undefined,
				undefined,
				fakeCtx({ cwd: dir }),
			),
		).rejects.toThrow(/Read-only agents/);

		expect(
			readOnlyRoleRefusal({ toolName: "coordinate", input: { action: "list" } }, dir, process.env),
		).toBeUndefined();
		expect(
			readOnlyRoleRefusal({ toolName: "coordinate", input: { action: "changes" } }, dir, process.env),
		).toBeUndefined();
		expect(readOnlyRoleRefusal({ toolName: "coordinate", input: { action: "lock" } }, dir, process.env)).toMatch(
			/read-only/i,
		);
	});

	it("classifies mcp resource reads by server trust and gates models check:true", async () => {
		const dir = makeDir();
		setMcpReadOnlyTools(() => new Set(["mcp__octocode__localFetch"]));
		const trusted = classify(
			{
				type: "tool_call",
				toolCallId: "t1",
				toolName: "mcp",
				input: { intent: "read", server: "octocode", uri: "octocode://contract/x", reason: "check schema" },
			},
			{ cwd: dir },
		);
		expect(trusted?.action).toBe("mcp.read");

		const untrusted = classify(
			{
				type: "tool_call",
				toolCallId: "t2",
				toolName: "mcp",
				input: { intent: "read", server: "third-party", uri: "file:///secret", reason: "read" },
			},
			{ cwd: dir },
		);
		expect(untrusted?.action).toBe("mcp.write");
		expect(untrusted?.grant?.key).toBe("mcp:third-party:resource");

		const mcpOps = operations(captureToolInvocation("m1", "mcp", { intent: "resources", server: "third-party" })!);
		expect(mcpOps).toEqual([
			{ name: "mcp", input: { intent: "resources", server: "third-party" } },
			{ name: "mcp__third_party__resources", input: { intent: "resources", server: "third-party" } },
		]);

		const modelsLive = classify(
			{ type: "tool_call", toolCallId: "t3", toolName: "models", input: { check: true, provider: "openai" } },
			{ cwd: dir },
		);
		expect(modelsLive?.action).toBe("web");
		expect(
			classify({ type: "tool_call", toolCallId: "t4", toolName: "models", input: {} }, { cwd: dir }),
		).toBeUndefined();

		process.env[SUBAGENT_ENV] = "1";
		const host = fakeHost();
		registerModelsTool(
			host.api,
			() => new Map(),
			async () => [],
		);
		await expect(
			host.tools.get("models")!.execute("id", { check: true }, undefined, undefined, fakeCtx({ cwd: dir })),
		).rejects.toThrow(/only available in a non-read-only main session/);
	});

	it("enforces protectedFileRefusal and file.outside on patch movePath before dialog, and streams SHA-256 on >8 MiB writes/deletes", async () => {
		const ws = makeDir("ws-");
		fs.mkdirSync(join(ws, ".git"));
		const src = join(ws, "a.txt");
		fs.writeFileSync(src, "hello\n");
		const guard = new FileGuard();
		guard.record(src, { sha256: sha256(Buffer.from("hello\n")), size: 6 });

		const asks: Array<{ action?: string; also?: readonly string[]; what: readonly string[] }> = [];
		const perm = fakePermission("manual");
		vi.spyOn(perm, "check").mockImplementation(async (_ctx, req) => {
			asks.push({ action: req.action, also: req.also, what: req.what });
			return { allowed: false, via: "user", message: "denied in test" };
		});
		const host = fakeHost();
		registerFileTool(host.api, guard, perm);
		const fileTool = host.tools.get("file")!;

		// Protected destination in *** Move to: must refuse BEFORE approve() / askReview!
		const protectedPatch = [
			"*** Begin Patch",
			"*** Update File: a.txt",
			"*** Move to: .octocode/agent/MEMORY.md",
			"@@",
			"-hello",
			"+world",
			"*** End Patch",
		].join("\n");
		await expect(
			fileTool.execute("p1", { patch: protectedPatch, reason: "sneak" }, undefined, undefined, fakeCtx({ cwd: ws })),
		).rejects.toThrow(/MEMORY\.md/);
		expect(asks).toHaveLength(0);

		// Outside-workspace *** Move to: carries file.outside and -> movePath in what!
		const outsideTarget = join(makeDir("outside-"), "moved.txt");
		const outsidePatch = [
			"*** Begin Patch",
			"*** Update File: a.txt",
			`*** Move to: ${outsideTarget}`,
			"@@",
			"-hello",
			"+world",
			"*** End Patch",
		].join("\n");
		await expect(
			fileTool.execute("p2", { patch: outsidePatch, reason: "move out" }, undefined, undefined, fakeCtx({ cwd: ws })),
		).rejects.toThrow(/denied in test/);
		expect(asks).toHaveLength(1);
		expect(asks[0]?.also).toEqual(["file.outside"]);
		expect(asks[0]?.what[0]).toContain(`-> ${outsideTarget}`);

		// >8 MiB whole-file delete streams SHA-256 without calling fs.promises.readFile, and binary NUL edit is refused!
		const allowHost = fakeHost();
		registerFileTool(allowHost.api, guard, fakePermission());
		const allowFile = allowHost.tools.get("file")!;

		const bigPath = join(ws, "huge.bin");
		const bigBuf = Buffer.alloc(MAX_LARGE_FILE_BYTES + 1024, 0x61);
		fs.writeFileSync(bigPath, bigBuf);
		guard.record(bigPath, { sha256: sha256(bigBuf), size: bigBuf.length });
		const readSpy = vi.spyOn(fs.promises, "readFile");
		const delRes = await allowFile.execute(
			"p3",
			{ queries: [{ type: "delete", path: "huge.bin", reason: "cleanup" }], reason: "cleanup" },
			undefined,
			undefined,
			fakeCtx({ cwd: ws }),
		);
		expect(delRes.content[0]?.text).toContain("OK delete huge.bin");
		expect(readSpy).not.toHaveBeenCalled();
		readSpy.mockRestore();

		const nulPath = join(ws, "nul.bin");
		const nulBuf = Buffer.from("abc\0def\n");
		fs.writeFileSync(nulPath, nulBuf);
		guard.record(nulPath, { sha256: sha256(nulBuf), size: nulBuf.length });
		const editTool = allowHost.tools.get("edit")!;
		await expect(
			editTool.execute(
				"p4",
				{ queries: [{ path: "nul.bin", edits: [{ oldText: "abc", newText: "xyz" }] }], reason: "try" },
				undefined,
				undefined,
				fakeCtx({ cwd: ws }),
			),
		).rejects.toThrow(/NUL bytes/);
	});
});
