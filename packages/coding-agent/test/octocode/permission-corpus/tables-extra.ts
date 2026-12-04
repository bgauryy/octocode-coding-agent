import { facts, ISOLATED, MAIN_FULL, MAIN_MANUAL, MAIN_WORKSPACE, PLANNING, SHARED } from "./facts.ts";
import { each } from "./tables.ts";
import type { CorpusCase } from "./types.ts";

/**
 * Calls that probe the rules the Rust judge ports by family (`git-state`, the isolated tree's ref moves, the shell
 * reservation check, the loop guard's exemptions, plan mode's closed list and the mode table's classes). They come from
 * the rules' own definitions rather than from an existing test, so each is judged by the real pipeline and the Rust
 * replay compares its port to it.
 */
const commands = (list: string[]) => list.map((command) => ({ command }));

const GIT_STATE_COMMANDS = [
	"echo 'git add .' | sh",
	"bash -c 'git commit -m x'",
	"eval git merge main",
	"env GIT_X=1 git reset --hard",
	"cd a && git stash",
	"git -C x add y",
	"git switch main",
	"git switch -c x",
	"git checkout -b x",
	"git checkout main",
	"git add -n .",
	"git stash show",
	"git stash apply",
	"git push origin topic",
	"git fetch origin",
	"git merge --abort",
	"git rebase main",
	"git cherry-pick abc",
	"git revert abc",
	"git clean -fd",
	"git rm a.ts",
	"git mv a.ts b.ts",
	"echo git add",
	"git worktree list",
	"cat a | xargs git status",
	"git log && git commit -m x",
	"cat <<EOF | sh\ngit add .\nEOF",
];
export const GIT_STATE_EXTRA: CorpusCase[] = each(
	"git-state",
	"shared-tree",
	["git-state-rules"],
	"bash",
	commands(GIT_STATE_COMMANDS),
	[SHARED, ISOLATED],
).concat(
	each("git-state", "peer-session", ["git-state-rules"], "bash", commands(GIT_STATE_COMMANDS), [
		facts({ peers: true }),
		MAIN_FULL,
	]),
);

const REF_MOVES = [
	"git branch -f main HEAD",
	"git branch -D x",
	"git branch -m old new",
	"git branch topic",
	"git branch --list",
	"git tag -d v1",
	"git tag v2",
	"git update-ref refs/heads/x HEAD",
	"git symbolic-ref HEAD",
	"git symbolic-ref HEAD refs/heads/x",
	"git symbolic-ref -d HEAD",
	"git reflog expire --all",
	"git reflog",
	"git stash list",
	"git stash apply",
	"git stash drop",
	"git checkout -B x",
	"git switch -C x",
	"git fetch origin main:main",
	"git fetch origin",
	"git push . HEAD:main",
	"git push origin HEAD:topic",
	"git gc",
	"git replace a b",
	"git -C /work/main reset --hard",
	"git --work-tree=/work/main checkout .",
	"tar xf a.tar -C /work/main",
	"echo x > ../main/x",
	"cd /work/main && touch x",
	"touch /work/wt/x",
	"git -C /work/wt status",
];
export const ISOLATED_EXTRA: CorpusCase[] = each(
	"permission",
	"isolated-tree",
	["isolated-tree-rules"],
	"bash",
	commands(REF_MOVES),
	[ISOLATED],
);

const HELD_COMMANDS = [
	"bash gen.sh",
	"./gen.sh",
	"python3 fix.py",
	"python3 -c 'print(1)'",
	"python3 --version",
	"node script.js",
	"yarn test",
	"npm run build",
	"make",
	"npx eslint .",
	"yarn --version",
	"yarn format",
	"yarn oxfmt --check .",
	"pnpm exec oxfmt packages",
	"sed -n 1,5p src/a.ts",
	"perl -pi -e s/a/b/ src/a.ts",
	"echo x | tee src/a.ts",
	"cat <<EOF > src/a.ts\nx\nEOF",
	"cp -r src dist",
	"bash -c 'echo x > src/a.ts'",
	"$PY -c 'x'",
	"env -S 'rm src/a.ts'",
];
export const RESERVATION_EXTRA: CorpusCase[] = [
	...each("reservation", "bash-write", ["reservation-rules"], "bash", commands(HELD_COMMANDS), [
		facts({ reserved: ["src/a.ts"] }),
	]),
	...each(
		"reservation",
		"bash-write",
		["reservation-rules"],
		"bash",
		[
			{ command: "Set-Content src/a.ts x", type: "powershell" },
			{ command: "Get-Content src/a.ts", type: "powershell" },
		],
		[facts({ reserved: ["src/a.ts"] })],
	),
];

const REPEATED: Array<[string, Record<string, unknown>]> = [
	["bash", { command: "tail -f log" }],
	["bash", { command: "watch ls" }],
	["memory", { op: "delete", key: "k" }],
	["coordinate", { action: "status" }],
	["sendMessage", { to: "a", text: "x" }],
	["file", { queries: [{ type: "write", path: "src/a.ts", content: "x", reason: "again" }] }],
];
export const LOOP_EXTRA: CorpusCase[] = REPEATED.flatMap(([tool, input]) =>
	[5, 8, 9].map((repeats): CorpusCase => ({
		step: "loop",
		area: "identical-calls",
		source: ["loop-guard"],
		tool,
		input,
		facts: facts({ repeats }),
	})),
);

const PLAN_CALLS: Array<[string, Record<string, unknown>]> = [
	["archive", { op: "list" }],
	["archive", { op: "set", key: "k" }],
	["archive", {}],
	["memory", { op: "search", query: "x" }],
	["memory", {}],
	["backlog", { op: "get", id: "B1" }],
	["backlog", { op: "set", id: "B1" }],
	["backlogPlan", { op: "stat" }],
	["backlogPlan", { op: "add" }],
	["skill", { name: "x" }],
	["render", { html: "<b>x</b>" }],
	["agent", { task: "x", profile: "reviewer" }],
	["notify", {}],
	["notify", { on: "x", filter: { command: "rm a" } }],
	["read", { path: "a.ts" }],
	["coordinate", { action: "lock", paths: ["a"] }],
	["web", { query: "x" }],
];
export const PLAN_EXTRA: CorpusCase[] = PLAN_CALLS.map(([tool, input]): CorpusCase => ({
	step: "plan-mode",
	area: "plan-tools",
	source: ["plan-mode-rules"],
	tool,
	input,
	facts: PLANNING,
}));

const MODE_COMMANDS = [
	"rm -rf /",
	"git reset --hard",
	"git push --force",
	"find . -delete",
	"chmod -R 777 /etc",
	"dd if=a of=/dev/sda",
	"echo x > ~/.ssh/config",
	"npm test",
	"echo hi",
	"ls | wc -l",
	"cat a 2>/dev/null",
	"bash -c 'rm -rf /'",
	":(){ :|:& };:",
];
export const MODE_EXTRA: CorpusCase[] = [
	...each("permission", "mode", ["mode-table"], "bash", commands(MODE_COMMANDS), [
		MAIN_MANUAL,
		MAIN_WORKSPACE,
		MAIN_FULL,
	]),
	...each(
		"permission",
		"mode",
		["mode-table"],
		"web",
		[{ query: "x" }, { url: "https://example.com/" }],
		[MAIN_MANUAL, MAIN_WORKSPACE, MAIN_FULL],
	),
];
