import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const syncVersionsScript = fileURLToPath(new URL("./sync-versions.js", import.meta.url));

async function writeManifest(root, relativeDirectory, manifest) {
	const directory = join(root, relativeDirectory);
	await mkdir(directory, { recursive: true });
	await writeFile(join(directory, "package.json"), `${JSON.stringify(manifest, null, "\t")}\n`);
}

async function readManifest(root, relativeDirectory) {
	return JSON.parse(await readFile(join(root, relativeDirectory, "package.json"), "utf8"));
}

function runSyncVersions(root) {
	return spawnSync(process.execPath, [syncVersionsScript, join(root, "packages")], {
		cwd: root,
		encoding: "utf8",
	});
}

// #10865: caret ranges allowed older agents to install incompatible newer workspace dependencies.
test("enforces lockstep across published and private workspaces, preserves independent workspaces, and syncs Cargo.toml + Cargo.lock", async () => {
	const root = await mkdtemp(join(tmpdir(), "octocode-sync-versions-"));
	try {
		await writeManifest(root, "packages/ai", {
			name: "@octocodeai/octocode-ai",
			version: "2.0.0",
			private: true,
		});
		await writeManifest(root, "packages/coding-agent", {
			name: "@octocodeai/octocode-agent",
			version: "2.0.0",
			dependencies: {
				"@octocodeai/octocode-ai": "^2.0.0",
			},
			devDependencies: {
				"@octocodeai/octocode-ai": "~1.0.0",
			},
			optionalDependencies: {
				"@octocodeai/octocode-ai": "1.0.0",
			},
		});
		await writeManifest(root, "packages/evals", {
			name: "@octocodeai/octocode-evals",
			version: "2.0.0",
			private: true,
			dependencies: {
				"@octocodeai/octocode-agent": "^1.0.0",
				"legacy-ai-alias": "npm:@octocodeai/octocode-ai@1.0.0",
			},
		});
		await writeManifest(root, "packages/octocode-agentic-testkit", {
			name: "@octocodeai/octocode-agentic-testkit",
			version: "0.2.0",
		});
		await writeManifest(root, "packages/octocode-agentic-simulator", {
			name: "@octocodeai/octocode-agentic-simulator",
			version: "0.1.0",
			private: true,
		});
		await writeManifest(root, "packages/coding-agent/install-lock", {
			name: "generated-install-lock",
			version: "0.0.0",
			private: true,
			dependencies: {
				"@octocodeai/octocode-agent": "^1.0.0",
			},
		});
		await writeFile(
			join(root, "Cargo.toml"),
			`[workspace]\nmembers = ["crates/*"]\n\n[workspace.package]\nedition = "2024"\nversion = "0.1.0"\nlicense = "MIT"\n\n[workspace.dependencies]\nserde = { version = "1.0.219" }\n`,
		);
		await writeFile(
			join(root, "Cargo.lock"),
			`version = 4\n\n[[package]]\nname = "octocode-tui"\nversion = "0.1.0"\ndependencies = [\n "serde",\n]\n\n[[package]]\nname = "serde"\nversion = "1.0.219"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n`,
		);

		const result = runSyncVersions(root);
		assert.equal(result.status, 0, result.stderr);

		const agentManifest = await readManifest(root, "packages/coding-agent");
		for (const section of ["dependencies", "devDependencies", "optionalDependencies"]) {
			assert.equal(agentManifest[section]["@octocodeai/octocode-ai"], "2.0.0");
		}
		const evalsManifest = await readManifest(root, "packages/evals");
		assert.equal(evalsManifest.dependencies["@octocodeai/octocode-agent"], "2.0.0");
		assert.equal(evalsManifest.dependencies["legacy-ai-alias"], "npm:@octocodeai/octocode-ai@1.0.0");
		assert.equal((await readManifest(root, "packages/octocode-agentic-testkit")).version, "0.2.0");
		assert.equal((await readManifest(root, "packages/octocode-agentic-simulator")).version, "0.1.0");
		const generatedManifest = await readManifest(root, "packages/coding-agent/install-lock");
		assert.equal(generatedManifest.dependencies["@octocodeai/octocode-agent"], "^1.0.0");

		const syncedCargoToml = await readFile(join(root, "Cargo.toml"), "utf8");
		assert.match(syncedCargoToml, /\[workspace\.package\][\s\S]*?version = "2\.0\.0"/);
		assert.match(syncedCargoToml, /serde = \{ version = "1\.0\.219" \}/);
		const syncedCargoLock = await readFile(join(root, "Cargo.lock"), "utf8");
		assert.match(syncedCargoLock, /name = "octocode-tui"\nversion = "2\.0\.0"/);
		assert.match(syncedCargoLock, /name = "serde"\nversion = "1\.0\.219"/);

		const alreadySynced = runSyncVersions(root);
		assert.equal(alreadySynced.status, 0, alreadySynced.stderr);
		assert.match(alreadySynced.stdout, /All inter-package dependencies are already in sync/);

		// Private lockstep package drifting out of sync must also fail lockstep check.
		await writeManifest(root, "packages/evals", {
			name: "@octocodeai/octocode-evals",
			version: "9.9.9",
			private: true,
		});
		const lockstepFailure = runSyncVersions(root);
		assert.equal(lockstepFailure.status, 1, lockstepFailure.stderr);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
