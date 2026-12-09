import { Agent } from "@octocodeai/octocode-agent-core";
import { describe, expect, it } from "vitest";
import { installDeltaLane, wantsDeltas } from "../src/core/agent-session/delta-lane.ts";
import { SessionListeners } from "../src/core/agent-session/listeners.ts";

/** The session parts the lane reads: an agent, the session's listeners and its feature handlers. */
function fixture(featureHandlers: string[] = []) {
	// `Agent` is abstract: the lane reads only its listener sets, which its constructor makes.
	const agent = Object.assign(Object.create(Agent.prototype), {
		listeners: new Set(),
		deltaBlind: new Set(),
	}) as Agent;
	const listeners = new SessionListeners();
	const session = {
		agent,
		featureHost: { hasUnsampledHandlers: (type: string) => featureHandlers.includes(type) },
	};
	const wants = () => wantsDeltas(session, listeners);
	return { agent, listeners, session, wants };
}

describe("the runtime's delta lane", () => {
	it("is active while every listener declares it ignores deltas, as the terminal bridge's do", () => {
		const { agent, listeners, session, wants } = fixture();
		installDeltaLane(session, { id: "lane", active: () => true }, wants);
		listeners.subscribe(() => {}, { deltas: false });
		agent.subscribe(() => {}, { deltas: false });
		expect(wants()).toBe(false);
		expect(agent.deltaLane?.active()).toBe(true);
	});

	it("is off while a session listener, an agent listener or a message_update handler may read deltas", () => {
		const open = { id: "lane", active: () => true };
		const plain = fixture();
		installDeltaLane(plain.session, open, plain.wants);
		const stop = plain.listeners.subscribe(() => {});
		expect(plain.agent.deltaLane?.active()).toBe(false);
		stop();
		expect(plain.agent.deltaLane?.active()).toBe(true);

		const agentSide = fixture();
		installDeltaLane(agentSide.session, open, agentSide.wants);
		const stopAgent = agentSide.agent.subscribe(() => {});
		expect(agentSide.agent.deltaLane?.active()).toBe(false);
		stopAgent();
		expect(agentSide.agent.deltaLane?.active()).toBe(true);

		const extension = fixture(["message_update"]);
		installDeltaLane(extension.session, open, extension.wants);
		expect(extension.agent.deltaLane?.active()).toBe(false);
	});

	it("is off when its projection says so, and withdrawn on close", () => {
		const { agent, session, wants } = fixture();
		let following = false;
		installDeltaLane(session, { id: "lane", active: () => following }, wants);
		expect(agent.deltaLane?.active()).toBe(false);
		following = true;
		expect(agent.deltaLane?.active()).toBe(true);
		installDeltaLane(session, undefined, wants);
		expect(agent.deltaLane).toBeUndefined();
	});

	it("keeps a subscription's declaration separate from another listener of the same function", () => {
		const { listeners } = fixture();
		const listener = () => {};
		const stop = listeners.subscribe(listener, { deltas: false });
		expect(listeners.hasDeltaListeners()).toBe(false);
		stop();
		expect(listeners.hasDeltaListeners()).toBe(false);
	});
});
