#!/usr/bin/env node
// `build:offline`: the Rust build, the workspace builds and the agent-prompt generation run side by side. The prompt generator reads
// source through the source resolver (`packages/coding-agent/scripts/source-resolver.ts`), never dist, and no build reads
// what it writes (`copy-native.mjs` skips `prompts/final/`), so it needs no finished build. Each step's output is buffered
// and printed whole when it ends, so the two do not interleave. Exits non-zero when any step fails.
import { spawn } from "node:child_process";
import { stageRustToDist } from "./build-rust-napi.mjs";

const steps = [
	// Rust is required: the addon, `octocode-core` and `octocode-tui` in release. Staging into `dist/native/rust` runs
	// once both parallel steps succeed so `build-coding-agent.mjs`'s `rmSync(dist)` never races with it.
	{ name: "rust", args: ["run", "build:rust"], env: { OCTOCODE_SKIP_DIST_RUST_STAGE: "1" } },
	{
		name: "workspaces",
		args: [
			"workspaces",
			"foreach",
			"--all",
			"--topological-dev",
			"--parallel",
			"--exclude",
			"@octocodeai/octocode-monorepo",
			"run",
			"build",
		],
	},
	{ name: "prompts", args: ["workspace", "@octocodeai/octocode-agent", "run", "generate:prompts", "--fail-open"] },
];

function run({ name, args, env }) {
	const started = performance.now();
	return new Promise((resolve) => {
		const child = spawn("yarn", args, {
			stdio: ["ignore", "pipe", "pipe"],
			env: env ? { ...process.env, ...env } : process.env,
		});
		const chunks = [];
		child.stdout.on("data", (chunk) => chunks.push(chunk));
		child.stderr.on("data", (chunk) => chunks.push(chunk));
		const done = (code) =>
			resolve({ name, code, seconds: (performance.now() - started) / 1000, output: Buffer.concat(chunks) });
		// A spawn failure (no yarn on PATH) is reported as the step's output and fails the build.
		child.on("error", (error) => {
			chunks.push(Buffer.from(`${error.message}\n`));
			done(1);
		});
		child.on("close", (code) => done(code ?? 1));
	});
}

const results = await Promise.all(steps.map(run));
for (const { name, code, seconds, output } of results) {
	process.stdout.write(`\n== ${name} (exit ${code}, ${seconds.toFixed(1)}s) ==\n`);
	process.stdout.write(output);
}
const failed = results.some((result) => result.code !== 0);
if (!failed) stageRustToDist();
process.exitCode = failed ? 1 : 0;
