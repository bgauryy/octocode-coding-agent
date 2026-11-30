import path from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { Team } from "../../src/octocode/team/session.ts";
import { TeamStore } from "../../src/octocode/team/store.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

/** Every SQL statement this process runs from now on, on any connection: each run of a prepared one, and each `exec`. */
function countStatements(): string[] {
	const texts: string[] = [];
	for (const method of ["all", "get", "run", "iterate"] as const) {
		const original = StatementSync.prototype[method] as (...args: unknown[]) => unknown;
		vi.spyOn(StatementSync.prototype, method).mockImplementation(function (this: StatementSync, ...args: unknown[]) {
			texts.push(this.sourceSQL);
			return original.apply(this, args);
		} as never);
	}
	const exec = DatabaseSync.prototype.exec;
	vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string) {
		texts.push(sql);
		return exec.call(this, sql);
	});
	return texts;
}

it("an idle joined session runs few statements a minute, and still delivers new mail within a tick", async () => {
	vi.useFakeTimers();
	const cwd = tmp();
	const env = { OCTOCODE_AGENT_DB: path.join(tmp(), "team.sqlite") };
	const { api, sent } = fakeHost();
	const team = new Team(api, env);
	void team.start(fakeCtx({ cwd }));
	const me = team.join().id;
	const peer = TeamStore.open(cwd, env.OCTOCODE_AGENT_DB);
	try {
		// Past the join's own writes and first reads.
		await vi.advanceTimersByTimeAsync(3_000);
		const statements = countStatements();
		await vi.advanceTimersByTimeAsync(60_000);
		// Each tick ran the relay query and two busy-timeout PRAGMAs, and the row was rewritten every 5 s.
		expect(statements.length).toBeLessThanOrEqual(200);
		// An idle row is refreshed every 10 s.
		expect(statements.filter((sql) => sql.startsWith("UPDATE agents SET status")).length).toBeLessThanOrEqual(6);
		// Another process's mail moves the file: the next tick reads it and hands it over.
		peer.send("sender", [me], "new mail", { replyRequired: false });
		await vi.advanceTimersByTimeAsync(1_000);
		expect(sent.map((entry) => JSON.stringify(entry.message.details ?? entry.message.content))).toEqual([
			expect.stringContaining("new mail"),
		]);
	} finally {
		await team.stop();
		peer.close();
	}
});
