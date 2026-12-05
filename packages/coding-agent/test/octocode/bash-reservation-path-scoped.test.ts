import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parsedShell } from "../../src/octocode/permission/shell/commands.ts";
import { reservationTargets, shellParserReady } from "../../src/octocode/permission/shell/mutation.ts";
import { readOnlyCommand } from "../../src/octocode/permission/shell/read-only.ts";
import { Team } from "../../src/octocode/team/session.ts";
import { registerCollab } from "../../src/octocode/native/tools/coordinate/tool.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

/**
 * A line the gate cannot read for its writes (a script run, a `$` or glob it cannot expand) is held back only when it
 * names, or a glob of it matches, a path another agent reserved: a peer's reservation of `held/` does not stop work elsewhere.
 */
const RUNS = [
	// Refused samples from real sessions, with the reserved path elsewhere.
	"yarn oxfmt scripts/a.ts scripts/b.ts >/dev/null 2>&1; echo fmt $?; node --test scripts/a.test.ts 2>&1 | head",
	"node_modules/.bin/oxfmt scripts/a.ts scripts/b.ts",
	"node --test scripts/a.test.ts",
	"node scripts/check.mjs",
	"cd ~/.cargo && rg -n 'pub fn' *.rs | head -20; sed -n \"$(rg -n 'fn x' src/app.rs | cut -d: -f1),+12p\" src/app.rs",
	'A=docs; for l in 1 2; do sed -n "$l,$((l+3))p" $A/x.md; done',
	'find ./"$DIR" -name x',
	"rg foo src/*.ts",
];
const REFUSED = [
	// Parsed writes into the reservation stay refused.
	"echo x > held/a.ts",
	"sed -i s/a/b/ held/a.ts",
	// A line the gate cannot read is refused when it names a reserved path or a glob of it matches one.
	"node scripts/check.mjs held/a.ts",
	"node_modules/.bin/oxfmt held/a.ts",
	"yarn oxfmt held/a.ts; echo $?",
	'F=held/a.ts; echo x > "$F"',
	"node scripts/fix.mjs hel*/a.ts",
	"rm -r h?ld; echo $?",
	'for f in held/*.ts; do node scripts/fix.mjs "$f"; done',
	// A computed word that may become a reader's writing option (`DIR=-delete`) names no path: refused whatever it names.
	'find "$DIR" -name x',
];

beforeAll(() => shellParserReady());

describe("the reservation gate is path-scoped while a peer holds held/", () => {
	const stops: Array<() => Promise<unknown>> = [];
	beforeEach(() => {
		vi.stubEnv("NODE_OPTIONS", "");
		vi.stubEnv("BASH_ENV", "");
	});
	afterEach(async () => {
		vi.unstubAllEnvs();
		for (const stop of stops.splice(0)) await stop();
	});

	async function member(db: string, cwd: string) {
		const fake = fakeHost();
		const team = new Team(fake.api, { OCTOCODE_AGENT_DB: db });
		const { reservationGate } = registerCollab(fake.api, team, {
			shellCommands: parsedShell,
			shellReadOnly: readOnlyCommand,
			shellWrites: (command) => shellParserReady().then(() => reservationTargets(command)),
		});
		const ctx = fakeCtx({ cwd });
		await fake.emit("session_start", {}, ctx);
		stops.push(() => fake.emit("session_shutdown", {}, ctx));
		const lock = (paths: string[]) =>
			fake.tools.get("coordinate").execute("c", { action: "lock", paths, reason: "work" }, undefined, undefined, ctx);
		const gate = (command: string) => reservationGate({ toolName: "bash", input: { command } } as never, ctx);
		return { lock, gate };
	}

	async function peer() {
		const db = path.join(tmp(), "team.sqlite");
		const cwd = tmp();
		mkdirSync(path.join(cwd, "held"), { recursive: true });
		mkdirSync(path.join(cwd, "src"), { recursive: true });
		writeFileSync(path.join(cwd, "held", "a.ts"), "");
		writeFileSync(path.join(cwd, "src", "b.ts"), "");
		const owner = await member(db, cwd);
		const other = await member(db, cwd);
		await owner.lock(["held/"]);
		return other;
	}

	it.each(RUNS)("runs %j", async (command) => {
		expect(await (await peer()).gate(command)).toBeUndefined();
	});

	it.each(REFUSED)("refuses %j", async (command) => {
		const refused = await (await peer()).gate(command);
		expect(refused).toMatchObject({ block: true });
		expect(refused?.reason).toContain("held");
	});
});
