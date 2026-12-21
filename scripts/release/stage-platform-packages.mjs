#!/usr/bin/env node
/**
 * Stages a platform-specific npm package (`@octocodeai/octocode-agent-<os>-<arch>`) containing the prebuilt Rust
 * binaries (`bin/octocode-tui` on Unix and `octocode-core.node`) so `@octocodeai/octocode-agent` can pull only the
 * user's native binaries through `optionalDependencies` without requiring Cargo/Rust at install time.
 *
 * Usage:
 *   node scripts/release/stage-platform-packages.mjs [--out <dir>] [--target <rust-triple>] [--platform <os>] [--arch <cpu>]
 */
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

export const SUPPORTED_PLATFORMS = Object.freeze({
	"darwin-arm64": Object.freeze({ os: ["darwin"], cpu: ["arm64"], rustTarget: "aarch64-apple-darwin" }),
	"darwin-x64": Object.freeze({ os: ["darwin"], cpu: ["x64"], rustTarget: "x86_64-apple-darwin" }),
	"linux-arm64": Object.freeze({
		os: ["linux"],
		cpu: ["arm64"],
		libc: ["glibc"],
		rustTarget: "aarch64-unknown-linux-gnu",
	}),
	"linux-x64": Object.freeze({
		os: ["linux"],
		cpu: ["x64"],
		libc: ["glibc"],
		rustTarget: "x86_64-unknown-linux-gnu",
	}),
	"win32-arm64": Object.freeze({ os: ["win32"], cpu: ["arm64"], rustTarget: "aarch64-pc-windows-msvc" }),
	"win32-x64": Object.freeze({ os: ["win32"], cpu: ["x64"], rustTarget: "x86_64-pc-windows-msvc" }),
});

export const RUST_TARGET_TO_PLATFORM = Object.freeze(
	Object.fromEntries(
		Object.entries(SUPPORTED_PLATFORMS).map(([key, meta]) => [
			meta.rustTarget,
			Object.freeze({ key, platform: meta.os[0], arch: meta.cpu[0] }),
		]),
	),
);

export function platformPackageName(key) {
	return `@octocodeai/octocode-agent-${key}`;
}

export function resolvePlatformTarget({ target, platform, arch } = {}) {
	if (target) {
		const mapped = RUST_TARGET_TO_PLATFORM[target];
		if (!mapped) {
			throw new Error(
				`Unsupported Rust target triple "${target}". Expected one of: ${Object.keys(RUST_TARGET_TO_PLATFORM).join(", ")}`,
			);
		}
		if (platform && platform !== mapped.platform) {
			throw new Error(`--platform ${platform} conflicts with --target ${target} (${mapped.platform})`);
		}
		if (arch && arch !== mapped.arch) {
			throw new Error(`--arch ${arch} conflicts with --target ${target} (${mapped.arch})`);
		}
		return { key: mapped.key, platform: mapped.platform, arch: mapped.arch, target };
	}
	const resolvedPlatform = platform ?? process.platform;
	const resolvedArch = arch ?? process.arch;
	return {
		key: `${resolvedPlatform}-${resolvedArch}`,
		platform: resolvedPlatform,
		arch: resolvedArch,
		target: undefined,
	};
}

export function canStageHostPlatformPackage(root = repoRoot, platform = process.platform, arch = process.arch) {
	const key = `${platform}-${arch}`;
	if (!Object.hasOwn(SUPPORTED_PLATFORMS, key)) return false;
	const releaseDir = join(root, "target", "release");
	if (!existsSync(join(releaseDir, "octocode-core.node"))) return false;
	if (platform !== "win32" && !existsSync(join(releaseDir, "octocode-tui"))) return false;
	return true;
}

export function discoverStagedPlatformPackages({
	root = repoRoot,
	platformPackagesDir = join(root, "dist", "platform-packages"),
	platforms = Object.keys(SUPPORTED_PLATFORMS),
	expectedVersion,
} = {}) {
	const staged = {};
	const mismatched = [];
	if (!existsSync(platformPackagesDir)) return { staged, mismatched };

	for (const key of platforms) {
		const directory = join(platformPackagesDir, `octocode-agent-${key}`);
		const manifestPath = join(directory, "package.json");
		if (!existsSync(manifestPath)) continue;
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
		const expectedName = platformPackageName(key);
		if (manifest.name !== expectedName) {
			mismatched.push(`${directory} declares ${manifest.name}, expected ${expectedName}`);
			continue;
		}
		if (expectedVersion && manifest.version !== expectedVersion) {
			mismatched.push(`${manifest.name}@${manifest.version} in ${directory} does not match ${expectedVersion}`);
			continue;
		}
		if (!existsSync(join(directory, "octocode-core.node"))) {
			mismatched.push(`${manifest.name} in ${directory} is missing octocode-core.node`);
			continue;
		}
		if (!key.startsWith("win32-") && !existsSync(join(directory, "bin", "octocode-tui"))) {
			mismatched.push(`${manifest.name} in ${directory} is missing bin/octocode-tui`);
			continue;
		}
		staged[key] = { key, name: manifest.name, version: manifest.version, directory };
	}
	return { staged, mismatched };
}

export function stagePlatformPackage({ root = repoRoot, outDir, platform, arch, target, releaseDir } = {}) {
	const resolved = resolvePlatformTarget({ target, platform, arch });
	const { key } = resolved;
	const resolvedReleaseDir =
		releaseDir ??
		(resolved.target ? join(root, "target", resolved.target, "release") : join(root, "target", "release"));
	const agentManifest = JSON.parse(readFileSync(join(root, "packages", "coding-agent", "package.json"), "utf8"));
	const name = platformPackageName(key);
	const binaryName = resolved.platform === "win32" ? "octocode-tui.exe" : "octocode-tui";
	const tuiSrc = join(resolvedReleaseDir, binaryName);
	const addonSrc = join(resolvedReleaseDir, "octocode-core.node");
	const hasTui = existsSync(tuiSrc);

	// `octocode-tui` is Unix-only; Windows platform packages stage `octocode-core.node` without requiring `octocode-tui.exe`.
	if (!hasTui && resolved.platform !== "win32") {
		throw new Error(`Missing Rust TUI binary: ${tuiSrc}. Build with \`yarn build:rust\`.`);
	}
	if (!existsSync(addonSrc)) {
		throw new Error(`Missing Rust core addon: ${addonSrc}. Build with \`yarn build:rust\`.`);
	}

	const targetDir = resolve(outDir ?? join(root, "dist", "platform-packages", `octocode-agent-${key}`));
	rmSync(targetDir, { recursive: true, force: true });
	mkdirSync(targetDir, { recursive: true });

	let tuiDest = null;
	if (hasTui) {
		mkdirSync(join(targetDir, "bin"), { recursive: true });
		tuiDest = join(targetDir, "bin", binaryName);
		cpSync(tuiSrc, tuiDest);
		if (resolved.platform !== "win32") chmodSync(tuiDest, 0o755);
	}
	cpSync(addonSrc, join(targetDir, "octocode-core.node"));

	const licenseSrc = join(root, "LICENSE");
	if (existsSync(licenseSrc)) cpSync(licenseSrc, join(targetDir, "LICENSE"));

	const platformMeta = SUPPORTED_PLATFORMS[key];
	const files = [...(hasTui ? ["bin"] : []), "octocode-core.node", "LICENSE", "README.md"];
	const manifest = {
		name,
		version: agentManifest.version,
		description: hasTui
			? `Prebuilt Rust runtime and terminal UI binaries for @octocodeai/octocode-agent (${key})`
			: `Prebuilt Rust runtime addon for @octocodeai/octocode-agent (${key})`,
		license: agentManifest.license ?? "MIT",
		repository: agentManifest.repository,
		os: platformMeta ? [...platformMeta.os] : [resolved.platform],
		cpu: platformMeta ? [...platformMeta.cpu] : [resolved.arch],
		...(platformMeta?.libc ? { libc: [...platformMeta.libc] } : {}),
		preferUnplugged: true,
		files,
	};
	writeFileSync(join(targetDir, "package.json"), `${JSON.stringify(manifest, null, "\t")}\n`);
	const shippedSummary = hasTui ? "`octocode-tui` and `octocode-core.node`" : "`octocode-core.node`";
	writeFileSync(
		join(targetDir, "README.md"),
		`# ${name}\n\nPrebuilt native Rust binaries (${shippedSummary}) for \`@octocodeai/octocode-agent\` on \`${key}\`.\n`,
	);

	return { name, key, version: agentManifest.version, directory: targetDir, binary: tuiDest };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const { values } = parseArgs({
		options: {
			out: { type: "string" },
			platform: { type: "string" },
			arch: { type: "string" },
			target: { type: "string" },
		},
	});
	const staged = stagePlatformPackage({
		outDir: values.out,
		platform: values.platform,
		arch: values.arch,
		target: values.target,
	});
	console.log(`Staged ${staged.name}@${staged.version} -> ${staged.directory}`);
}
