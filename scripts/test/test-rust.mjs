#!/usr/bin/env node
// `test:rust`: the Rust workspace tests, run as one suite of `yarn test`. Run `yarn test:rust -- <cargo args>` to pass arguments to `cargo test`; `yarn test` forwards none.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runCargo } from "./cargo-lock.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const status = await runCargo(["test", "--workspace", ...process.argv.slice(2)], {
	cwd: repoRoot,
	label: "yarn test:rust (cargo test --workspace)",
});
if (status === "missing") {
	console.error("test-rust: cargo not found on PATH. Rust is required; install it from https://rustup.rs and retry.");
	process.exit(1);
}
process.exit(status);
