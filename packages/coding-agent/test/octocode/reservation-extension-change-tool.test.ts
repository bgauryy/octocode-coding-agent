import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Team } from "../../src/octocode/team/session.ts";
import { registerCollab } from "../../src/octocode/native/tools/coordinate/tool.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

/** A user registration of a change tool (an extension), which wins over the native one of that name. */
const EXTENSION_SOURCE = { path: "/ext/edit.ts", source: "extension", scope: "user", origin: "top-level" };

const stops: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	for (const stop of stops.splice(0)) await stop();
});

async function member(db: string, cwd: string) {
	const fake = fakeHost();
	const team = new Team(fake.api, { OCTOCODE_AGENT_DB: db });
	const { reservationGate } = registerCollab(fake.api, team, {});
	const ctx = fakeCtx({ cwd });
	await fake.emit("session_start", {}, ctx);
	stops.push(() => fake.emit("session_shutdown", {}, ctx));
	const lock = (paths: string[]) =>
		fake.tools.get("coordinate").execute("c", { action: "lock", paths, reason: "work" }, undefined, undefined, ctx);
	const gate = (toolName: string, input: Record<string, unknown>) =>
		reservationGate({ type: "tool_call", toolCallId: "t", toolName, input } as never, ctx);
	return { fake, lock, gate };
}

async function peerOfHolder() {
	const db = path.join(tmp(), "team.sqlite");
	const cwd = tmp();
	const owner = await member(db, cwd);
	const peer = await member(db, cwd);
	await owner.lock(["src/a.ts"]);
	return peer;
}

const editQueries = { queries: [{ path: "src/a.ts", edits: [{ oldText: "a", newText: "b" }] }] };
const fileQueries = { queries: [{ type: "write", path: "src/a.ts", content: "x" }] };

describe("the reservation gate on a change tool's queries form", () => {
	it("leaves the native edit and file tools to their own per-query check", async () => {
		const peer = await peerOfHolder();
		peer.fake.tools.set("edit", { name: "edit" });
		peer.fake.tools.set("file", { name: "file" });
		expect(await peer.gate("edit", editQueries)).toBeUndefined();
		expect(await peer.gate("file", fileQueries)).toBeUndefined();
	});

	it("refuses an extension's edit or file that names the held path", async () => {
		const peer = await peerOfHolder();
		peer.fake.tools.set("edit", { name: "edit", sourceInfo: EXTENSION_SOURCE });
		peer.fake.tools.set("file", { name: "file", sourceInfo: EXTENSION_SOURCE });
		expect(await peer.gate("edit", editQueries)).toMatchObject({
			block: true,
			reason: expect.stringContaining("src/a.ts is reserved"),
		});
		expect(await peer.gate("file", fileQueries)).toMatchObject({ block: true });
		// A path outside every reservation still runs.
		expect(
			await peer.gate("edit", { queries: [{ path: "src/b.ts", edits: [{ oldText: "a", newText: "b" }] }] }),
		).toBeUndefined();
	});
});
