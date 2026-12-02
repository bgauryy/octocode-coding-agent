#!/usr/bin/env node
// `test:rust`: the Rust workspace tests, run as one suite of `yarn test`. Run `yarn test:rust -- <cargo args>` to pass arguments to `cargo test`; `yarn test` forwards none.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const result = spawnSync("cargo", ["test", "--workspace", ...process.argv.slice(2)], {
	cwd: repoRoot,
	stdio: "inherit",
});
if (result.error?.code === "ENOENT") {
	console.error("test-rust: cargo not found on PATH. Rust is required; install it from https://rustup.rs and retry.");
	process.exit(1);
}
process.exit(result.status ?? 1);
