/**
 * `shell.catastrophic`: a command that wipes a protected folder or a disk asks in every mode but `bypass`, through the
 * agent's `bash` call, a typed `!` command and PowerShell. Only the decision is tested: no command here is ever run.
 */
import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PERMISSION_ENV } from "@octocodeai/octocode-common/env";
import { Permission } from "../../src/octocode/permission/ask.ts";
import { permissionGate } from "../../src/octocode/permission/gate.ts";
import type { PermissionMode } from "../../src/octocode/permission/mode.ts";
import { userBashGate } from "../../src/octocode/permission/user-bash.ts";
import { workspaceRoot } from "../../src/utils/git-repository.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

let home: string;
let cwd: string;
beforeEach(() => {
	home = tmp("octocode-catastrophic-home-");
	vi.stubEnv("HOME", home);
	cwd = path.join(home, "work", "repo");
	fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
});

function session(
	mode: PermissionMode,
	options: { hasUI?: boolean; powershell?: "catastrophic" | "destructive"; selects?: string[] } = {},
) {
	const permission = new Permission({ api: fakeHost().api, env: { [PERMISSION_ENV]: mode }, isSubagent: false });
	const ctx = fakeCtx({ cwd, hasUI: options.hasUI ?? true, ui: { selects: options.selects ?? ["Deny"] } });
	permission.start(ctx);
	const asked: Array<{ title: string; choices: string[] }> = [];
	const select = ctx.ui.select;
	ctx.ui.select = async (title: string, choices: string[]) => {
		asked.push({ title, choices });
		return select(title, choices);
	};
	const gate = permissionGate({
		permission,
		provenance: { check: () => undefined },
		powershell: async () => options.powershell ?? false,
	});
	const bash = (command: string, type?: "powershell") =>
		gate(
			{
				type: "tool_call",
				toolCallId: "c1",
				toolName: "bash",
				input: { command, ...(type ? { type } : {}) },
			},
			ctx,
		);
	const typed = (command: string) =>
		userBashGate({ permission, preToolUse: async () => undefined, clientPermission: gate })(
			{ type: "user_bash", command, excludeFromContext: false, cwd },
			ctx,
		);
	return { permission, asked, bash, typed };
}

const WIPES = [
	"rm -rf /",
	"rm -rf ~",
	"rm -rf ~/*",
	"rm -rf $HOME",
	"rm -rf /usr",
	"rm -rf /etc/",
	"rm -rf ~/.ssh",
	"rm -rf ~/.gnupg",
	"rm -rf .",
	"rm -rf *",
	"rm -rf ..",
	"find ~ -delete",
	"find . -delete",
	"find . -type f -delete",
	"chmod -R 777 /etc",
	"chown -R me ~",
	"chmod -R 700 ~/.gnupg",
	"mkfs.ext4 /dev/sda1",
	"dd if=image.iso of=/dev/sda",
	"git reset --hard && rm -rf ~",
	"if true; then rm -rf ~; fi",
	"for x in a; do rm -rf ~; done",
	"! rm -rf ~",
	"{ rm -rf ~; }",
	"find ~ -delete 2>/dev/null",
	"find ~ -delete -name x",
	"find ~ ! -name keep -delete",
	"find -x ~ -delete",
	"find ~ -exec sudo rm {} +",
	"find ~ -exec sh -c 'rm -rf \"$1\"' _ {} \\;",
	"diskutil partitionDisk disk2 GPT JHFS+ x 100%",
	"sgdisk --zap-all /dev/sda",
	"rm -rf ~/{*,.*}",
	"rm -rf ${HOME:?}",
	">/dev/null rm -rf ~",
	"su -c 'rm -rf ~'",
	"bash -c -- 'rm -rf ~'",
	"echo rm -rf ~ | sh",
	"(cd src && ls); rm -rf *",
	"cd -- ~ && rm -rf *",
];
/** What `full` keeps running unasked. */
const ORDINARY = [
	"rm -rf build",
	"rm -rf ~/.cache/x",
	"rm -rf /usr/local/lib/x",
	"rm /etc/hosts",
	"git reset --hard",
	"git clean -fd",
	"chmod -R u+w .",
	"chown -R me .",
	"chmod -R 755 /usr/local/lib/x",
	"find . -name '*.pyc' -delete",
	"find ~ -name .DS_Store -delete",
	"find . -xtype l -delete",
	"shutdown now",
	"echo then rm -rf ~",
	"diskutil list",
	"rm -rf '~'",
	"if [ -d dist ]; then cd dist && rm -rf *; fi",
	'for d in a b; do cd "$d" && rm -rf ./*; done',
];

describe("shell.catastrophic", () => {
	it("asks once in full, with no session answer, and runs on a yes", async () => {
		for (const command of WIPES) {
			const denied = session("full");
			expect((await denied.bash(command))?.block, command).toBe(true);
			expect(denied.asked, command).toHaveLength(1);
			expect(
				denied.asked[0].choices.filter((choice) => /for this session/.test(choice)),
				command,
			).toEqual([]);
			expect(denied.asked[0].title, command).toMatch(/why it asks: .*full mode asks/);
		}
		const allowed = session("full", { selects: ["Allow once", "Deny"] });
		expect(await allowed.bash("rm -rf ~")).toBeUndefined();
		expect((await allowed.bash("rm -rf ~"))?.block).toBe(true);
		expect(allowed.asked).toHaveLength(2);
	});

	it("asks in manual and workspace too, and never in bypass", async () => {
		for (const command of WIPES) {
			for (const mode of ["manual", "workspace"] as const) {
				const one = session(mode);
				expect((await one.bash(command))?.block, `${mode}: ${command}`).toBe(true);
				expect(one.asked, `${mode}: ${command}`).toHaveLength(1);
			}
			const bypass = session("bypass");
			expect(await bypass.bash(command), command).toBeUndefined();
			expect(bypass.asked, command).toEqual([]);
		}
	});

	it("is refused in full when nobody can answer, naming the class's effect and no mode that asks as well", async () => {
		const reply = await session("full", { hasUI: false }).bash("rm -rf ~");
		expect(reply?.block).toBe(true);
		expect(reply?.reason).toMatch(/protected folder or a disk/);
		expect(reply?.reason).not.toMatch(/--permission-mode full/);
	});

	it("leaves every other destructive or ordinary command to run in full, attended or not", async () => {
		for (const command of ORDINARY) {
			const one = session("full", { hasUI: false });
			expect(await one.bash(command), command).toBeUndefined();
		}
	});

	it("protects the root of a workspace that is no git checkout", async () => {
		fs.rmSync(path.join(cwd, ".git"), { recursive: true });
		expect(workspaceRoot(cwd)).toBeDefined();
		expect((await session("full").bash("rm -rf ."))?.block).toBe(true);
		expect(await session("full", { hasUI: false }).bash("rm -rf build")).toBeUndefined();
	});

	it("is not covered by a source rule that allows Bash", async () => {
		const one = session("full");
		one.permission.setSourcePolicy(() => ({ decision: "allow", shellBroadAllowance: true }));
		expect((await one.bash("rm -rf ~"))?.block).toBe(true);
		expect(await one.bash("git reset --hard")).toBeUndefined();
		expect(one.asked).toHaveLength(1);
	});

	it("asks for a typed `!` command as well, and lets the other destructive ones run in full", async () => {
		const one = session("full");
		expect(await one.typed("rm -rf ~")).toMatchObject({ result: { cancelled: true } });
		expect(one.asked).toHaveLength(1);
		expect(await one.typed("git reset --hard")).toBeUndefined();
		expect(await one.typed("rm -rf build")).toBeUndefined();
		expect(one.asked).toHaveLength(1);
	});

	it("follows the PowerShell verdict: a wipe asks in full, any other flagged or unparsed command does not", async () => {
		const wipe = session("full", { powershell: "catastrophic" });
		expect((await wipe.bash("Remove-Item -Recurse C:\\", "powershell"))?.block).toBe(true);
		expect(wipe.asked).toHaveLength(1);
		const flagged = session("full", { powershell: "destructive", hasUI: false });
		expect(await flagged.bash("Remove-Item -Recurse $target", "powershell")).toBeUndefined();
		const bypass = session("bypass", { powershell: "catastrophic", hasUI: false });
		expect(await bypass.bash("Remove-Item -Recurse C:\\", "powershell")).toBeUndefined();
	});
});
