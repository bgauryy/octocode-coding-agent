import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const rust = path.join(path.dirname(fileURLToPath(import.meta.url)), "test-rust.mjs");
let root: string;
beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "cargo-lock-"));
	const bin = path.join(root, "bin");
	fs.mkdirSync(bin);
	// A mock cargo that logs when it starts and ends, with a sleep between.
	fs.writeFileSync(
		path.join(bin, "cargo"),
		`#!/bin/sh\necho "start $$" >> "${root}/log"\nsleep 0.6\necho "end $$" >> "${root}/log"\nexit \${MOCK_CARGO_EXIT:-0}\n`,
		{ mode: 0o755 },
	);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function launch(extra: NodeJS.ProcessEnv = {}) {
	const env: NodeJS.ProcessEnv = {
		...process.env,
		PATH: `${path.join(root, "bin")}${path.delimiter}${process.env.PATH}`,
		OCTOCODE_CARGO_LOCK_DIR: path.join(root, "locks", "cargo"),
		OCTOCODE_CARGO_LOCK_HELD: "",
		OCTOCODE_RUN_LOCK: "",
		...extra,
	};
	const child = spawn(process.execPath, [rust], { env, stdio: ["ignore", "pipe", "pipe"] });
	let stderr = "";
	child.stderr.on("data", (chunk) => (stderr += chunk));
	const done = new Promise<{ code: number | null; stderr: () => string }>((resolve) =>
		child.once("close", (code) => resolve({ code, stderr: () => stderr })),
	);
	return { child, done };
}

describe("cargo lock", () => {
	it("serializes two concurrent test:rust runs and names the holder to the waiter", async () => {
		const first = launch({ OCTOCODE_RUN_LOCK_POLL_MS: "50" });
		await new Promise((resolve) => setTimeout(resolve, 300));
		const second = launch();
		const [a, b] = await Promise.all([first.done, second.done]);
		assert.equal(a.code, 0);
		assert.equal(b.code, 0);
		const events = fs
			.readFileSync(path.join(root, "log"), "utf8")
			.trim()
			.split("\n")
			.map((line) => line.split(" ")[0]);
		assert.deepEqual(events, ["start", "end", "start", "end"]);
		assert.match(b.stderr(), /Waiting for the cargo build or test already running.*yarn test:rust.*pid \d+/);
		assert.equal(fs.existsSync(path.join(root, "locks", "cargo")), false);
	});

	it("releases the lock when cargo fails and passes its exit code", async () => {
		const run = await launch({ MOCK_CARGO_EXIT: "3" }).done;
		assert.equal(run.code, 3);
		assert.equal(fs.existsSync(path.join(root, "locks", "cargo")), false);
	});
});
