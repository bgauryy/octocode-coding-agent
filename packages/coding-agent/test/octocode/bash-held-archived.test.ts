import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parsedShell } from "../../src/octocode/permission/shell/commands.ts";
import { withoutHeredocBodies } from "../../src/octocode/permission/shell/glob-source.ts";
import { reservationTargets, shellParserReady } from "../../src/octocode/permission/shell/mutation.ts";
import { readOnlyCommand } from "../../src/octocode/permission/shell/read-only.ts";
import { Team } from "../../src/octocode/team/session.ts";
import { registerCollab } from "../../src/octocode/native/tools/coordinate/tool.ts";
import { globReservation } from "../../src/octocode/team/tools/named-reservation.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

/**
 * Lines that agents had refused while a teammate held an unrelated reservation (`held/`), from recorded sessions. Lines
 * that name nothing held now run; lines that reach the held tree stay refused and say who holds it and how to wait.
 */
const RUNS = [
	// A reader given a glob, beside other readers.
	'sed -n 1,80p concurrency.ts | rg -n "export|DEFAULT|env" ; rg -n "poolLimit|maxPooled" *.ts pool/*.ts 2>/dev/null | grep -v test | head; sysctl -n hw.ncpu hw.memsize; uptime',
	// A formatter on named files and a test run, with `$?` outside quotes.
	'yarn oxfmt scripts/test/a.ts scripts/test/a.test.ts >/dev/null 2>&1; echo fmt $?; node --test scripts/test/a.test.ts 2>&1 | grep -E "^# (tests|pass|fail)|not ok" | head',
	"yarn oxfmt scripts/test/a.ts && node --test scripts/test/a.test.ts 2>&1 | tail -12",
	"cd scripts && sed -i '' 's/a/b/' test/a.test.ts && cd .. && yarn oxfmt scripts/test/a.ts && node --test scripts/test/a.test.ts",
	"node_modules/.bin/vitest run test/x.test.ts",
	// An option-named match outside the held tree, and a read-only glob too wide to walk.
	"rg -n x other/*",
	"ls /**/zz-no-such-name-*",
	// Readers whose globs match files in the held tree: reading is not writing.
	"cd held && rg -n x *.ts",
	// A quoted bare `*` is text, not a glob, even on a line that writes beside the held tree.
	'git commit -q --allow-empty -m "fix * thing" 2>/dev/null; echo "a * b" > other.txt',
	// A note appended through a quoted here-document: its body is text that only mentions the held tree.
	"cat >> REFLECT.md <<'EOF'\n\n## protocol\n- Trigger: held/, is reserved by rosy (x; locked 5m ago).\nEOF",
];
const REFUSED = [
	"node --test held/x.test.ts",
	"yarn oxfmt held/a.ts",
	"rg -n x held/*.ts > held/out.txt",
	"sed -i '' s/a/b/ held/a.ts",
	// A reader whose glob matches an option-named file of the held tree, from here or after `cd`.
	"cd held && rg -n x *",
	"rg -n x held/*",
	"cat held/--pre*",
	// A glob that writes into the held tree.
	"cat x > held/a.t?",
	"cd held && rm *",
	"rm held/*.ts",
	// A here-document that writes the held file, or is code that names it, or runs a command that does.
	"cat > held/a.ts <<'EOF'\nx\nEOF",
	"cat <<EOF\n$(rm held/a.ts)\nEOF",
	"bash <<'EOF'\necho x > held/a.ts\nEOF",
	"python3 - <<'EOF'\nopen('held/a.ts', 'w').write('x')\nEOF",
];

beforeAll(() => shellParserReady());

describe("the glob check of a line of readers", () => {
	it("passes a reserved match it only reads, but not one named like an option", async () => {
		const cwd = tmp();
		fs.mkdirSync(path.join(cwd, "held"));
		fs.writeFileSync(path.join(cwd, "held", "a.ts"), "");
		const held = (_absolute: string, shown: string) => (shown.startsWith("held") ? `${shown} is reserved` : undefined);
		expect(await globReservation("rg x held/*.ts", cwd, held, held)).toBe("held/a.ts is reserved");
		expect(await globReservation("rg x held/*.ts", cwd, held, held, true)).toBeUndefined();
		fs.writeFileSync(path.join(cwd, "held", "--pre=x.ts"), "");
		expect(await globReservation("cd held && rg x *.ts", cwd, held, held, true)).toBe("held/--pre=x.ts is reserved");
	});
});

describe("recorded reservation refusals while a teammate holds held/", () => {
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
			shellGlobSource: withoutHeredocBodies,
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
		fs.mkdirSync(path.join(cwd, "held"));
		fs.writeFileSync(path.join(cwd, "held", "a.ts"), "");
		// A file a reader would take as an option; `other/` is not held.
		fs.writeFileSync(path.join(cwd, "held", "--pre=a.sh"), "");
		fs.mkdirSync(path.join(cwd, "other"));
		fs.writeFileSync(path.join(cwd, "other", "--pre=b.sh"), "");
		for (const dir of ["backlog", "notify"]) {
			fs.mkdirSync(path.join(cwd, "held", dir));
			fs.writeFileSync(path.join(cwd, "held", dir, "tool.ts"), "");
		}
		const owner = await member(db, cwd);
		const other = await member(db, cwd);
		await owner.lock(["held/"]);
		return other;
	}

	it.each(RUNS)("runs %j", async (command) => {
		expect(await (await peer()).gate(command)).toBeUndefined();
	});

	it.each(REFUSED)("refuses %j, naming the holder and how to wait", async (command) => {
		const refused = await (await peer()).gate(command);
		expect(refused).toMatchObject({ block: true });
		expect(refused?.reason).toMatch(/held\S* is reserved by \S+/);
		expect(refused?.reason).toContain("path.unlocked");
	});
});
