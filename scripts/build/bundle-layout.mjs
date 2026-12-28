/**
 * The files of `dist/bundle/` and the launchers that choose among them. `build-coding-agent.mjs` writes them;
 * `publish-stage.mjs` checks that every other `.js` there is no larger than a launcher.
 */
import { join } from "node:path";

/**
 * Commands that answer from a small file of their own, given alone on the command line, so they never compile the
 * whole bundle. `src/cli.ts` makes the same choice when it runs from source. `entry` is relative to the package's `src/`.
 */
export const FAST_COMMANDS = [
	{ file: "version.js", entry: join("cli", "version-only.ts"), run: "printVersionOnly", flags: ["--version", "-v"] },
	{ file: "help.js", entry: join("cli", "args", "help-only.ts"), run: "printHelpOnly", flags: ["--help", "-h"] },
	{
		file: "codemode-executor.js",
		entry: join("octocode", "native", "tools", "codemode", "executor.ts"),
		run: "runCodemodeExecutor",
		flags: ["__codemode-executor"],
	},
];

/**
 * The small file a start that may be a terminal session loads before the bundle: it hands over to the native program
 * (`src/cli/native-handover.ts`).
 */
export const HANDOVER = { file: "native-handover.js", entry: join("cli", "native-handover.ts"), run: "handOver" };

/**
 * Large optional modules split out of `octocode.js` into sidecar chunks loaded only on first use:
 * - `webview.js`: the `/web` UI assets and HTML renderers (`@octocodeai/octocode-webview`, ~1.7 MiB)
 * - `mermaid.js`: the locally bundled Mermaid script (~5.6 MiB, loaded only when `/web` opens a diagram doc)
 * - `highlight-all.js`: the full 190+ highlight.js language pack (~1.1 MiB, loaded only for uncommon code fences)
 */
export const LAZY_CHUNKS = ["webview.js", "mermaid.js", "highlight-all.js"];

/** The code files beside the launchers: the bundle, its workers, its lazy sidecars and the fast commands. */
export const BUNDLE_CODE_FILES = new Set([
	"octocode.js",
	"db-writer-worker.js",
	"archive-index-worker.js",
	"dir-watch-worker.js",
	"rm-guard.js",
	...LAZY_CHUNKS,
	...FAST_COMMANDS.map(({ file }) => file),
	HANDOVER.file,
]);

/**
 * Modules a worker file must not bundle: provider SDKs and the terminal UI. A worker compiles and holds everything it
 * bundles, and these arrive only through an import of a hub module (`shared/util.ts`, a package root) where a leaf
 * module would do; the archive-index worker once carried 6 MB of them for 170 KB of its own code.
 */
const WORKER_FOREIGN = [
	/[\\/]packages[\\/](ai|tui)[\\/]/,
	/[\\/]node_modules[\\/](@ai-sdk[\\/]|ai[\\/]|highlight\.js[\\/]|marked[\\/])/,
];

/** The ids among a worker chunk's `moduleIds` that it must not bundle (`WORKER_FOREIGN`). */
export function workerForeignModules(moduleIds) {
	return moduleIds.filter((id) => WORKER_FOREIGN.some((pattern) => pattern.test(id)));
}

/** The oldest Node the package supports (`engines.node` in the coding agent's package.json). */
export const MIN_NODE = [24, 15, 0];

/**
 * Runs before the bundle is imported, in syntax any Node accepts: an older Node would otherwise fail inside the bundle
 * with a syntax or missing-API error.
 */
const NODE_GUARD_LINES = [
	`const [major, minor] = process.versions.node.split(".").map(Number);`,
	`if (major < ${MIN_NODE[0]} || (major === ${MIN_NODE[0]} && minor < ${MIN_NODE[1]})) {`,
	`\tconsole.error(\`Octocode needs Node >= ${MIN_NODE.join(".")} (found \${process.version}). Install the current LTS from https://nodejs.org\`);`,
	"\tprocess.exit(1);",
	"}",
];

/**
 * A launcher: it turns on the compile cache, then imports the bundle and calls `run`. With `fast`, a fast command given
 * alone loads only its own file. The bundle uses top-level await, which require() cannot load.
 */
export function launcherSource(run, fast = [], handover = false) {
	const lines = [
		"#!/usr/bin/env node",
		'import { enableCompileCache } from "node:module";',
		"",
		...NODE_GUARD_LINES,
		"enableCompileCache();",
	];
	const handOver = handover
		? [
				`const code = await (await import("./${HANDOVER.file}")).${HANDOVER.run}(process.argv.slice(2), import.meta.filename);`,
				"if (code !== undefined) process.exit(code);",
			]
		: [];
	if (fast.length === 0)
		return `${[...lines, ...handOver, `const { ${run} } = await import("./octocode.js");`, `await ${run}();`].join("\n")}\n`;
	lines.push("const only = process.argv.length === 3 ? process.argv[2] : undefined;");
	fast.forEach((command, index) => {
		const test = command.flags.map((flag) => `only === ${JSON.stringify(flag)}`).join(" || ");
		lines.push(
			`${index === 0 ? "if" : "else if"} (${test}) await (await import("./${command.file}")).${command.run}();`,
		);
	});
	if (handOver.length > 0) {
		lines.push(
			"else {",
			...handOver.map((line) => `\t${line}`),
			`\tawait (await import("./octocode.js")).${run}();`,
			"}",
		);
	} else lines.push(`else await (await import("./octocode.js")).${run}();`);
	return `${lines.join("\n")}\n`;
}
