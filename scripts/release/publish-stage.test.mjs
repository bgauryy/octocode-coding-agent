import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
	findPackageProblems,
	publishedManifest,
	resolveRegistryDependencies,
	rewriteOutsideLinks,
	stageProjectDocs,
	stagePublishTarball,
} from "./publish-stage.mjs";

const source = {
	name: "@scope/agent",
	version: "1.2.3",
	repository: { type: "git", url: "git+https://github.com/owner/repo.git" },
	scripts: { build: "x" },
	overrides: { a: "1" },
	devDependencies: { vitest: "1.0.0" },
	dependencies: { chalk: "1.0.0", "@scope/private": "1.2.3", photon: "2.0.0", sibling: "link:../sibling" },
	octocodeRelease: { runtime: ["photon"], registry: { sibling: "3.0.0" } },
};

function tree(t, files) {
	const root = mkdtempSync(join(tmpdir(), "publish-stage-test-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	for (const [path, contents] of Object.entries(files)) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), contents);
	}
	return root;
}

const fitPackage = {
	"package.json": JSON.stringify({ name: "x", version: "1.0.0", dependencies: { photon: "2.0.0" } }),
	LICENSE: "MIT",
	"README.md": "# x",
	"dist/bundle/octocode.js": "export {};",
	"dist/bundle/db-writer-worker.js": `export {};${" ".repeat(2000)}`,
	"dist/bundle/archive-index-worker.js": `export {};${" ".repeat(2000)}`,
	"dist/bundle/dir-watch-worker.js": `export {};${" ".repeat(2000)}`,
	"dist/bundle/webview.js": `export {};${" ".repeat(2000)}`,
	"dist/bundle/mermaid.js": `export {};${" ".repeat(2000)}`,
	"dist/bundle/highlight-all.js": `export {};${" ".repeat(2000)}`,
	"dist/bundle/cli.js": 'await import("./octocode.js");',
	"dist/licenses/THIRD_PARTY_NOTICES.md": "# notices",
	"docs/project/FEATURES.md": "# features",
	"dist/native/darwin/prebuilds/darwin-arm64/a.node": "",
	"dist/bundle/vendor/seccomp/x64/apply-seccomp": "",
	"dist/bundle/vendor/seccomp/arm64/apply-seccomp": "",
	"dist/bundle/vendor/java-proxy-agent/srt-proxy-agent.jar": "",
};

test("keeps only what stays outside the bundle and drops development fields", () => {
	const published = publishedManifest(source);
	assert.deepEqual(published.dependencies, { photon: "2.0.0", sibling: "link:../sibling" });
	for (const field of ["scripts", "overrides", "devDependencies", "octocodeRelease"])
		assert.equal(published[field], undefined);
	assert.equal(source.dependencies.chalk, "1.0.0", "the source manifest is not changed");
});

test("populates optionalDependencies from octocodeRelease.platforms and filters by platformVersions", () => {
	const withPlatforms = {
		...source,
		octocodeRelease: {
			...source.octocodeRelease,
			platforms: ["darwin-arm64", "linux-x64", "win32-x64"],
		},
	};
	assert.deepEqual(publishedManifest(withPlatforms).optionalDependencies, {
		"@octocodeai/octocode-agent-darwin-arm64": "1.2.3",
		"@octocodeai/octocode-agent-linux-x64": "1.2.3",
		"@octocodeai/octocode-agent-win32-x64": "1.2.3",
	});
	assert.deepEqual(
		publishedManifest(withPlatforms, { platformVersions: { "darwin-arm64": "1.2.3" } }).optionalDependencies,
		{ "@octocodeai/octocode-agent-darwin-arm64": "1.2.3" },
	);
	assert.equal(publishedManifest(withPlatforms, { platformVersions: {} }).optionalDependencies, undefined);
});

test("stagePublishTarball strips dist/native/rust while preserving terminal helper prebuilds", (t) => {
	const integrity = `sha512-${Buffer.alloc(64, 1).toString("base64")}`;
	const repo = tree(t, {
		"docs/FEATURES.md": "# features",
		"packages/agent/package.json": JSON.stringify({
			name: "@octocodeai/octocode-agent",
			version: "1.2.3",
			repository: { type: "git", url: "git+https://github.com/owner/repo.git" },
			files: ["dist", "docs", "LICENSE", "README.md"],
			dependencies: { photon: "2.0.0" },
			octocodeRelease: {
				platforms: ["darwin-arm64", "linux-x64"],
				runtime: ["photon"],
				registry: {},
			},
		}),
		"packages/agent/LICENSE": "MIT",
		"packages/agent/README.md": "# x",
		"packages/agent/docs/guide.md": "# guide",
		"packages/agent/dist/bundle/octocode.js": "export {};",
		"packages/agent/dist/bundle/db-writer-worker.js": `export {};${" ".repeat(2000)}`,
		"packages/agent/dist/bundle/archive-index-worker.js": `export {};${" ".repeat(2000)}`,
		"packages/agent/dist/bundle/dir-watch-worker.js": `export {};${" ".repeat(2000)}`,
		"packages/agent/dist/bundle/webview.js": `export {};${" ".repeat(2000)}`,
		"packages/agent/dist/bundle/mermaid.js": `export {};${" ".repeat(2000)}`,
		"packages/agent/dist/bundle/highlight-all.js": `export {};${" ".repeat(2000)}`,
		"packages/agent/dist/bundle/cli.js": 'await import("./octocode.js");',
		"packages/agent/dist/licenses/THIRD_PARTY_NOTICES.md": "# notices",
		"packages/agent/dist/native/darwin/prebuilds/darwin-arm64/helper.node": "helper",
		"packages/agent/dist/native/rust/darwin-arm64/octocode-core.node": "big-rust-addon",
		"packages/agent/dist/native/rust/darwin-arm64/octocode-tui": "big-rust-tui",
		"packages/agent/dist/bundle/vendor/seccomp/x64/apply-seccomp": "",
		"packages/agent/dist/bundle/vendor/seccomp/arm64/apply-seccomp": "",
		"packages/agent/dist/bundle/vendor/java-proxy-agent/srt-proxy-agent.jar": "",
	});
	const outDir = join(repo, "out");
	mkdirSync(outDir);
	const { manifest, packed } = stagePublishTarball({
		packageDirectory: join(repo, "packages/agent"),
		packagePath: "packages/agent",
		docsDirectory: join(repo, "docs"),
		mapping: { photon: { version: "2.0.0", integrity, sourceRevision: "abcdef12" } },
		destination: outDir,
		platformVersions: { "darwin-arm64": "1.2.3" },
		stripBundledHostRust: true,
	});
	assert.deepEqual(manifest.optionalDependencies, { "@octocodeai/octocode-agent-darwin-arm64": "1.2.3" });
	const entries = execFileSync("tar", ["-tzf", packed.path], { encoding: "utf8" }).split("\n");
	assert.ok(entries.some((entry) => entry.endsWith("dist/native/darwin/prebuilds/darwin-arm64/helper.node")));
	assert.ok(!entries.some((entry) => entry.includes("dist/native/rust")));
});

test("leaves a manifest without octocodeRelease alone", () => {
	const plain = { name: "x", dependencies: { a: "1.0.0" } };
	assert.equal(publishedManifest(plain), plain);
});

test("rejects a release dependency that is not declared", () => {
	assert.throws(
		() => publishedManifest({ ...source, octocodeRelease: { runtime: ["absent"], registry: {} } }),
		/absent, which is not a dependency/,
	);
});

test("reports every dependency version missing from npm", () => {
	const view = (name) => (name === "there" ? { dist: { integrity: "sha512-x" }, gitHead: "abcdef123" } : undefined);
	const { packages, missing } = resolveRegistryDependencies({ there: "1.0.0", gone: "2.0.0", lost: "3.0.0" }, view);
	assert.deepEqual(missing, ["gone@2.0.0", "lost@3.0.0"]);
	assert.deepEqual(packages.there, { version: "1.0.0", integrity: "sha512-x", sourceRevision: "abcdef123" });
});

test("points links that leave the package at the release tag and keeps shipped ones", (t) => {
	const root = tree(t, {
		"README.md": "[root](../../README.md#setup) [doc](docs/a.md) [web](https://x.dev) [here](#top) [src](src/x.ts)",
		"docs/a.md": "[back](../README.md) [up](../../../CONFIG.md) [peer](b.md)",
		"docs/b.md": "b",
	});
	assert.equal(rewriteOutsideLinks(root, source, "packages/agent"), 3);
	const base = "https://github.com/owner/repo/blob/v1.2.3";
	assert.equal(
		readFileSync(join(root, "README.md"), "utf8"),
		`[root](${base}/README.md#setup) [doc](docs/a.md) [web](https://x.dev) [here](#top) [src](${base}/packages/agent/src/x.ts)`,
	);
	assert.equal(
		readFileSync(join(root, "docs/a.md"), "utf8"),
		`[back](../README.md) [up](${base}/CONFIG.md) [peer](b.md)`,
	);
});

test("leaves dated reviews and RFCs out of the shipped docs, and links to them point at the release tag", (t) => {
	const repo = tree(t, {
		"docs/FEATURES.md": "[rfc](RFC_ACP_EXPOSURE.md) [review](WEBVIEW_REVIEW.md#a) [peer](ENTITIES.md)",
		"docs/ENTITIES.md": "e",
		"docs/RFC_ACP_EXPOSURE.md": "rfc",
		"docs/WEBVIEW_REVIEW.md": "review",
		"docs/PROVIDER_PROTOCOL_AUDIT.md": "audit",
		"docs/FEATURE_VALIDATION.md": "validation",
		"docs/FEATURE_COVERAGE.md": "coverage",
		"docs/LIBRARY_ASSESSMENT.md": "assessment",
		"docs/PLUGINS_MODS_HOOKS_CONFORMANCE.md": "conformance",
		"docs/PLUGINS_MODS_HOOKS_ROLLOUT.md": "rollout",
	});
	const root = tree(t, { "docs/guide.md": "[audit](../../../docs/PROVIDER_PROTOCOL_AUDIT.md)" });
	assert.equal(stageProjectDocs(join(repo, "docs"), root, source, "packages/agent"), 2);
	assert.deepEqual(readdirSync(join(root, "docs/project")).sort(), ["ENTITIES.md", "FEATURES.md"]);
	rewriteOutsideLinks(root, source, "packages/agent");
	const base = "https://github.com/owner/repo/blob/v1.2.3";
	assert.equal(
		readFileSync(join(root, "docs/project/FEATURES.md"), "utf8"),
		`[rfc](${base}/docs/RFC_ACP_EXPOSURE.md) [review](${base}/docs/WEBVIEW_REVIEW.md#a) [peer](ENTITIES.md)`,
	);
	assert.equal(readFileSync(join(root, "docs/guide.md"), "utf8"), `[audit](${base}/docs/PROVIDER_PROTOCOL_AUDIT.md)`);
});

test("ships the repository docs with links that work from their new folder", (t) => {
	const repo = tree(t, {
		"docs/FEATURES.md":
			"[peer](ENTITIES.md#a) [own](../packages/agent/docs/guide.md#b) [root](../AGENTS.md) [src](../packages/agent/src/x.ts) [gone](MISSING.md) [web](https://x.dev)",
		"docs/ENTITIES.md": "e",
	});
	const root = tree(t, {
		"README.md": "[features](../../docs/FEATURES.md#c)",
		"docs/guide.md": "[entities](../../../docs/ENTITIES.md) [other](../../../docs/OTHER.md)",
	});
	assert.equal(stageProjectDocs(join(repo, "docs"), root, source, "packages/agent"), 2);
	rewriteOutsideLinks(root, source, "packages/agent");
	const base = "https://github.com/owner/repo/blob/v1.2.3";
	assert.equal(
		readFileSync(join(root, "docs/project/FEATURES.md"), "utf8"),
		`[peer](ENTITIES.md#a) [own](../guide.md#b) [root](${base}/AGENTS.md) [src](${base}/packages/agent/src/x.ts) [gone](${base}/docs/MISSING.md) [web](https://x.dev)`,
	);
	assert.equal(readFileSync(join(root, "README.md"), "utf8"), "[features](./docs/project/FEATURES.md#c)");
	assert.equal(
		readFileSync(join(root, "docs/guide.md"), "utf8"),
		`[entities](./project/ENTITIES.md) [other](${base}/docs/OTHER.md)`,
	);
});

test("accepts a package fit to publish", (t) => {
	assert.deepEqual(findPackageProblems(tree(t, fitPackage)), []);
});

test("names each reason a package must not reach npm", (t) => {
	const root = tree(t, {
		...fitPackage,
		"package.json": JSON.stringify({
			name: "x",
			dependencies: { a: "link:../a", b: "workspace:*" },
			scripts: { x: "y" },
		}),
		"dist/bundle/chunks/a.js": "",
		"dist/bundle/extra.js": "x".repeat(2000),
		"dist/bundle/octocode.js.map": "{}",
		"src/index.ts": "",
		".npmrc": "token",
		"docs/guide.md": "[ok](../README.md#x) [web](https://x.dev) [gone](missing.md#y)",
	});
	rmSync(join(root, "LICENSE"));
	rmSync(join(root, "dist/bundle/db-writer-worker.js"));
	rmSync(join(root, "dist/bundle/dir-watch-worker.js"));
	rmSync(join(root, "dist/bundle/vendor/seccomp/arm64/apply-seccomp"));
	const problems = findPackageProblems(root).join("\n");
	assert.doesNotMatch(problems, /README\.md#x|x\.dev/, "links that resolve or leave the package are not problems");
	for (const expected of [
		"local dependency a",
		"local dependency b",
		"development field in the manifest: scripts",
		"missing LICENSE",
		"missing dist/bundle/db-writer-worker.js",
		"missing dist/bundle/dir-watch-worker.js",
		"missing dist/bundle/vendor/seccomp/arm64/apply-seccomp",
		"the bundle has chunks",
		"more than one code file in the bundle: extra.js",
		"stray file: dist/bundle/octocode.js.map",
		"stray file: .npmrc",
		"source file: src/index.ts",
		"broken documentation link: docs/guide.md -> missing.md#y",
	])
		assert.ok(problems.includes(expected), `expected "${expected}" in:\n${problems}`);
});
