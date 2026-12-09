import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parsedShell } from "../../src/octocode/permission/shell/commands.ts";
import { reservationTargets } from "../../src/octocode/permission/shell/mutation.ts";
import { readOnlyCommand } from "../../src/octocode/permission/shell/read-only.ts";
import { Team } from "../../src/octocode/team/session.ts";
import { registerCollab } from "../../src/octocode/native/tools/coordinate/tool.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

/**
 * The fallback for a line the bash parse rejects reserves every path-like word that is not a plain read; a line it reads
 * reserves only what it writes. The fallback's cases are Rust tests (`shell/reservation.rs`); this checks it end to end.
 */
describe("the reservation fallback for a command the bash parse could not read", () => {
	it("reserves the words of a rejected line, and only the writes of a parsed one", () => {
		expect(reservationTargets("cat 'open a.ts > b.ts")).toEqual(expect.arrayContaining(["a.ts", "b.ts"]));
		expect(reservationTargets("cat a.ts > b")).toEqual(["b"]);
	});
});

describe("the reservation gate for a command the bash parse could not read", () => {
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
		// As index.ts wires it, but without the parser load (`shellParserReady`).
		const { reservationGate } = registerCollab(fake.api, team, {
			shellCommands: parsedShell,
			shellReadOnly: readOnlyCommand,
			shellWrites: async (command) => reservationTargets(command),
		});
		const ctx = fakeCtx({ cwd });
		await fake.emit("session_start", {}, ctx);
		stops.push(() => fake.emit("session_shutdown", {}, ctx));
		const lock = (paths: string[]) =>
			fake.tools.get("coordinate").execute("c", { action: "lock", paths, reason: "edit" }, undefined, undefined, ctx);
		const gate = (command: string) => reservationGate({ toolName: "bash", input: { command } } as never, ctx);
		return { team, lock, gate };
	}

	it("lets a peer read a reserved file and still refuses its writes", async () => {
		const db = path.join(tmp(), "team.sqlite");
		const cwd = tmp();
		const owner = await member(db, cwd);
		const peer = await member(db, cwd);
		await owner.lock(["src/a.ts"]);
		for (const read of ["ls src/a.ts", "stat src/a.ts", "rg x src/a.ts", "sed -n '1,5p' src/a.ts"])
			expect(await peer.gate(read), read).toBeUndefined();
		for (const write of [
			"echo x > src/a.ts",
			"sed -i s/a/b/ src/a.ts",
			"ls src/a.ts; rm src/a.ts",
			"cat 'open src/a.ts",
		])
			expect(await peer.gate(write), write).toMatchObject({
				block: true,
				reason: expect.stringContaining(`reserved by ${owner.team.id}`),
			});
	});
});
