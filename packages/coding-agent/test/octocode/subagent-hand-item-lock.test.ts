import { spawn } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { MAIN_THREAD_WAIT_MS } from "../../../db/src/sqlite.ts";
import { openBacklog } from "../../src/octocode/backlog/context.ts";
import { handItemWhenReady } from "../../src/octocode/subagents/hand-item.ts";
import { HandedItems } from "../../src/octocode/subagents/handed-items.ts";
import { fakeCtx } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

const stops: (() => void)[] = [];
afterEach(() => {
	for (const stop of stops.splice(0)) stop();
});

describe("handing an item while another process holds the write lock", () => {
	it("claims and hands it after the lock frees, without blocking the event loop", async () => {
		const ctx = fakeCtx({ cwd: tmp() });
		const backlog = openBacklog(ctx, { isSubagent: false });
		const { store, session } = backlog;
		const ready = { goal: "Expected result", why: "Required work", createdBy: "user" as const };
		const start = store.add({ ...ready, title: "start", state: "todo" });
		store.update(start.ref, { state: "ongoing" }, backlog.actor);
		const next = store.add({ ...ready, title: "next", state: "todo" });
		const runs = {
			running: new Map([["kid", undefined]]),
			items: new Map([["kid", start.ref]]),
			live: new Map(),
			handed: new HandedItems(),
		} as unknown as Parameters<typeof handItemWhenReady>[0];

		const holder = spawn(
			process.execPath,
			[
				"-e",
				`const { DatabaseSync } = require("node:sqlite");
				 const db = new DatabaseSync(${JSON.stringify(store.agent.file)});
				 db.exec("PRAGMA journal_mode=WAL; BEGIN IMMEDIATE"); process.stdout.write("held\\n");
				 setTimeout(() => db.exec("COMMIT"), 1000);`,
			],
			{ stdio: ["ignore", "pipe", "inherit"] },
		);
		stops.push(() => holder.exitCode === null && holder.kill());
		await new Promise<void>((resolve) => holder.stdout.once("data", () => resolve()));

		let longest = 0;
		let last = performance.now();
		const timer = setInterval(() => {
			const now = performance.now();
			longest = Math.max(longest, now - last);
			last = now;
		}, 10);
		const started = performance.now();
		let handoff;
		try {
			handoff = await handItemWhenReady(runs, { onItem: () => undefined }, "kid", next.ref, ctx);
		} finally {
			clearInterval(timer);
		}
		expect(performance.now() - started).toBeGreaterThan(MAIN_THREAD_WAIT_MS);
		expect(longest).toBeLessThan(MAIN_THREAD_WAIT_MS + 150);
		expect(store.get(next.ref)).toMatchObject({ state: "ongoing", assignee: session });
		expect(handoff.summary).toContain(`Claimed ${next.ref} for kid`);
	});
});
