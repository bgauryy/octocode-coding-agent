import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { embeddingRuntimeSupported, smokeTestEmbeddings } from "./embedding-smoke.mjs";

// Relative, as a caller may pass it: the probe runs with the package as its working directory.
const repoPackage = "packages/coding-agent";

test("loads the embedding runtime and its native binding the way the built worker resolves them", (t) => {
	if (!embeddingRuntimeSupported()) return t.skip(`no embedding runtime build for ${process.platform}-${process.arch}`);
	const report = smokeTestEmbeddings(repoPackage);
	assert.match(
		report,
		/^Embedding runtime: @huggingface\/transformers \d+\.\d+\.\d+ on onnxruntime-node \d+\.\d+\.\d+ \(/,
	);
});

test("rejects an installed package whose embedding runtime is missing", (t) => {
	if (!embeddingRuntimeSupported()) return t.skip(`no embedding runtime build for ${process.platform}-${process.arch}`);
	const root = mkdtempSync(join(tmpdir(), "octocode-embedding-smoke-test-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const packageDir = join(root, "node_modules", "@octocodeai", "octocode-agent");
	mkdirSync(join(packageDir, "dist", "bundle"), { recursive: true });
	writeFileSync(join(packageDir, "package.json"), '{"name":"@octocodeai/octocode-agent","type":"module"}\n');
	assert.throws(
		() => smokeTestEmbeddings(packageDir),
		/Installed Octocode cannot load its embedding runtime on [\w-]+: Error.*@huggingface\/transformers/,
	);
});
