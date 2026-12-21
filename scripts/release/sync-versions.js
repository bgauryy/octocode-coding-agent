#!/usr/bin/env node

/**
 * Validates lockstep versions across all Octocode lockstep workspace packages (published and private),
 * synchronizes `[workspace.package]` in root `Cargo.toml` (plus workspace crate entries in `Cargo.lock`),
 * and pins exact internal dependency versions across workspace manifests.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findPackageDirectories } from "./package-workspaces.mjs";
import { INDEPENDENT_PACKAGES } from "./release-packages.mjs";

const GENERATED_PACKAGE_SUFFIXES = [join("coding-agent", "install-lock")];

export function updateCargoWorkspaceVersion(cargoTomlContent, targetVersion) {
	const sectionRe = /(\[workspace\.package\]\r?\n(?:(?!\[)[^\r\n]*\r?\n)*?version\s*=\s*")([^"]+)(")/;
	const match = sectionRe.exec(cargoTomlContent);
	if (!match) {
		return { updated: cargoTomlContent, previousVersion: undefined, changed: false };
	}
	const previousVersion = match[2];
	if (previousVersion === targetVersion) {
		return { updated: cargoTomlContent, previousVersion, changed: false };
	}
	const updated = cargoTomlContent.replace(sectionRe, `$1${targetVersion}$3`);
	return { updated, previousVersion, changed: true };
}

export function updateCargoLockWorkspaceVersions(cargoLockContent, targetVersion) {
	const blocks = cargoLockContent.split(/(?=^\[\[package\]\]\r?\n)/m);
	const workspaceCrateNames = new Set();
	let changed = false;
	const updatedBlocks = blocks.map((block) => {
		if (!block.startsWith("[[package]]") || /^source\s*=/m.test(block)) {
			return block;
		}
		const nameMatch = /^name\s*=\s*"([^"]+)"/m.exec(block);
		const versionMatch = /^(version\s*=\s*")([^"]+)(")/m.exec(block);
		if (!nameMatch || !versionMatch) {
			return block;
		}
		workspaceCrateNames.add(nameMatch[1]);
		if (versionMatch[2] === targetVersion) {
			return block;
		}
		changed = true;
		return block.replace(/^(version\s*=\s*")([^"]+)(")/m, `$1${targetVersion}$3`);
	});
	let updated = updatedBlocks.join("");
	for (const crateName of workspaceCrateNames) {
		const escaped = crateName.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
		const next = updated.replace(
			new RegExp(`("${escaped}\\s+)\\d+\\.\\d+\\.\\d+[^"]*(")`, "g"),
			`$1${targetVersion}$2`,
		);
		if (next !== updated) {
			updated = next;
			changed = true;
		}
	}
	return { updated, changed, crateCount: workspaceCrateNames.size };
}

function runSync(packageRoot = "packages") {
	const workspaceRoot = dirname(resolve(packageRoot));
	const workspacePackages = findPackageDirectories(packageRoot)
		.filter((directory) => !GENERATED_PACKAGE_SUFFIXES.some((suffix) => directory.endsWith(suffix)))
		.map((directory) => {
			const path = join(directory, "package.json");
			return { data: JSON.parse(readFileSync(path, "utf8")), path };
		});
	const lockstepPackages = workspacePackages.filter(
		(pkg) => typeof pkg.data.version === "string" && !INDEPENDENT_PACKAGES.has(pkg.data.name),
	);
	const versionMap = new Map(workspacePackages.map((pkg) => [pkg.data.name, pkg.data.version]));

	console.log("Current versions:");
	for (const pkg of [...lockstepPackages].sort((a, b) => a.data.name.localeCompare(b.data.name))) {
		console.log(`  ${pkg.data.name}: ${pkg.data.version}${pkg.data.private ? " (private)" : ""}`);
	}

	const versions = new Set(lockstepPackages.map((pkg) => pkg.data.version));
	if (versions.size > 1) {
		console.error("\nERROR: Not all lockstep workspace packages have the same version.");
		console.error("Expected lockstep versioning across Octocode workspaces. Run one of:");
		console.error("  yarn run version:patch");
		console.error("  yarn run version:minor");
		console.error("  yarn run version:major");
		process.exit(1);
	}

	const [targetVersion] = versions;
	console.log("\nAll lockstep workspace packages are at the same version.");

	if (targetVersion) {
		const cargoTomlPath = join(workspaceRoot, "Cargo.toml");
		if (existsSync(cargoTomlPath)) {
			const cargoResult = updateCargoWorkspaceVersion(readFileSync(cargoTomlPath, "utf8"), targetVersion);
			if (cargoResult.changed) {
				writeFileSync(cargoTomlPath, cargoResult.updated);
				console.log(`\nCargo.toml [workspace.package]: ${cargoResult.previousVersion} → ${targetVersion}`);
			}
		}
		const cargoLockPath = join(workspaceRoot, "Cargo.lock");
		if (existsSync(cargoLockPath)) {
			const lockResult = updateCargoLockWorkspaceVersions(readFileSync(cargoLockPath, "utf8"), targetVersion);
			if (lockResult.changed) {
				writeFileSync(cargoLockPath, lockResult.updated);
				console.log(`Cargo.lock: synced ${lockResult.crateCount} workspace crate(s) → ${targetVersion}`);
			}
		}
	}

	let totalUpdates = 0;
	const updatedPackages = new Set();
	for (const pkg of workspacePackages) {
		for (const dependencyType of ["dependencies", "devDependencies", "optionalDependencies"]) {
			const dependencies = pkg.data[dependencyType];
			if (!dependencies) {
				continue;
			}

			for (const [dependencyName, currentSpecifier] of Object.entries(dependencies)) {
				// Registry aliases such as `npm:@octocodeai/octocode-ai@0.1.2` are never workspace-linked,
				// so lockstep bumping them would point at a version that is not published yet.
				const newSpecifier = versionMap.get(dependencyName);
				if (!newSpecifier || currentSpecifier === newSpecifier || String(currentSpecifier).startsWith("workspace:")) {
					continue;
				}

				console.log(`\n${pkg.data.name}:`);
				console.log(
					`  ${dependencyName}: ${currentSpecifier} → ${newSpecifier}${dependencyType === "dependencies" ? "" : ` (${dependencyType})`}`,
				);
				dependencies[dependencyName] = newSpecifier;
				updatedPackages.add(pkg);
				totalUpdates++;
			}
		}
	}

	for (const pkg of updatedPackages) {
		writeFileSync(pkg.path, `${JSON.stringify(pkg.data, null, "\t")}\n`);
	}

	if (totalUpdates === 0) {
		console.log("\nAll inter-package dependencies are already in sync.");
	} else {
		console.log(`\nUpdated ${totalUpdates} dependency version(s).`);
	}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	runSync(process.argv[2] ?? "packages");
}
