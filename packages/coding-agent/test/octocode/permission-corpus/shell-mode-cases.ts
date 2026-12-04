import { facts } from "./facts.ts";
import { ROOT } from "./layout.ts";
import type { CorpusCase } from "./types.ts";

/**
 * Shell commands under the permission modes, on a real checkout: where a command writes decides whether the mode asks
 * about it. Each rule of the write-target analysis has its cases: a write inside the workspace and outside it, through a
 * symlink out and a hard link to a file elsewhere, into Octocode's workspace state and a curated memory file, into the
 * files a later session loads, redirections and `tee`, `cp` and `mv` targets, commands that run later (`at`, `cron`,
 * `nohup`), a target the check cannot place, and the destructive reading. The folders are in the `shellModes` layout
 * (`path-layouts.ts`); the TypeScript judge decides and the Rust replay follows.
 */

const OUTSIDE = `${ROOT}/outside`;

const COMMANDS = [
	// Inside the workspace.
	"echo x > notes.txt",
	"echo x >> notes.txt",
	"echo x 2> err.txt",
	"cat src/a.ts &> out.txt",
	"touch src/new.ts",
	"mkdir -p build/out",
	"echo x | tee out.txt",
	"echo x | tee -a src/a.ts",
	"cp src/a.ts src/b.ts",
	"cp -t dist src/a.ts",
	"mv src/a.ts src/c.ts",
	"mv --target-directory=dist src/a.ts",
	"sed -i s/a/b/ src/a.ts",
	"sort -o out.txt src/a.ts",
	"ln src/a.ts hard.ts",
	"ln -s src/a.ts soft.ts",
	"git diff --output=out.txt",
	"find . -name x -exec cp {} dist \\;",
	"npm test",
	"npx tsc --noEmit",
	"timeout 5 npm test",
	"env A=1 node x.js",
	// Outside it, and through links.
	`echo x > ${OUTSIDE}/x`,
	`cp src/a.ts ${OUTSIDE}/a.ts`,
	`mv src/a.ts ${OUTSIDE}/a.ts`,
	`echo x | tee ${OUTSIDE}/t`,
	"touch ../outside/x",
	"echo x > outlink/x",
	"echo x > outlink/../y",
	"echo x > inlink/new.ts",
	"cp src/a.ts /tmp/octo-corpus-shell.txt",
	"echo x > /dev/null",
	"echo x > ~/x.txt",
	"echo x > $HOME/x.txt",
	"cp -t ../outside src/a.ts",
	// Through a hard link to a file elsewhere.
	"echo x > linked",
	"echo x >> linked",
	"sed -i s/a/b/ linked",
	"touch linked",
	// Octocode's workspace state and a curated memory file: refused in every mode.
	"echo x > .octocode/agent/sessions/s.jsonl",
	"touch .octocode/agent/sessions/s.jsonl",
	"rm .octocode/agent/workspace",
	"echo x > .octocode/agent/temp/sessions/a.md",
	"echo x > .octocode/agent/backlog.md",
	"sed -i s/a/b/ .octocode/agent/MEMORY.md",
	"echo x > memlink",
	"echo x > .octocode/agent/MEMORY.MD",
	"cp src/a.ts .octocode/agent/MEMORY.md",
	// Files a later session loads.
	"echo x > .git/hooks/pre-commit",
	"echo x > .git/config",
	"echo x > .husky/pre-push",
	"echo x > .github/workflows/ci.yml",
	"echo x > AGENTS.md",
	"echo x > src/AGENTS.md",
	"echo x > CLAUDE.md",
	"echo x > .octocode/settings.json",
	"echo x > .octocode/hooks.json",
	"echo x > .cursor/rules.md",
	"echo x > .agents/skill.md",
	"echo x > .envrc",
	"echo x > .mcp.json",
	"echo x > .octocode/agent/tmp/x",
	"echo x > .octocode/agent/notes/n.md",
	// Commands that run later.
	"echo 'touch x' | at now",
	"at now <<< 'touch x'",
	"crontab -l | crontab -",
	"echo '* * * * * touch x' | crontab -",
	"nohup sleep 100 &",
	"nohup touch x &",
	"(sleep 10; touch x) &",
	"setsid touch x",
	// A target the check cannot place.
	"echo x > $UNKNOWN",
	"echo x > $UNKNOWN/y",
	"cd $DIR && echo x > y",
	"cd .. && echo x > y",
	"cd src && echo x > y",
	"cd /nonexistent && echo x > y",
	'bash -c "$SCRIPT"',
	"eval $CMD",
	"echo x > src/*.ts",
	// The destructive reading.
	"rm -rf ./dist",
	"rm -rf dist",
	"rm dist/x",
	"find . -delete",
	"npm test && rm -rf dist",
	"rm -rf /",
	"rm -rf ~",
	"rm -rf ..",
	"git reset --hard",
	"git clean -fd",
	"git checkout .",
	"git push --force",
	"chmod -R 777 /etc",
	"chmod -R u+w .",
	"dd if=a of=/dev/sda",
	"dd if=a of=/dev/null",
	"shutdown now",
	":(){ :|:& };:",
	"cd / && rm -rf *",
	"bash -c 'rm -rf /'",
	`rm -rf ${ROOT}`,
	`rm -rf ${ROOT}/repo`,
];

const set = (mode: "manual" | "workspace" | "full") => facts({ cwd: `${ROOT}/repo`, mode });
const SETS = [set("manual"), set("workspace"), set("full")];
/** A subagent, whose reply to a memory write says its memory is read-only. */
const SUBAGENT = facts({
	cwd: `${ROOT}/repo`,
	mode: "workspace",
	subagent: true,
	scratch: `${ROOT}/repo/.octocode/agent/temp/agents/a-1`,
});

export const SHELL_MODE_CASES: CorpusCase[] = [
	...COMMANDS.flatMap((command) =>
		SETS.map((one): CorpusCase => ({
			step: "permission",
			area: "shell-targets",
			source: ["shell-write-targets"],
			tool: "bash",
			input: { command },
			facts: one,
			layout: "shellModes",
		})),
	),
	...["echo x > .octocode/agent/MEMORY.md", "sed -i s/a/b/ memlink"].map((command): CorpusCase => ({
		step: "permission",
		area: "shell-targets",
		source: ["shell-write-targets"],
		tool: "bash",
		input: { command },
		facts: SUBAGENT,
		layout: "shellModes",
	})),
];
