/**
 * `shell.publish`: a command that publishes, changes GitHub, points git at another remote or starts something that
 * outlives the session asks in `manual` and `workspace` and runs in `full`. Only the decision is tested: nothing runs.
 */
import fs from "node:fs";
import path from "node:path";
import { beforeEach, expect, it } from "vitest";
import { PERMISSION_ENV } from "@octocodeai/octocode-common/env";
import { Permission } from "../../src/octocode/permission/ask.ts";
import { permissionGate } from "../../src/octocode/permission/gate.ts";
import type { PermissionMode } from "../../src/octocode/permission/mode.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

let cwd: string;
beforeEach(() => {
	cwd = tmp();
	fs.mkdirSync(path.join(cwd, ".git"));
});

function session(mode: PermissionMode, options: { hasUI?: boolean; selects?: string[] } = {}) {
	const permission = new Permission({ api: fakeHost().api, env: { [PERMISSION_ENV]: mode }, isSubagent: false });
	const ctx = fakeCtx({ cwd, hasUI: options.hasUI ?? true, ui: { selects: options.selects ?? ["Deny"] } });
	permission.start(ctx);
	const asked: Array<{ title: string; choices: string[] }> = [];
	const select = ctx.ui.select;
	ctx.ui.select = async (title: string, choices: string[]) => {
		asked.push({ title, choices });
		return select(title, choices);
	};
	const gate = permissionGate({ permission, provenance: { check: () => undefined } });
	const bash = (command: string) =>
		gate({ type: "tool_call", toolCallId: "c1", toolName: "bash", input: { command } }, ctx);
	return { permission, asked, bash };
}

const PUBLISHES = [
	"npm publish",
	"npm publish --access public",
	"npm -w pkg publish",
	"yarn npm publish",
	"yarn workspace pkg npm publish",
	"pnpm -r publish",
	"pnpm --filter pkg publish",
	"bun publish",
	"cargo publish",
	"cargo +nightly publish -p x",
	"twine upload dist/*",
	"gem push x.gem",
	"docker push me/app",
	"docker image push me/app",
	"gh pr create --fill",
	"gh pr merge 3",
	"gh -R o/r pr comment 3 -b hi",
	"gh release create v1",
	"gh issue close 3",
	"gh repo delete o/r --yes",
	"gh secret set TOKEN",
	"gh workflow run ci.yml",
	"gh api repos/o/r/issues -f title=hi",
	"gh api -X DELETE repos/o/r",
	"gh api graphql -f query='mutation { x }'",
	"gh api graphql -F query=@change.graphql",
	"npm unpublish x",
	"uv publish",
	"poetry publish",
	"git remote add evil https://example.com/x",
	"git -C sub remote set-url origin https://example.com/x",
	"crontab jobs.txt",
	"crontab -r",
	"echo '* * * * * x' | crontab -",
	"at now + 1 hour",
	"launchctl load ~/Library/LaunchAgents/x.plist",
	"launchctl bootstrap gui/501 x.plist",
	"launchctl enable gui/501/x",
	"systemctl --user enable x.service",
	"sudo systemctl enable --now x",
	"env CI=1 npm publish",
	"npm test && npm publish",
	"bash -c 'npm publish'",
	"echo 'npm publish' | sh",
	"bash <<E\nnpm publish\nE",
	"gh api -iX DELETE x",
	"gh api -X GET x -X DELETE",
	"gh pr create -t x -b '--help'",
	"npm --loglevel error publish",
	"python -m twine upload dist/*",
	"docker compose -f a.yml push",
	"docker build --push .",
	"docker buildx build --push .",
];
const QUIET = [
	"npm publish --dry-run",
	"npm publish --help",
	"npm run publish",
	"npm test",
	"npm view x",
	"echo npm publish",
	"yarn npm info x",
	"cargo publish --dry-run",
	"cargo publish -n",
	"docker build .",
	"gem list",
	"gh pr view 3",
	"gh api graphql -f query='{x}'",
	"gh pr checks",
	"gh pr checkout 3",
	"gh pr create --dry-run",
	"gh -R o/r pr view 3",
	"gh pr --help",
	"gh repo clone o/r",
	"gh repo deploy-key list",
	"gh run watch 3",
	"gh auth status",
	"gh api repos/o/r/pulls",
	"gh api -X GET search/issues -f q=x",
	"gh search issues create",
	"git remote -v",
	"git remote get-url origin",
	"crontab -l",
	"crontab -u me -l",
	"at -l",
	"launchctl list",
	"systemctl status x",
	"gh api -X HEAD x",
	"gh api /graphql -f query='{x}'",
	"gh repo license list",
	"gh codespace logs",
	"yarn npm publish -n",
];

it("asks in workspace and manual, once, with no session answer", async () => {
	for (const command of PUBLISHES)
		for (const mode of ["workspace", "manual"] as const) {
			const one = session(mode);
			expect((await one.bash(command))?.block, `${mode}: ${command}`).toBe(true);
			expect(one.asked, `${mode}: ${command}`).toHaveLength(1);
			expect(
				one.asked[0].choices.filter((choice) => /for this session/.test(choice)),
				command,
			).toEqual([]);
		}
});

it("leaves reads, help and dry runs unasked in workspace", async () => {
	for (const command of QUIET) {
		const one = session("workspace", { hasUI: false });
		expect(await one.bash(command), command).toBeUndefined();
	}
});

it("runs in full and bypass", async () => {
	for (const command of PUBLISHES)
		for (const mode of ["full", "bypass"] as const)
			expect(await session(mode, { hasUI: false }).bash(command), `${mode}: ${command}`).toBeUndefined();
});

it("is not answered by a session grant of all shell commands, but a source rule for the command answers it", async () => {
	const manual = session("manual", { selects: ["Allow all shell commands for this session", "Deny"] });
	expect(await manual.bash("npm test")).toBeUndefined();
	expect(await manual.bash("npm run build")).toBeUndefined();
	expect((await manual.bash("npm publish"))?.block).toBe(true);
	expect(manual.asked).toHaveLength(2);
	const ruled = session("workspace", { hasUI: false });
	ruled.permission.setSourcePolicy(() => ({ decision: "allow" }));
	expect(await ruled.bash("npm publish")).toBeUndefined();
});

it("names the effect, and the mode that allows it, when nobody can be asked", async () => {
	const reply = await session("workspace", { hasUI: false }).bash("npm publish");
	expect(reply?.reason).toMatch(/publishing/);
	expect(reply?.reason).toMatch(/--permission-mode full/);
});
