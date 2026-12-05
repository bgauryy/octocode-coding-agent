import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadSqlite } from "../../../db/src/sqlite.ts";
import { parsedShell } from "../../src/octocode/permission/shell/commands.ts";
import { readOnlyCommand } from "../../src/octocode/permission/shell/read-only.ts";
import { peerDbPath } from "../../src/octocode/shared/home.ts";
import { CONFINE_FLAGS } from "../../src/octocode/team/interpreter-confinement.ts";
import { interpreterRefusal } from "../../src/octocode/team/interpreter.ts";
import { Team } from "../../src/octocode/team/session.ts";
import { registerCollab } from "../../src/octocode/native/tools/coordinate/tool.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

const PACKAGE = path.resolve(import.meta.dirname, "./fixtures/peer-communication");
const SCHEMA = fs.readFileSync(path.join(PACKAGE, "assets/schema.sql"), "utf8");

function seedPeerLease(file: string, target: string): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const { DatabaseSync } = loadSqlite();
	const db = new DatabaseSync(file);
	db.exec(SCHEMA);
	const now = Date.now();
	db.prepare("INSERT INTO workspaces VALUES(?, ?)").run("/w", "/w");
	db.prepare(
		"INSERT INTO sessions (id, workspace, name, vendor, vendorSession, expiresAt) VALUES (?, ?, ?, ?, ?, ?)",
	).run("s1", "/w", "cc", "claude", null, now + 300_000);
	const key = target
		.split("/")
		.filter(Boolean)
		.map((part) => `/${part.toLowerCase()}`)
		.join("");
	db.prepare(
		"INSERT INTO leases (workspace, path, kind, owner, acquiredAt, refreshedAt, expiresAt, reasoning, pathKey) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
	).run("/w", target, "file", "s1", now - 1000, now - 1000, now + 300_000, "editing auth", key);
	db.close();
}

describe("bash script execution confinement under active reservations (F7b)", () => {
	const stops: Array<() => Promise<unknown>> = [];

	beforeEach(() => {
		vi.stubEnv("NODE_OPTIONS", "");
		vi.stubEnv("BASH_ENV", "");
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		for (const stop of stops.splice(0)) await stop();
		fs.rmSync(path.dirname(peerDbPath()), { recursive: true, force: true });
	});

	async function member(db: string, cwd: string) {
		const fake = fakeHost();
		const team = new Team(fake.api, { OCTOCODE_AGENT_DB: db });
		const { reservationGate } = registerCollab(fake.api, team, {
			shellCommands: parsedShell,
			shellReadOnly: readOnlyCommand,
		});
		const ctx = fakeCtx({ cwd });
		await fake.emit("session_start", {}, ctx);
		stops.push(() => fake.emit("session_shutdown", {}, ctx));
		const lock = (paths: string[]) =>
			fake.tools.get("coordinate").execute("c", { action: "lock", paths, reason: "auth" }, undefined, undefined, ctx);
		const gate = (command: string) => reservationGate({ toolName: "bash", input: { command } } as never, ctx);
		return { team, lock, gate };
	}

	const UNCONFINED_SCRIPTS = [
		"node scripts/rewrite.js",
		"node ./scripts/mutate.mjs",
		"python3 fix.py",
		"python scripts/edit.py",
		"ruby scripts/tool.rb",
		"perl scripts/fix.pl",
		"deno run scripts/mod.ts",
		"bash scripts/mutator.sh",
		"sh foo.sh",
		"zsh scripts/bar.zsh",
		"./scripts/codegen.sh",
		"../tools/gen.sh",
		"env node scripts/rewrite.js",
		"timeout 10 python3 fix.py",
		"VAR=1 ./scripts/codegen.sh",
	];

	const SAFE_INTERPRETER_COMMANDS = [
		"node --version",
		"node -v",
		"node --help",
		"python3 --version",
		"python3 -V",
		"python3 --help",
		"ruby --version",
		"perl -v",
		"perl -c scripts/fix.pl",
		"bash --version",
		"sh --help",
		`node ${CONFINE_FLAGS} scripts/inspect.js`,
		`node ${CONFINE_FLAGS} scripts/inspect.js src/a.ts`,
		`timeout 10 node ${CONFINE_FLAGS} scripts/inspect.js`,
		"git status",
		"git diff HEAD",
	];

	const SAFE_GATE_COMMANDS = [...SAFE_INTERPRETER_COMMANDS, 'rg -n foo "$dir"', 'cat "$f"'];

	it.each(UNCONFINED_SCRIPTS)("refuses unconfined script %j in interpreterRefusal", async (command) => {
		const parsed = await parsedShell(command);
		const refusal = interpreterRefusal(command, process.env, parsed);
		expect(refusal, `parsed: ${command}`).toBeDefined();
		expect(refusal?.interpreter).toBe(false);

		const tokRefusal = interpreterRefusal(command, process.env);
		expect(tokRefusal, `tokenizer: ${command}`).toBeDefined();
	});

	it.each(SAFE_INTERPRETER_COMMANDS)("allows safe command %j in interpreterRefusal", async (command) => {
		const parsed = await parsedShell(command);
		expect(interpreterRefusal(command, process.env, parsed), `parsed: ${command}`).toBeUndefined();
	});

	it("refuses confined node script if a lifting flag or env var is present", async () => {
		for (const bad of [
			`node ${CONFINE_FLAGS} --allow-fs-write=* scripts/inspect.js`,
			`node ${CONFINE_FLAGS} --allow-child-process scripts/inspect.js`,
			`NODE_OPTIONS=--allow-fs-write=* node ${CONFINE_FLAGS} scripts/inspect.js`,
			`export X=1; node ${CONFINE_FLAGS} scripts/inspect.js`,
		]) {
			const refusal = interpreterRefusal(bad, process.env, await parsedShell(bad));
			expect(refusal, bad).toBeDefined();
		}
	});

	it("holds back unconfined scripts that name a reserved path while a team peer holds a lease, and lets the rest start", async () => {
		const cwd = fs.realpathSync(tmp());
		fs.mkdirSync(path.join(cwd, ".git"));
		const db = path.join(tmp(), "team.sqlite");
		const owner = await member(db, cwd);
		const peer = await member(db, cwd);

		// No active leases: unconfined scripts run freely.
		for (const cmd of ["node scripts/rewrite.js", "python3 fix.py", "./scripts/codegen.sh"]) {
			expect(await peer.gate(cmd), `no lease: ${cmd}`).toBeUndefined();
		}

		await owner.lock(["src/a.ts"]);

		for (const cmd of UNCONFINED_SCRIPTS) {
			// Naming no reserved path, a script starts (a program path still asks first: `opaqueRunner`).
			expect((await peer.gate(cmd))?.block, `under lease: ${cmd}`).toBeFalsy();
			const verdict = await peer.gate(`${cmd} src/a.ts`);
			expect(verdict, `under lease: ${cmd} src/a.ts`).toMatchObject({
				block: true,
				reason: expect.stringContaining(owner.team.id!),
			});
		}

		// Node refusal advises CONFINE_FLAGS.
		const nodeVerdict = await peer.gate("node scripts/rewrite.js src/a.ts");
		expect(nodeVerdict?.reason).toContain(CONFINE_FLAGS);

		// Safe commands still pass under active lease.
		for (const cmd of SAFE_GATE_COMMANDS) {
			expect(await peer.gate(cmd), `safe under lease: ${cmd}`).toBeUndefined();
		}

		// The lease holder itself is not blocked.
		expect(await owner.gate("./scripts/codegen.sh")).toBeUndefined();
	});

	it("blocks unconfined scripts in reservationGate while an agents-communication peer holds a lease", async () => {
		const cwd = fs.realpathSync(tmp());
		fs.mkdirSync(path.join(cwd, ".git"));
		const db = path.join(tmp(), "team.sqlite");
		const agent = await member(db, cwd);

		seedPeerLease(peerDbPath(), path.join(cwd, "src", "a.ts"));

		const verdict = await agent.gate("./scripts/codegen.sh src/a.ts");
		expect(verdict).toMatchObject({
			block: true,
			reason: expect.stringContaining("cc (claude agent in agents-communication"),
		});
		expect(await agent.gate(`node ${CONFINE_FLAGS} scripts/inspect.js`)).toBeUndefined();
		expect(await agent.gate("node --version")).toBeUndefined();
	});
});
