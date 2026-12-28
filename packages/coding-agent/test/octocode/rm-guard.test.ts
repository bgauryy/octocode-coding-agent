/**
 * The checked `rm` of the agent shells. Every home and workspace here is a temporary folder, and the `rm` behind the
 * stand-in is a script that records its arguments, so a check that fails open deletes nothing. Only the ordinary deletes
 * use the real `rm`, on files in a temporary folder. System folders are judged in Rust (`rm_guard.rs`), never passed here.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PERMISSION_ENV } from "@octocodeai/octocode-common/env";
import type { UserBashEvent } from "../../src/core/features/index.ts";
import { RM_GUARD_ENV, RM_GUARD_OFF } from "../../src/octocode/shared/rm-guard-protocol.ts";
import { rmGuardVariables } from "../../src/octocode/cli/rm-guard-env.ts";
import { octocodeShimDir, rmGuardCommand, writeOctocodeShim } from "../../src/octocode/cli/shim.ts";
import { BashJobs } from "../../src/octocode/files/bash-jobs.ts";
import octocode from "../../src/octocode/index.ts";
import { registerBashTool } from "../../src/octocode/native/tools/bash/tool.ts";
import { Permission } from "../../src/octocode/permission/ask.ts";
import { permissionGate } from "../../src/octocode/permission/gate.ts";
import type { PermissionMode } from "../../src/octocode/permission/mode.ts";
import { userBashGate } from "../../src/octocode/permission/user-bash.ts";
import { Subcommands } from "../../src/octocode/shared/commands.ts";
import { getShellEnv } from "../../src/utils/shell.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

const AGENT = { command: process.execPath, prefix: ["/nowhere/cli.js"] };
const REFUSED = /^rm: refused: .*Nothing was deleted\./m;

let root: string;
let home: string;
let repo: string;
let fakeBin: string;
let calls: string;
let shim: string;

const writeShim = (guard = rmGuardCommand(process.execPath)) =>
	writeOctocodeShim(undefined, tmp(), process.execPath, process.platform, AGENT, guard);

beforeEach(() => {
	root = fs.realpathSync(tmp("octocode-rm-guard-"));
	home = path.join(root, "users", "me");
	repo = path.join(home, "work");
	fakeBin = path.join(root, "bin");
	calls = path.join(root, "calls");
	for (const dir of [
		path.join(repo, ".git"),
		path.join(repo, "src"),
		path.join(home, "docs"),
		fakeBin,
		path.join(root, "out"),
	])
		fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(repo, "README"), "");
	fs.writeFileSync(path.join(home, ".profile"), "");
	fs.writeFileSync(path.join(fakeBin, "rm"), `#!/bin/sh\nprintf '%s\\0' "$@" >>'${calls}'\necho deleted\nexit 7\n`, {
		mode: 0o755,
	});
	shim = writeShim();
});

const facts = (extra: object = {}) => JSON.stringify({ home, workspace: repo, ...extra });

/** Runs `command` in bash with the stand-in first and the recording `rm` as the real one. */
function sh(
	command: string,
	options: { cwd?: string; guard?: string; path?: string[]; env?: Record<string, string> } = {},
) {
	const env: Record<string, string> = {
		HOME: home,
		PATH: [...(options.path ?? [shim]), fakeBin, "/usr/bin", "/bin"].join(":"),
		[RM_GUARD_ENV]: options.guard ?? facts(),
		...options.env,
	};
	const ran = spawnSync("/bin/bash", ["-c", command], {
		cwd: options.cwd ?? repo,
		env,
		encoding: "utf8",
		timeout: 20_000,
	});
	const recorded = fs.existsSync(calls) ? fs.readFileSync(calls) : undefined;
	if (recorded) fs.unlinkSync(calls);
	return {
		status: ran.status,
		stdout: ran.stdout,
		stderr: ran.stderr,
		args: recorded?.toString("latin1").split("\0").slice(0, -1),
	};
}

describe.skipIf(process.platform === "win32")("the checked rm", () => {
	it.each([
		'EMPTY=; rm -rf ~/"$EMPTY"',
		'EMPTY=; rm -rf "$HOME/$EMPTY"/*',
		"X=~; rm -rf $X",
		"for d in ~; do rm -rf $d; done",
		'rm -rf "$PWD"',
		"rm -rf $(pwd)",
		"echo ~ | xargs rm -rf",
		"rm -rf ~/{*,.*}",
		"rm --recurs ~",
		"rm -fR ~",
		"rm ~ -r",
		"rm -r -- ~",
		"rm -rf src ~",
		"sh -c 'rm -rf ~'",
		"rm -rf *",
		"cd src && rm -rf ..",
	])("refuses %s before anything is deleted", (command) => {
		const ran = sh(command);
		expect(ran.args).toBeUndefined();
		expect(ran.stderr).toMatch(REFUSED);
		expect(ran.stdout).not.toContain("deleted");
		expect(ran.status).not.toBe(0);
	});

	it("refuses inside a script, and names the target but no way around", () => {
		const script = path.join(root, "clean.sh");
		fs.writeFileSync(script, '#!/bin/sh\nrm -rf "$HOME/$BUILD_DIR"\n', { mode: 0o755 });
		const ran = sh(script);
		expect(ran.args).toBeUndefined();
		expect(ran.status).toBe(1);
		expect(ran.stderr).toContain(home);
		expect(ran.stderr).not.toMatch(/OCTOCODE|\/bin\/rm|bypass/);
	});

	it("judges a link by what the shell would delete", () => {
		fs.symlinkSync(home, path.join(root, "out", "link"));
		const cwd = path.join(root, "out");
		expect(sh("rm -rf link", { cwd }).args).toEqual(["-rf", "link"]);
		for (const command of ["rm -rf link/", "rm -rf link/."]) expect(sh(command, { cwd }).args, command).toBeUndefined();
	});

	it("hands every other delete to the real rm unchanged, with its output and exit code", () => {
		for (const [command, args] of [
			["rm -rf src", ["-rf", "src"]],
			["rm -Ri src no-such", ["-Ri", "src", "no-such"]],
			["rm -rf 'a b' $'c\\nd' ''", ["-rf", "a b", "c\nd", ""]],
			["rm -rf $'\\xff\\xfe'", ["-rf", "\xff\xfe"]],
			["rm -r -- -rf", ["-r", "--", "-rf"]],
			["rm -f ~", ["-f", home]],
			["rm -- -r", ["--", "-r"]],
			["rm --force README", ["--force", "README"]],
		] as const) {
			const ran = sh(command);
			expect(ran.args, command).toEqual(args);
			expect(ran.status, command).toBe(7);
			expect(ran.stdout, command).toBe("deleted\n");
			expect(ran.stderr, command).toBe("");
		}
	});

	it("deletes ordinary files with the real rm", () => {
		const cwd = path.join(root, "out");
		fs.mkdirSync(path.join(cwd, "build", "deep"), { recursive: true });
		fs.writeFileSync(path.join(cwd, "-odd name\n"), "");
		const env = { HOME: home, PATH: [shim, "/usr/bin", "/bin"].join(":"), [RM_GUARD_ENV]: facts() };
		const ran = spawnSync("/bin/bash", ["-c", "rm -rf build && rm -- $'-odd name\\n'"], { cwd, env, encoding: "utf8" });
		expect(ran).toMatchObject({ status: 0, stderr: "" });
		expect(fs.readdirSync(cwd)).toEqual([]);
	});

	it("leaves another checkout and the agent's own worktree to be cleared", () => {
		const clone = path.join(root, "out", "clone");
		for (const dir of [".git", "a", "b"]) fs.mkdirSync(path.join(clone, dir), { recursive: true });
		expect(sh(`cd '${clone}' && rm -rf *`).args).toEqual(["-rf", "a", "b"]);
		const own = { guard: facts({ ownWorktree: repo }) };
		expect(sh('rm -rf "$PWD"', own).args).toEqual(["-rf", repo]);
		expect(sh("rm -rf ~", own).args).toBeUndefined();
	});

	it("protects the home folder when the shell carries no facts", () => {
		expect(sh("rm -rf ~", { guard: "" }).args).toBeUndefined();
		expect(sh("rm -rf src", { guard: "" }).args).toEqual(["-rf", "src"]);
	});

	it("finds the real rm past a second stand-in", () => {
		const second = writeShim();
		expect(second).not.toBe(shim);
		expect(sh("rm -rf src", { path: [shim, second] }).args).toEqual(["-rf", "src"]);
		expect(sh("rm -rf ~", { path: [shim, second] }).args).toBeUndefined();
	});

	it("refuses a recursive delete it cannot check, and still runs the others", () => {
		const guard = rmGuardCommand(process.execPath);
		const broken = path.join(root, "broken.node");
		fs.writeFileSync(broken, "not an addon");
		for (const bad of [
			{ ...guard, addon: "" },
			{ ...guard, addon: broken },
			{ ...guard, entry: path.join(root, "gone.js") },
			{ ...guard, runtime: path.join(root, "gone") },
		]) {
			const dir = writeShim(bad);
			const ran = sh("rm -rf src", { path: [dir] });
			expect(ran.args).toBeUndefined();
			expect(ran.status).toBe(1);
			expect(ran.stderr).toMatch(REFUSED);
			expect(sh("rm README", { path: [dir] }).args).toEqual(["README"]);
		}
		expect(sh("rm -rf src", { guard: "{" }).args).toBeUndefined();
	});

	it("stands aside only when told to", () => {
		expect(sh("rm -rf ~", { guard: RM_GUARD_OFF }).args).toEqual(["-rf", home]);
	});
});

/** Which commands get an unchecked `rm`. The commands only print the variable; none deletes. */
describe.skipIf(process.platform === "win32")("one approved delete", () => {
	const PRINT = `echo "guard=[$${RM_GUARD_ENV}]"`;
	const OFF = `guard=[${RM_GUARD_OFF}]`;

	function session(mode: PermissionMode, selects: string[]) {
		vi.stubEnv("HOME", home);
		const { api, tools, sent } = fakeHost();
		const permission = new Permission({ api, env: { [PERMISSION_ENV]: mode }, isSubagent: false });
		const ctx = fakeCtx({ cwd: repo, hasUI: true, ui: { selects } });
		permission.start(ctx);
		const gate = permissionGate({ permission, provenance: { check: () => undefined }, powershell: async () => false });
		const judge = (toolCallId: string, command: string) =>
			gate({ type: "tool_call", toolCallId, toolName: "bash", input: { command } }, ctx);
		registerBashTool(
			api,
			new Subcommands(),
			new BashJobs(tmp()),
			() => ({}),
			undefined,
			(id) => permission.takeUncheckedDelete(id),
		);
		const run = async (toolCallId: string, background = false) => {
			const input = { command: PRINT, reason: "Show the check.", ...(background ? { background } : {}) };
			const result = await tools.get("bash").execute(toolCallId, input, undefined, undefined, ctx);
			if (!background) return JSON.stringify(result.content);
			await vi.waitFor(() => expect(sent.length).toBeGreaterThan(0), { timeout: 30_000 });
			return String(sent.pop()!.message.content);
		};
		const typed = async (command: string) => {
			const event: UserBashEvent = { type: "user_bash", command, excludeFromContext: false, cwd: repo };
			const decide = userBashGate({ permission, preToolUse: async () => undefined, clientPermission: gate });
			return { result: await decide(event, ctx), env: event.env };
		};
		return { permission, judge, run, typed };
	}

	it.each([false, true])("reaches that call only (background: %s)", async (background) => {
		const { judge, run } = session("full", ["Allow once"]);
		expect(await judge("c1", "rm -rf ~")).toBeUndefined();
		expect(await run("c2", background)).not.toContain(OFF);
		expect(await run("c1", background)).toContain(OFF);
		expect(await run("c1", background)).not.toContain(OFF);
		expect(process.env[RM_GUARD_ENV]).toBeUndefined();
	});

	it("needs the user's yes to a catastrophic delete", async () => {
		const { judge, run } = session("full", ["Deny"]);
		expect(await judge("c1", "rm -rf ~")).toMatchObject({ block: true });
		expect(await run("c1")).not.toContain(OFF);
		expect(await judge("c2", "rm -rf src")).toBeUndefined();
		expect(await run("c2")).not.toContain(OFF);
	});

	it("takes the yes of the user's own permission hook", async () => {
		const { permission, judge, run } = session("full", []);
		permission.setResolver(async () => ({ decision: "allow" }));
		expect(await judge("c1", "rm -rf ~")).toBeUndefined();
		expect(await run("c1")).toContain(OFF);
	});

	it("is not needed in bypass, read as each command starts", async () => {
		const { permission } = session("bypass", []);
		expect(permission.takeUncheckedDelete("any")).toBe(true);
		expect(session("full", []).permission.takeUncheckedDelete("any")).toBe(false);
	});

	it("covers a typed command the same way, and leaves how it runs to other handlers", async () => {
		const { typed } = session("full", ["Allow once"]);
		expect(await typed(PRINT)).toEqual({ result: undefined, env: undefined });
		expect(await typed("rm -rf ~")).toEqual({ result: undefined, env: { [RM_GUARD_ENV]: RM_GUARD_OFF } });
		expect(await typed(PRINT)).toEqual({ result: undefined, env: undefined });
	});

	it("is on in a real session, whatever the shell that started it had", async () => {
		vi.stubEnv("HOME", home);
		vi.stubEnv(RM_GUARD_ENV, RM_GUARD_OFF);
		const { api, tools } = fakeHost();
		await octocode(api);
		const input = { command: `${PRINT}; command -v rm`, reason: "Show the check." };
		const ctx = fakeCtx({ cwd: repo });
		const shown = JSON.stringify((await tools.get("bash").execute("c1", input, undefined, undefined, ctx)).content);
		expect(shown).not.toContain(OFF);
		expect(shown).toContain(repo);
		expect(shown).toContain(path.join(octocodeShimDir()!, "rm"));
		// Every other shell of the session, a typed `!` command's included.
		expect(JSON.parse(getShellEnv(repo)[RM_GUARD_ENV]!)).toMatchObject({ home, workspace: repo });
	});

	it("tells each shell its own home and workspace", () => {
		vi.stubEnv("HOME", home);
		expect(JSON.parse(rmGuardVariables(path.join(repo, "src"))[RM_GUARD_ENV])).toEqual({ home, workspace: repo });
	});
});
