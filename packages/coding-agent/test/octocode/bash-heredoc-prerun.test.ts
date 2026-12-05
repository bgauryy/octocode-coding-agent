import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { withoutHeredocBodies } from "../../src/octocode/permission/shell/glob-source.ts";
import { parsedShell } from "../../src/octocode/permission/shell/commands.ts";
import { reservationTargets, shellParserReady } from "../../src/octocode/permission/shell/mutation.ts";
import { readOnlyCommand } from "../../src/octocode/permission/shell/read-only.ts";
import { Team } from "../../src/octocode/team/session.ts";
import { globReservation as checkGlobs } from "../../src/octocode/team/tools/named-reservation.ts";
import { registerCollab } from "../../src/octocode/native/tools/coordinate/tool.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

/**
 * A here-document body is data: the shell expands no glob in it. A Python heredoc that edits a TypeScript doc comment
 * (`'/**\n * The…'`) once made the reservation gate expand `/**\n` from the file system root, which held a bash call for
 * minutes before it ran. Every glob walk of a line is bounded by the entries it visits, so no pattern can do that.
 */
const PYTHON_EDIT = [
	"cd PKG; python3 - <<'EOF'",
	"p='src/a.ts'",
	"s=open(p).read()",
	"a=s.index('/**\\n * The optional `mainGoal`')",
	"b=s.index('type SchemaShape')",
	"s=s[:a]+'''/**",
	" * The `mainGoal` the change tools require.",
	" */",
	"'''+s[b:]",
	"print([x * 2 for x in range(3)], s[1:], '?' * 3)",
	"EOF",
	"git diff -U0 src/a.ts | grep '^[+-]'",
].join("\n");

/** A budget far above a bounded check and far below a walk of the disk. */
const FAST_MS = 10_000;

beforeAll(() => shellParserReady());

const none = () => undefined;
const globReservation = (
	command: string,
	...rest: [
		string,
		(absolute: string, display: string) => string | undefined,
		(absolute: string, display: string) => string | undefined,
	]
) => checkGlobs(withoutHeredocBodies(command), ...rest);

async function timed<T>(run: () => Promise<T>): Promise<{ value: T; ms: number }> {
	const at = performance.now();
	const value = await run();
	return { value, ms: performance.now() - at };
}

describe("the glob check of a line", () => {
	it("expands no word of a quoted here-document body", async () => {
		const cwd = tmp();
		mkdirSync(path.join(cwd, "held"));
		writeFileSync(path.join(cwd, "held", "a.ts"), "");
		const seen: string[] = [];
		const record = (_absolute: string, shown: string) => {
			seen.push(shown);
			return undefined;
		};
		await globReservation("cat > out.txt <<'EOF'\nheld/*\nEOF", cwd, record, record);
		await globReservation('python3 - <<"EOF"\nprint("held/*")\nEOF', cwd, record, record);
		expect(seen).toEqual([]);
	});

	it("still expands the globs outside a body and the commands an unquoted body runs", async () => {
		const cwd = tmp();
		mkdirSync(path.join(cwd, "held"));
		writeFileSync(path.join(cwd, "held", "a.ts"), "");
		const held = (_absolute: string, shown: string) => (shown.startsWith("held") ? `held: ${shown}` : undefined);
		for (const command of [
			"cat <<'EOF' > x\ntext\nEOF\nrm held/*",
			"cat <<EOF\n$(rm held/*)\nEOF",
			"cat <<EOF\n`rm held/*`\nEOF",
		])
			expect(await globReservation(command, cwd, held, held), command).toBe("held: held/a.ts");
	});

	it("stops a pattern that walks the whole disk and holds the line back instead of passing it unchecked", async () => {
		const { value, ms } = await timed(() => globReservation("echo /**\\nx", tmp(), none, none));
		expect(value).toContain("reaches too many files to check");
		expect(ms).toBeLessThan(FAST_MS);
	});

	it("holds back a glob with more matches than it checks", async () => {
		const cwd = tmp();
		mkdirSync(path.join(cwd, "big"));
		for (let i = 0; i < 2001; i++) writeFileSync(path.join(cwd, "big", `f${i}.txt`), "");
		expect(await globReservation("rm big/*.txt", cwd, none, none)).toContain("`big/*.txt` reaches too many files");
		expect(await globReservation("rm big/f1*.txt", cwd, none, none)).toBeUndefined();
	});
});

describe("the reservation gate on a python heredoc while a peer holds a file", () => {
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
		mkdirSync(path.join(cwd, "src"));
		writeFileSync(path.join(cwd, "src", "a.ts"), "");
		const owner = await member(db, cwd);
		const other = await member(db, cwd);
		await owner.lock(["held.ts"]);
		return { cwd, other };
	}

	it("decides within seconds", async () => {
		const { cwd, other } = await peer();
		const { value, ms } = await timed(() => other.gate(PYTHON_EDIT.replace("PKG", cwd)));
		expect(value).toBeUndefined();
		expect(ms).toBeLessThan(FAST_MS);
	});

	it("lets a quoted body mention the reserved file as plain text, and still refuses writing it", async () => {
		const { cwd, other } = await peer();
		const note = `cd ${cwd} && cat >> notes.md <<'EOF'\nheld.ts is reserved; see ./held.ts and ${cwd}/held.ts\nEOF`;
		expect(await other.gate(note)).toBeUndefined();
		const write = `cd ${cwd} && cat >> held.ts <<'EOF'\nbody\nEOF`;
		expect(await other.gate(write)).toMatchObject({ block: true });
	});

	it("still holds back inline code that names the reserved file", async () => {
		const { cwd, other } = await peer();
		const command = `cd ${cwd}; python3 - <<'EOF'\nopen('held.ts', 'w').write('/**\\n x')\nEOF`;
		expect(await other.gate(command)).toMatchObject({ block: true });
	});
});
