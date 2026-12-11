import { fauxAssistantMessage } from "@octocodeai/octocode-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SUBAGENT_ENV } from "@octocodeai/octocode-common/env";
import { getApplicationPort } from "../../src/core/application/index.ts";
import { createHarness, type Harness } from "./harness.ts";

const harnesses: Harness[] = [];
afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	while (harnesses.length > 0) harnesses.pop()?.cleanup();
});

/**
 * One answered prompt; `checks` counts whether the application port subscribed to session events before any observer
 * asked for state (a root port follows from start; a subagent port stays lazy until its first observer).
 */
async function answered() {
	const harness = await createHarness();
	harnesses.push(harness);
	const port = getApplicationPort(harness.session);
	const attached = Boolean((port as unknown as { unsubscribe?: unknown }).unsubscribe);
	harness.setResponses([fauxAssistantMessage("first answer")]);
	await harness.session.prompt("hello");
	const checks = attached ? 1 : 0;
	return { harness, checks };
}

const shown = (harness: Harness) => {
	const snapshot = getApplicationPort(harness.session).getSnapshot();
	return {
		messages: snapshot.messages.map(({ role, text, complete }) => ({ role, text, complete })),
		model: snapshot.model?.id,
		// A child declares a narrower tool set than a root, so its share of the context window differs by a few tokens.
		usage: snapshot.usage && { ...snapshot.usage, contextPercent: undefined },
		streaming: snapshot.streaming,
	};
};

describe("a subagent's application port", () => {
	it("projects nothing while nothing observes it, then shows what a root session's port shows", async () => {
		const root = await answered();
		// A subagent's session has no attach endpoint: no view follows it unless one asks.
		vi.stubEnv(SUBAGENT_ENV, "1");
		const child = await answered();
		expect(root.checks).toBeGreaterThan(0);
		expect(child.checks).toBe(0);
		const attached = shown(child.harness);
		expect(attached.messages.map((message) => message.text)).toContain("first answer");
		expect(attached).toEqual(shown(root.harness));
		// From now on it follows the session live.
		const events: string[] = [];
		getApplicationPort(child.harness.session).subscribe((event) => events.push(event.type));
		child.harness.setResponses([fauxAssistantMessage("second answer")]);
		await child.harness.session.prompt("again");
		expect(events).toContain("run.settled");
		expect(
			shown(child.harness)
				.messages.map((message) => message.text)
				.slice(-2),
		).toEqual(["again", "second answer"]);
	});
});
