import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FeatureSetup } from "../src/core/features/index.ts";
import { runRustTuiMode } from "../src/modes/rust-tui/index.ts";
import { createPeer, helloFrame, type PeerClient } from "./rust-tui-bridge-peer.ts";
import { createBridgeRuntime } from "./rust-tui-bridge-runtime.ts";

/** The next-step hint under a finished command's result, read from the frames the terminal client gets. */

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function start(feature?: (api: FeatureSetup) => void): Promise<PeerClient> {
	const peer = createPeer();
	cleanups.push(peer.close);
	const env = await createBridgeRuntime(feature ? { feature } : {});
	cleanups.push(env.cleanup);
	const outcome = runRustTuiMode(env.runtime, { client: peer.client, consoleLogFile: join(env.dir, "console.log") });
	const client = await peer.connected;
	cleanups.push(async () => {
		client.exit(0);
		await outcome;
	});
	client.send(helloFrame());
	await client.wait((frame) => frame.type === "snapshot");
	return client;
}

const notices = (client: PeerClient): string[] =>
	client.frames.flatMap((frame) =>
		frame.type === "ui.request" && frame.request.method === "notify" ? [frame.request.message] : [],
	);

const JOBS_HINT = "/jobs kill <id>  stop one";

/** Runs `/jobs` (a name the registry has a hint for) with `handler`, then a marker command, and returns the notices. */
async function afterJobs(handler: Parameters<FeatureSetup["commands"]["register"]>[1]["handler"]): Promise<string[]> {
	const client = await start((api) => {
		api.commands.register("jobs", { description: "List jobs", handler });
		api.commands.register("marker", {
			description: "Ends the test",
			handler: async (_args, ctx) => ctx.ui.notify("marker done", "info"),
		});
	});
	const submit = (text: string) => client.request({ type: "submit", text, intent: "send" });
	expect(await submit("/jobs")).toMatchObject({ ok: true, data: { kind: "ran" } });
	await client.wait((frame) => JSON.stringify(frame).includes("jobs result"), 0);
	await submit("/marker");
	await client.wait((frame) => JSON.stringify(frame).includes("marker done"), 0);
	return notices(client);
}

describe("the next-step hint of a finished command", () => {
	it("ends a built-in's result with its hint", async () => {
		const client = await start();
		const reply = await client.request({ type: "submit", text: "/rename parser work", intent: "send" });
		expect(reply).toMatchObject({
			ok: true,
			data: { kind: "ran", message: expect.stringMatching(/parser work[\s\S]*\n\/resume  find it again later$/) },
		});
	}, 30_000);

	it("follows what a feature command showed with one hint", async () => {
		const shown = await afterJobs(async (_args, ctx) => ctx.ui.notify("jobs result", "info"));
		expect(shown.slice(shown.indexOf("jobs result"))).toEqual(["jobs result", JOBS_HINT, "marker done"]);
	}, 30_000);

	it("adds none beside a warning", async () => {
		const shown = await afterJobs(async (_args, ctx) => ctx.ui.notify("jobs result: missing", "warning"));
		expect(shown).not.toContain(JOBS_HINT);
	}, 30_000);

	it("adds none after a command that failed", async () => {
		const shown = await afterJobs(async () => {
			throw new Error("jobs result: broken");
		});
		expect(shown).not.toContain(JOBS_HINT);
	}, 30_000);
});
