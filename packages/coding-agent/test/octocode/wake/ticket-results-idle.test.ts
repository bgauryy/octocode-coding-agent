import { DatabaseSync, StatementSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { events } from "../../../../db/src/api.ts";
import { toNewEvent } from "../../../src/octocode/events/loop/rows.ts";
import { installTicketResults } from "../../../src/octocode/wake/ticket-results.ts";
import { workspaceDbWhenReady } from "../../../src/storage/workspace-database.ts";
import { fakeCtx, fakeHost } from "../fake-host.ts";
import { tmp } from "../helpers.ts";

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

it("runs no query while the database is unchanged, and still delivers a result another process writes", async () => {
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
	const fake = fakeHost();
	const delivered: unknown[] = [];
	const gate = { emit: async (event: unknown) => void delivered.push(event), onEmit: () => () => undefined };
	installTicketResults(fake.api, gate as never);
	const ctx = fakeCtx({ cwd: tmp() });
	await fake.emit("session_start", {}, ctx);
	const { agent, workspace } = await workspaceDbWhenReady(ctx.cwd);
	try {
		// Past the first ticks, which read from the stored offsets.
		await vi.advanceTimersByTimeAsync(5_000);
		const statements = countStatements();
		await vi.advanceTimersByTimeAsync(60_000);
		// Every two seconds it asked whether any ticket was pending and read both result topics: 90 statements a minute.
		expect(statements).toEqual([]);
		vi.restoreAllMocks();
		// Another process settles a ticket of this session: the file moves, and the next tick reads and delivers it.
		const other = new DatabaseSync(agent.file);
		try {
			events.append(
				other,
				toNewEvent(workspace.id, ctx.sessionManager.getSessionId(), {
					topic: "ticket.resolved",
					key: "ticket:1",
					at: Date.now(),
					source: { kind: "peer", id: "peer-000001", channel: "db", verified: "proven", trust: 2 },
					payload: { ticket: 1, on: "report", requester: "me", target: "peer-000001", result: "done" },
					digest: "ticket 1 resolved",
				}),
			);
		} finally {
			other.close();
		}
		await vi.advanceTimersByTimeAsync(2_000);
		expect(delivered).toEqual([expect.objectContaining({ kind: "ticket.resolved", ticket: 1 })]);
	} finally {
		await fake.emit("session_shutdown", {}, ctx);
	}
});
