#!/usr/bin/env node
/**
 * Publishes `@octocodeai/octocode-agent-<os>-<arch>` platform packages and `@octocodeai/octocode-agent`.
 * Run through `yarn run publish` (or `publish:dry`), which builds and checks first. Every gate runs before anything
 * reaches npm: one agent release target, a clean tree, the exact dependency versions on npm, staged platform binaries,
 * a verified tarball with a clean manifest, and a real install and session from that tarball + local platform tarball.
 * `--use name@version` tries another dependency version in a dry run. `--allow-partial-platforms` allows a partial OS publish.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import semver from "semver";
import { execNpmSync } from "../lib/npm-command.mjs";
import { codingAgentName } from "./coding-agent-smoke.mjs";
import { runPublishPreflight } from "./publish-preflight.mjs";
import { packInto, resolveRegistryDependencies, stagePublishTarball } from "./publish-stage.mjs";
import { getPublicWorkspacePackages, INDEPENDENT_PACKAGES } from "./release-packages.mjs";
import {
	canStageHostPlatformPackage,
	discoverStagedPlatformPackages,
	platformPackageName,
	stagePlatformPackage,
} from "./stage-platform-packages.mjs";

const { values } = parseArgs({
	options: {
		"dry-run": { type: "boolean", default: false },
		"allow-partial-platforms": { type: "boolean", default: false },
		use: { type: "string", multiple: true, default: [] },
	},
});
const dryRun = values["dry-run"];
const allowPartialPlatforms = values["allow-partial-platforms"];
if (values.use.length > 0 && !dryRun) throw new Error("--use only tries versions; it is allowed only with --dry-run");

function viewPackage(name, version) {
	try {
		const output = execNpmSync(["view", `${name}@${version}`, "--json"], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		return output.trim() ? JSON.parse(output) : undefined;
	} catch (error) {
		const output = `${error?.stdout ?? ""}\n${error?.stderr ?? ""}`;
		if (output.includes("E404") || output.includes("404 Not Found")) return undefined;
		throw new Error(`Failed to query ${name}@${version}\n${output}`, { cause: error });
	}
}

function refuse(reason) {
	console.error(`\nNot publishing: ${reason}`);
	process.exit(1);
}

function publishArgsForTarball(tarballPath, version) {
	const args = ["publish", tarballPath, "--access", "public", "--ignore-scripts"];
	// A prerelease must never become `latest`.
	if (semver.prerelease(version)) args.push("--tag", "next");
	// npm attests provenance only from a supported CI with an OIDC token, and only for a public repository.
	if (process.env.ACTIONS_ID_TOKEN_REQUEST_URL && process.env.OCTOCODE_NPM_PROVENANCE !== "0") {
		args.push("--provenance");
	}
	if (dryRun) args.push("--dry-run");
	return args;
}

const repoRoot = process.cwd();
const releasePackages = getPublicWorkspacePackages().filter((pkg) => !INDEPENDENT_PACKAGES.has(pkg.name));
if (releasePackages.length !== 1 || releasePackages[0].name !== codingAgentName)
	refuse(
		`expected ${codingAgentName} as the sole agent release target, found: ${releasePackages.map((pkg) => pkg.name).join(", ")}`,
	);
const [pkg] = releasePackages;
console.log(`Publishing ${pkg.name}@${pkg.version}${dryRun ? " (dry run)" : ""}\n`);

const dirty = execFileSync("git", ["status", "--porcelain"], { cwd: repoRoot, encoding: "utf8" }).trim();
if (dirty) {
	if (!dryRun) refuse("the working tree has uncommitted changes. Commit them so the release matches its tag.");
	console.log(`Warning: uncommitted changes (${dirty.split("\n").length} files); a real publish refuses this.`);
}
if (!dryRun) {
	try {
		const user = execNpmSync(["whoami"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
		console.log(`npm user: ${user}`);
	} catch {
		refuse("not logged in to npm. Run: npm login");
	}
}
if (viewPackage(pkg.name, pkg.version)) {
	const message = `${pkg.name}@${pkg.version} is already on npm. Bump the version first.`;
	if (!dryRun) refuse(message);
	console.log(`Warning: ${message}`);
}
if (!existsSync(join(pkg.directory, "dist", "bundle", "octocode.js")))
	refuse(`${pkg.directory}/dist is not built. Run: yarn run build`);

const manifest = JSON.parse(readFileSync(join(pkg.directory, "package.json"), "utf8"));
const registry = { ...manifest.octocodeRelease?.registry };
for (const use of values.use) {
	const at = use.lastIndexOf("@");
	const name = use.slice(0, at);
	if (at <= 0 || !Object.hasOwn(registry, name))
		throw new Error(`--use needs a name from octocodeRelease.registry: ${use}`);
	registry[name] = use.slice(at + 1);
}
const { packages: mapping, missing } = resolveRegistryDependencies(registry, viewPackage);
if (missing.length > 0)
	refuse(
		`these dependency versions are not on npm yet: ${missing.join(", ")}. Publish them first, or change octocodeRelease.registry in packages/coding-agent/package.json.`,
	);
for (const [name, entry] of Object.entries(mapping)) console.log(`Dependency: ${name}@${entry.version}`);

const declaredPlatforms = manifest.octocodeRelease?.platforms ?? [];
const hostKey = `${process.platform}-${process.arch}`;
let discovered = discoverStagedPlatformPackages({
	root: repoRoot,
	platforms: declaredPlatforms,
	expectedVersion: pkg.version,
});
if (declaredPlatforms.includes(hostKey) && !discovered.staged[hostKey] && canStageHostPlatformPackage(repoRoot)) {
	const stagedHost = stagePlatformPackage({ root: repoRoot });
	console.log(`Staged host platform package: ${stagedHost.name}@${stagedHost.version}`);
	discovered = discoverStagedPlatformPackages({
		root: repoRoot,
		platforms: declaredPlatforms,
		expectedVersion: pkg.version,
	});
}
if (discovered.mismatched.length > 0) {
	refuse(`invalid or stale staged platform packages:\n  ${discovered.mismatched.join("\n  ")}`);
}

const destination = mkdtempSync(join(tmpdir(), "octocode-publish-"));
try {
	const platformVersions = {};
	const localPlatformTarballs = {};
	const platformsToPublish = [];
	const missingPlatforms = [];

	for (const key of declaredPlatforms) {
		const platformName = platformPackageName(key);
		const onNpm = viewPackage(platformName, pkg.version);
		const localStage = discovered.staged[key];
		if (localStage) {
			const packedPlatform = packInto(localStage.directory, destination);
			localPlatformTarballs[key] = packedPlatform.path;
			platformVersions[key] = pkg.version;
			if (onNpm) {
				console.log(`Platform: ${platformName}@${pkg.version} (already on npm; local tarball used for preflight)`);
			} else {
				platformsToPublish.push({ key, name: platformName, version: pkg.version, tarballPath: packedPlatform.path });
				console.log(
					`Platform: ${platformName}@${pkg.version} (staged, ${(packedPlatform.size / 1048576).toFixed(1)} MB packed)`,
				);
			}
		} else if (onNpm) {
			platformVersions[key] = pkg.version;
			console.log(`Platform: ${platformName}@${pkg.version} (on npm)`);
		} else {
			missingPlatforms.push(key);
		}
	}

	if (declaredPlatforms.length > 0 && Object.keys(platformVersions).length === 0) {
		refuse(
			`none of the declared platform packages (${declaredPlatforms.join(", ")}) are staged in dist/platform-packages/ or published on npm. Build Rust binaries with \`yarn build:rust\` first.`,
		);
	}
	if (missingPlatforms.length > 0) {
		const included = Object.keys(platformVersions).join(", ");
		const summary = `partial platform set [${included}]; missing [${missingPlatforms.join(", ")}]`;
		if (!dryRun && !allowPartialPlatforms) {
			refuse(
				`${summary}. Stage all platforms under dist/platform-packages/ (yarn run stage:platform-package --target <triple>), publish them to npm first, or pass --allow-partial-platforms to publish only [${included}].`,
			);
		}
		console.log(`Warning: ${summary}`);
	}

	const stripBundledHostRust = Object.keys(platformVersions).length > 0;
	const { packed, projectDocs, rewrittenLinks } = stagePublishTarball({
		packageDirectory: pkg.directory,
		packagePath: "packages/coding-agent",
		docsDirectory: join(repoRoot, "docs"),
		mapping,
		destination,
		platformVersions: declaredPlatforms.length > 0 ? platformVersions : undefined,
		stripBundledHostRust,
	});
	console.log(
		`\nTarball: ${packed.files.length} files, ${(packed.size / 1048576).toFixed(1)} MB packed, ${(packed.unpackedSize / 1048576).toFixed(1)} MB unpacked; ${projectDocs} project docs included; ${rewrittenLinks} documentation links re-pointed`,
	);

	console.log("\nInstalling the tarball from npm and running a real session...");
	const { failures, warnings } = await runPublishPreflight(packed.path, { localPlatformTarballs });
	for (const warning of warnings) console.log(`Warning: ${warning}`);
	if (failures.length > 0) refuse(`the installed package failed its checks:\n  ${failures.join("\n  ")}`);
	console.log("Install, platform binary resolution, session and native helper checks passed.\n");

	for (const platformPkg of platformsToPublish) {
		console.log(`Publishing ${platformPkg.name}@${platformPkg.version}${dryRun ? " (dry run)" : ""}...`);
		execNpmSync(publishArgsForTarball(platformPkg.tarballPath, platformPkg.version), { stdio: "inherit" });
	}

	execNpmSync(publishArgsForTarball(packed.path, pkg.version), { stdio: "inherit" });
	if (!dryRun) {
		const published = viewPackage(pkg.name, pkg.version);
		if (!published) console.log("Warning: npm does not list the new version yet; it can take a minute.");
		console.log(`\nPublished ${pkg.name}@${pkg.version}. Install with: npm install -g ${pkg.name}`);
	}
} finally {
	rmSync(destination, { force: true, recursive: true });
}
