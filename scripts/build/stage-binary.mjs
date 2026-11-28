#!/usr/bin/env node
/**
 * Stage everything a compiled `octocode` binary reads next to itself (see `src/config.ts`: a Bun binary resolves its
 * package directory to the executable's folder), its research MCP server included (`stage-mcp-servers.mjs`). One owner
 * for `build:binary` and `scripts/build/build-binaries.sh`.
 *
 * Usage: node scripts/build/stage-binary.mjs <output-dir> [--platform <darwin-arm64|linux-x64|windows-x64|...>]
 * Run after `yarn run build` in packages/coding-agent; the platform defaults to this machine.
 */
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { copyNative } from "./copy-native.mjs";
import { stageHostMcpServers } from "./stage-mcp-servers.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const packageDir = join(repoRoot, "packages", "coding-agent");

/** Copy the already-packaged public collection, including references, scripts and assets. */
export function stageCodingAgentSkills(packageDir, target) {
	const require = createRequire(join(packageDir, "package.json"));
	// The package's `exports` do not list `package.json`, so find its folder on the module search path.
	const root = require.resolve
		.paths("octocode-mcp")
		?.map((dir) => join(dir, "octocode-mcp"))
		.find((dir) => existsSync(join(dir, "package.json")));
	if (!root) throw new Error("The octocode-mcp research package is not installed.");
	const source = join(root, "skills");
	const names = readdirSync(source).filter((name) => existsSync(join(source, name, "SKILL.md")));
	if (names.length === 0) throw new Error(`The installed Octocode research package has no skills: ${source}`);
	rmSync(target, { recursive: true, force: true });
	cpSync(source, target, { recursive: true, dereference: true });
	return { source, target, skills: names.sort() };
}

/** `darwin-arm64`, `linux-x64`, `windows-x64`, ... for this machine. */
export function currentPlatform() {
	return `${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`;
}

export function stageBinary(outDir, platform = currentPlatform()) {
	const from = (...parts) => join(packageDir, ...parts);
	const copy = (source, target) => {
		if (!existsSync(source)) throw new Error(`Missing ${source}; build packages/coding-agent first.`);
		cpSync(source, target, { recursive: true, dereference: true });
	};
	mkdirSync(outDir, { recursive: true });
	copy(from("package.json"), join(outDir, "package.json"));
	copy(from("README.md"), join(outDir, "README.md"));
	copy(from("dist", "licenses"), join(outDir, "licenses"));
	copy(from("dist", "bash-parser"), join(outDir, "bash-parser"));
	copy(
		join(repoRoot, "node_modules", "@silvia-odwyer", "photon-node", "photon_rs_bg.wasm"),
		join(outDir, "photon_rs_bg.wasm"),
	);
	mkdirSync(join(outDir, "theme"), { recursive: true });
	for (const file of readdirSync(from("dist", "theme")).filter((name) => name.endsWith(".json")))
		copy(from("dist", "theme", file), join(outDir, "theme", file));
	copy(from("dist", "modes", "interactive", "assets"), join(outDir, "assets"));
	// The whole folder: template.html, template.css, script/ and vendor/ are all read at export time.
	copy(from("dist", "core", "export-html"), join(outDir, "export-html"));
	copy(from("docs"), join(outDir, "docs"));
	// Prompt Markdown and core skills: `getNativeDir` reads `native/` next to the executable (beside `native/<os>/prebuilds`).
	copyNative(from("src", "octocode", "native"), join(outDir, "native"));
	const skills = stageCodingAgentSkills(packageDir, join(outDir, "skills"));
	// The selected architecture's native terminal helpers.
	const native = platform.replace(/^windows-/, "win32-");
	const nativePath = join("native", native.split("-")[0], "prebuilds");
	copy(join(repoRoot, "packages", "tui", nativePath, native), join(outDir, nativePath, native));
	// The research server and its native binary, so the binary runs it without an npm install or a download.
	const servers = stageHostMcpServers(outDir, platform, {
		packageDir,
		defaultConfig: join(repoRoot, "packages", "mcp", "src", "default_mcp_config.json"),
	});
	return { outDir, platform, skills: skills.skills.length, servers };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const [outDir, flag, value] = process.argv.slice(2);
	if (!outDir || (flag && flag !== "--platform")) {
		console.error("Usage: node scripts/build/stage-binary.mjs <output-dir> [--platform <platform>]");
		process.exit(1);
	}
	const staged = stageBinary(resolve(outDir), value ?? currentPlatform());
	console.log(
		`Staged binary assets for ${staged.platform} in ${staged.outDir} (${staged.skills} skills; MCP: ${staged.servers.staged.join(", ")})`,
	);
	for (const name of staged.servers.missing)
		console.warn(
			`${String(name)} is not built here: the ${staged.platform} binary's research server fetches it on first start.`,
		);
}
