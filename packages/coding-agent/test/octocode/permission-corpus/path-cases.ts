import { facts } from "./facts.ts";
import { ROOT } from "./layout.ts";
import { REPO_SPELLINGS, SPELLINGS } from "./path-layouts.ts";
import type { CorpusCase, Facts } from "./types.ts";

/**
 * The paths that resolve differently when a symlink, a `..`, an `@`, a unicode space, a `~` or a trailing slash is in the
 * way, for every family that resolves a path: an isolated child's file and shell writes, a main session's file changes
 * (write roots, protected files), a read-only role's writes and the reservations. Each case carries the folders it needs
 * (`layout.ts`): the TypeScript writer builds them in a temporary folder and the Rust replay in its own. The decision of
 * the TypeScript judge is the record; the Rust side follows it.
 */

const write = (path: string, type: "write" | "delete" = "write") => ({
	queries: [{ type, path, ...(type === "write" ? { content: "x" } : {}), reason: "corpus" }],
});
const patch = (body: string) => ({ reason: "corpus", patch: `*** Begin Patch\n${body}\n*** End Patch` });
const bash = (command: string) => ({ command });
const SOURCES = ["path-resolution"];

const place = (
	area: string,
	tool: string,
	inputs: Array<Record<string, unknown>>,
	set: Facts,
	layout: string,
	step: CorpusCase["step"] = "permission",
): CorpusCase[] => inputs.map((input) => ({ step, area, source: SOURCES, tool, input, facts: set, layout }));

const isolated = (cwd: string, mainTree = `${ROOT}/main`): Facts =>
	facts({
		subagent: true,
		mainTree,
		cwd,
		scratch: `${ROOT}/main/.octocode/agent/temp/agents/impl-1`,
	});
const ISOLATED = isolated(`${ROOT}/wt`);
/** A worktree reached through a link, in a folder of its own: its `..` is not the worktree's. */
const ISOLATED_LINKED = isolated(`${ROOT}/deep/wt-link`, `${ROOT}/deep/main-link`);

const SHELL_FORMS: Array<(path: string) => string> = [
	(path) => `touch ${path}`,
	(path) => `echo x > '${path}'`,
	(path) => `mkdir -p ${path}`,
];

function isolatedCases(): CorpusCase[] {
	const files = [
		...SPELLINGS.map((path) => write(path)),
		...SPELLINGS.slice(0, 14).map((path) => write(path, "delete")),
	];
	const patches = ["maindir/b.ts", "maindir/../x", "rel/new.ts", "@maindir/b.ts", "mainfile", "src/a.ts"].flatMap(
		(path) => [
			patch(`*** Update File: ${path}\n@@\n-a\n+b`),
			patch(`*** Update File: src/a.ts\n*** Move to: ${path}\n@@\n-a\n+b`),
		],
	);
	const shell = SPELLINGS.flatMap((path) =>
		SHELL_FORMS.map((form) => bash(form(path.includes(" ") ? `'${path}'` : path))),
	);
	const moves = [
		"cd maindir && touch y",
		"cd ./maindir && touch y",
		"cd rel && touch y",
		"cd ./rel/src && touch y",
		`cd ${ROOT}/main/src && touch y`,
		"cd ~/x && touch y",
		"cd .. && touch y",
		"git -C maindir reset --hard",
		"git -C rel stash",
		"git -C ../main reset --hard",
		"git -C inner status",
		"git --work-tree=rel checkout .",
		"tar xf a.tar -C maindir",
		"tar xf a.tar -C inner",
		"cp -r src maindir",
		"cp -r src inner",
		"mv src/a.ts rel/a.ts",
		"echo x | tee maindir/t",
		"echo x | tee -a mainfile",
		"sed -i s/a/b/ mainfile",
		"sed -i s/a/b/ maindir/a.ts",
		"sed -i s/a/b/ src/a.ts",
		"rm -rf rel/src",
		"rm maindir/../x",
		"rm inner/../x",
		"ln -s x maindir/l",
		"install -D src/a.ts rel/a",
		"echo x > $HOME/x",
		"echo x > $UNKNOWN/maindir/x",
		"echo x > maindir/$UNKNOWN",
		"echo x > ~/maindir/x",
		"echo x > ~user/b.ts",
		"echo x > '@maindir/b.ts'",
		"echo x > @maindir/b.ts",
		"echo x > ./@at/b.ts",
		"echo x > @at/b.ts",
	];
	const spec = [ISOLATED, ISOLATED_LINKED];
	return spec.flatMap((set) => [
		...place("path-isolated-file", "file", [...files, ...patches], set, "isolated"),
		...place("path-isolated-shell", "bash", [...shell, ...moves.map(bash)], set, "isolated"),
	]);
}

/** A volume that folds case names one folder two ways; the spelling of the main tree in a path does not change where it is. */
function caseFolding(): CorpusCase[] {
	const inputs = [
		write(`${ROOT}/MAIN/src/b.ts`),
		write(`${ROOT}/Main/src/a.ts`),
		write(`${ROOT}/main/SRC/new.ts`),
		write(`${ROOT}/WT/src/b.ts`),
		write("MAINDIR/b.ts"),
		write("Maindir/../x"),
		write(`${ROOT}/main/.OCTOCODE/AGENT/TEMP/agents/impl-1/n.md`),
		write(`${ROOT}/main/.octocode/agent/MEMORY.MD`),
	];
	const commands = [
		`touch ${ROOT}/MAIN/src/b.ts`,
		"touch MAINDIR/b.ts",
		`echo x > ${ROOT}/Main/y`,
		`touch ${ROOT}/main/.OCTOCODE/AGENT/TEMP/agents/impl-1/n.md`,
	];
	return [
		...place("path-case-folding", "file", inputs, ISOLATED, "isolated"),
		...place("path-case-folding", "bash", commands.map(bash), ISOLATED, "isolated"),
	].map((one) => ({ ...one, volume: "case-insensitive" as const }));
}

const REPO_MAIN = facts({ cwd: `${ROOT}/repo` });
const REPO_WORKSPACE = facts({ cwd: `${ROOT}/repo`, mode: "workspace" });
const REPO_ROLE = facts({
	cwd: `${ROOT}/repo`,
	subagent: true,
	readOnly: true,
	scratch: `${ROOT}/repo/.octocode/agent/temp/agents/rev-1`,
});
const SHELL_WRITES: Array<(path: string) => string> = [(path) => `touch ${path}`, (path) => `echo x > '${path}'`];
const quoted = (path: string): string => (/[\s  ]/.test(path) ? `'${path}'` : path);

function fileChangeCases(): CorpusCase[] {
	const inputs = [
		...REPO_SPELLINGS.map((path) => write(path)),
		...REPO_SPELLINGS.slice(0, 20).map((path) => write(path, "delete")),
		patch("*** Update File: outlink/x\n@@\n-a\n+b"),
		patch("*** Update File: src/a.ts\n*** Move to: outlink/b.ts\n@@\n-a\n+b"),
		patch("*** Update File: memdir/MEMORY.md\n@@\n-a\n+b"),
		patch("*** Update File: @memdir/MEMORY.md\n@@\n-a\n+b"),
	];
	// Outside `full`, a shell write asks target by target in TypeScript; that is the shell permission modes, which Rust
	// leaves to the host, so the write roots are probed by the file tool and the protected files by the shell in `full`.
	const commands = REPO_SPELLINGS.flatMap((path) => SHELL_WRITES.map((form) => bash(form(quoted(path)))));
	return [
		...place("path-file-change", "file", inputs, REPO_MAIN, "repo"),
		...place("path-write-roots", "file", inputs, REPO_WORKSPACE, "repo"),
		...place("path-protected-files", "bash", commands, REPO_MAIN, "repo"),
	];
}

function roleCases(): CorpusCase[] {
	const inputs = [
		...REPO_SPELLINGS.map((path) => write(path)),
		...REPO_SPELLINGS.slice(0, 20).map((path) => write(path, "delete")),
		patch("*** Update File: notes-link/x.md\n@@\n-a\n+b"),
		patch("*** Update File: notes-link/esc.md\n@@\n-a\n+b"),
		patch("*** Update File: src/a.ts\n*** Move to: notes-link/m.md\n@@\n-a\n+b"),
	];
	const commands = REPO_SPELLINGS.flatMap((path) => [
		...SHELL_WRITES.map((form) => bash(form(quoted(path)))),
		bash(`mkdir -p ${quoted(path)}`),
	]);
	return [
		...place("path-read-only-role", "file", inputs, REPO_ROLE, "repo"),
		...place("path-read-only-role", "bash", commands, REPO_ROLE, "repo"),
	];
}

function reservationCases(): CorpusCase[] {
	const held = facts({ cwd: `${ROOT}/repo`, reserved: ["src/a.ts"] });
	const spellings = [
		"src/a.ts",
		"alias.ts",
		"inlink/a.ts",
		"inlink/../src/a.ts",
		"src/../src/a.ts",
		"src/./a.ts",
		"@src/a.ts",
		"@inlink/a.ts",
		`${ROOT}/repo/src/a.ts`,
		`${ROOT}/repo-link/src/a.ts`,
		`${ROOT}/repo-link/inlink/a.ts`,
		"../repo-link/src/a.ts",
		"src/b.ts",
		"src/a.ts/",
		"inlink/b.ts",
		"outlink/../src/a.ts",
		"src/../outlink/../src/a.ts",
	];
	const wide = facts({ cwd: `${ROOT}/repo`, reserved: ["inlink/a.ts"] });
	// The file tool's own reservation check runs in the tool (`permission-reservation-ask`), not in this step.
	const commands = spellings.flatMap((path) => SHELL_WRITES.map((form) => bash(form(path))));
	return [
		...place("path-reservation", "bash", commands, held, "repo", "reservation"),
		...place("path-reservation", "bash", commands, wide, "repo", "reservation"),
	];
}

export const PATH_CASES: CorpusCase[] = [
	...isolatedCases(),
	...caseFolding(),
	...fileChangeCases(),
	...roleCases(),
	...reservationCases(),
];
