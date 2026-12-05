import { join } from "node:path";
import type { TerminalHostFrame } from "@octocodeai/octocode-contracts";
import { afterEach, describe, expect, it } from "vitest";
import { registerFooter } from "../src/octocode/ui/footer.ts";
import { type LiveAgent, liveAgentsOf, publishLiveAgents } from "../src/octocode/shared/team-spend.ts";
import { runRustTuiMode } from "../src/modes/rust-tui/index.ts";
import { createPeer, helloFrame } from "./rust-tui-bridge-peer.ts";
import { createBridgeRuntime, fauxReply } from "./rust-tui-bridge-runtime.ts";

/**
 * What the Rust footer is fed (`host.footer`): the real footer feature runs in the bridge, so each chip's value is the
 * Node footer's, and every change to its source reaches the client as a new frame.
 */

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Footer = Extract<TerminalHostFrame, { type: "host.footer" }>;

async function start() {
	let ui: { setStatus(key: string, text: string | undefined): void } | undefined;
	let publish: (live: readonly LiveAgent[]) => void = () => undefined;
	const peer = createPeer();
	cleanups.push(peer.close);
	const env = await createBridgeRuntime({
		feature: (api) => {
			registerFooter(api);
			publish = (live) => publishLiveAgents(liveAgentsOf(api), live);
			api.bus.on("session_start", (_event, ctx) => {
				ui = ctx.ui;
			});
		},
	});
	cleanups.push(env.cleanup);
	void runRustTuiMode(env.runtime, { binary: peer.binary, consoleLogFile: join(env.dir, "console.log") });
	const client = await peer.connected;
	client.send(helloFrame());
	await client.wait((frame) => frame.type === "snapshot");
	const footers = () => client.frames.filter((frame): frame is Footer => frame.type === "host.footer");
	/** The next footer frame after the current last one that satisfies `test`. */
	const until = async (test: (footer: Footer) => boolean) => {
		await client.wait((frame) => frame.type === "host.footer" && test(frame), 0);
		return footers().findLast(test) as Footer;
	};
	return {
		env,
		client,
		footers,
		until,
		publish: (live: readonly LiveAgent[]) => publish(live),
		setStatus: (key: string, text: string | undefined) => ui?.setStatus(key, text),
	};
}

describe("the footer feed", () => {
	it("carries live descendant spending without leaking team member fields into the wire contract", async () => {
		const { until, publish } = await start();
		await until((footer) => footer.state.model !== undefined);
		const member = {
			id: "worker",
			parentId: "main",
			cost: 0.1,
			unpriced: false,
			billing: "metered" as const,
			role: "researcher",
			status: "running",
		};
		publish([member]);
		const first = await until((footer) => footer.state.live?.[0]?.id === "worker");
		expect(first.state.live).toEqual([
			{ id: "worker", parentId: "main", cost: 0.1, unpriced: false, billing: "metered" },
		]);
		member.cost = 0.2;
		publish([member]);
		await until((footer) => footer.state.live?.[0]?.cost === 0.2);
		publish([]);
		await until((footer) => footer.state.live?.length === 0);
	});

	it("carries the model, thinking level and context window, and follows a change of either", async () => {
		const { env, until } = await start();
		const first = await until((footer) => footer.state.model !== undefined);
		expect(first.state.model).toBe("faux-1");
		expect(first.state.thinking).toBeDefined();
		expect(first.state.context?.window).toBeGreaterThan(0);

		const session = env.runtime.session;
		const other = session.thinkingLevel === "high" ? "low" : "high";
		session.setThinkingLevel(other);
		const changed = await until((footer) => footer.state.thinking === other);
		expect(changed.state.thinking).toBe(other);
	});

	it("adds a finished reply's tokens and context use to the usage and the gauge", async () => {
		const { env, client, until } = await start();
		await until((footer) => footer.state.model !== undefined);
		env.faux.setResponses([fauxReply("an answer of a few words")]);
		await client.request({ type: "submit", text: "hello there", intent: "send" });
		await env.runtime.session.waitForIdle();
		const after = await until((footer) => footer.state.usage.output > 0 || footer.state.usage.input > 0);
		expect(after.state.usage.unpriced).toBeTypeOf("boolean");
		expect(after.state.context?.percent).not.toBeNull();
	});

	it("carries feature statuses and clears them again", async () => {
		const { until, setStatus } = await start();
		await until((footer) => footer.state.model !== undefined);
		setStatus("octocode-team", "team 2 up");
		await until((footer) => footer.statuses.some((status) => status.key === "octocode-team"));
		setStatus("octocode-team", undefined);
		const cleared = await until((footer) => !footer.statuses.some((status) => status.key === "octocode-team"));
		expect(cleared.statuses.some((status) => status.key === "octocode-team")).toBe(false);
	});
});
