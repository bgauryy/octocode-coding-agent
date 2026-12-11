#!/usr/bin/env node
/**
 * Stages a platform-specific npm package (`@octocodeai/octocode-agent-<os>-<arch>`) containing the prebuilt Rust
 * binaries (`bin/octocode-tui` and `octocode-core.node`) so `@octocodeai/octocode-agent` can pull only the user's
 * native binaries through `optionalDependencies` without requiring Cargo/Rust at install time.
 *
 * Usage: node scripts/release/stage-platform-packages.mjs [--out <dir>] [--platform <os>] [--arch <cpu>]
 */
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

export function stagePlatformPackage({
	root = repoRoot,
	outDir,
	platform = process.platform,
	arch = process.arch,
	releaseDir = join(root, "target", "release"),
} = {}) {
	const agentManifest = JSON.parse(readFileSync(join(root, "packages", "coding-agent", "package.json"), "utf8"));
	const key = `${platform}-${arch}`;
	const name = `@octocodeai/octocode-agent-${key}`;
	const binaryName = platform === "win32" ? "octocode-tui.exe" : "octocode-tui";
	const tuiSrc = join(releaseDir, binaryName);
	const addonSrc = join(releaseDir, "octocode-core.node");

	if (!existsSync(tuiSrc)) throw new Error(`Missing Rust TUI binary: ${tuiSrc}. Build with \`yarn build:rust\`.`);
	if (!existsSync(addonSrc)) throw new Error(`Missing Rust core addon: ${addonSrc}. Build with \`yarn build:rust\`.`);

	const targetDir = resolve(outDir ?? join(root, "dist", "platform-packages", `octocode-agent-${key}`));
	rmSync(targetDir, { recursive: true, force: true });
	mkdirSync(join(targetDir, "bin"), { recursive: true });

	const tuiDest = join(targetDir, "bin", binaryName);
	cpSync(tuiSrc, tuiDest);
	if (platform !== "win32") chmodSync(tuiDest, 0o755);
	cpSync(addonSrc, join(targetDir, "octocode-core.node"));

	const licenseSrc = join(root, "LICENSE");
	if (existsSync(licenseSrc)) cpSync(licenseSrc, join(targetDir, "LICENSE"));

	const manifest = {
		name,
		version: agentManifest.version,
		description: `Prebuilt Rust runtime and terminal UI binaries for @octocodeai/octocode-agent (${key})`,
		license: agentManifest.license ?? "MIT",
		repository: agentManifest.repository,
		os: [platform],
		cpu: [arch],
		preferUnplugged: true,
		files: ["bin", "octocode-core.node", "LICENSE", "README.md"],
	};
	writeFileSync(join(targetDir, "package.json"), `${JSON.stringify(manifest, null, "\t")}\n`);
	writeFileSync(
		join(targetDir, "README.md"),
		`# ${name}\n\nPrebuilt native Rust binaries (\`octocode-tui\` and \`octocode-core.node\`) for \`@octocodeai/octocode-agent\` on \`${key}\`.\n`,
	);

	return { name, version: agentManifest.version, directory: targetDir, binary: tuiDest };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const { values } = parseArgs({
		options: {
			out: { type: "string" },
			platform: { type: "string" },
			arch: { type: "string" },
		},
	});
	const staged = stagePlatformPackage({
		outDir: values.out,
		platform: values.platform,
		arch: values.arch,
	});
	console.log(`Staged ${staged.name}@${staged.version} -> ${staged.directory}`);
}
