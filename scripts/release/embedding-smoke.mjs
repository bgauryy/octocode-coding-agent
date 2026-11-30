import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * The local embedding runtime of an installed Octocode: `@huggingface/transformers`, which the archive-index worker
 * imports lazily from `dist/bundle`, and the `onnxruntime-node` native binding it runs on. onnxruntime-node ships builds
 * for these platforms only; elsewhere (Intel Macs, musl Linux) recall falls back to word search by design.
 */
const SUPPORTED = new Set(["darwin-arm64", "linux-x64", "linux-arm64", "win32-x64", "win32-arm64"]);

const isMusl = () => process.platform === "linux" && !process.report?.getReport?.().header?.glibcVersionRuntime;

/** Whether this machine has an embedding runtime build, so an installed Octocode must load it. */
export function embeddingRuntimeSupported() {
	return SUPPORTED.has(`${process.platform}-${process.arch}`) && !isMusl();
}

/**
 * Runs beside the built worker, so `@huggingface/transformers` resolves as the worker's import does; onnxruntime-node
 * resolves from transformers (it is transformers' dependency, not the agent's). A one-node ONNX model (Identity on a
 * float) runs through the native binding: proof that it loads and executes here, with no model download.
 */
const PROBE = `
import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const here = createRequire(import.meta.url);
const packageDirOf = (require, name) => {
	const found = (require.resolve.paths(name) ?? []).map((path) => join(path, name)).find((dir) => existsSync(join(dir, "package.json")));
	if (!found) throw new Error(name + " is not installed where the worker resolves it");
	return found;
};
const transformersDir = packageDirOf(here, "@huggingface/transformers");
const transformers = await import("@huggingface/transformers");
if (typeof transformers.pipeline !== "function") throw new Error("@huggingface/transformers has no pipeline export");
const fromTransformers = createRequire(join(transformersDir, "package.json"));
const ortDir = packageDirOf(fromTransformers, "onnxruntime-node");
const ort = await import(pathToFileURL(fromTransformers.resolve("onnxruntime-node")).href);

const varint = (n) => { const out = []; do { let b = n & 0x7f; n = Math.floor(n / 128); if (n) b |= 0x80; out.push(b); } while (n); return out; };
const field = (num, bytes) => [...varint((num << 3) | 2), ...varint(bytes.length), ...bytes];
const int = (num, n) => [...varint(num << 3), ...varint(n)];
const str = (num, s) => field(num, [...Buffer.from(s)]);
const floatOf = (name) => [...str(1, name), ...field(2, field(1, [...int(1, 1), ...field(2, field(1, int(1, 1)))]))];
const graph = [...field(1, [...str(1, "x"), ...str(2, "y"), ...str(4, "Identity")]), ...str(2, "probe"), ...field(11, floatOf("x")), ...field(12, floatOf("y"))];
const model = Uint8Array.from([...int(1, 7), ...field(7, graph), ...field(8, int(2, 13))]);
const session = await ort.InferenceSession.create(model);
const out = await session.run({ x: new ort.Tensor("float32", Float32Array.from([1.5]), [1]) });
if (out.y?.data?.[0] !== 1.5) throw new Error("onnxruntime-node ran the probe model but returned " + JSON.stringify(out.y?.data));
const version = (dir) => JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version;
console.log(JSON.stringify({ transformers: version(transformersDir), ort: version(ortDir) }));
`;

/** Loads the installed package's embedding runtime and runs its native binding; returns a one-line report, or throws. */
export function smokeTestEmbeddings(packageDirInput, runtime = process.execPath, env = process.env) {
	const packageDir = resolve(packageDirInput);
	const bundleDir = join(packageDir, "dist", "bundle");
	mkdirSync(bundleDir, { recursive: true });
	const probe = join(bundleDir, "octocode-embedding-probe.mjs");
	writeFileSync(probe, PROBE);
	try {
		const output = execFileSync(runtime, [probe], {
			cwd: packageDir,
			env,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			timeout: 60_000,
		});
		const { transformers, ort } = JSON.parse(output.trim().split("\n").at(-1));
		return `Embedding runtime: @huggingface/transformers ${transformers} on onnxruntime-node ${ort} (${process.platform}-${process.arch})`;
	} catch (error) {
		const lines = String(error.stderr || error.message).split("\n");
		const detail = lines.find((line) => /^\w*Error\b|^Error:/.test(line.trim()))?.trim() ?? lines[0];
		throw new Error(
			`Installed Octocode cannot load its embedding runtime on ${process.platform}-${process.arch}: ${detail}`,
			{ cause: error },
		);
	} finally {
		rmSync(probe, { force: true });
	}
}
