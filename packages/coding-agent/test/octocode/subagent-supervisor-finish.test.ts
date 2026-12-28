import { fauxAssistantMessage } from "@octocodeai/octocode-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HEADLESS_PORTS } from "../../src/main/run-host-ports.ts";
import { exposureMessage } from "../../src/octocode/permission/provenance/exposure.ts";
import type { Identity } from "../../src/octocode/subagents/process/env.ts";
import type { RelayHost } from "../../src/octocode/subagents/relay.ts";
import { sessionTransport } from "../../src/octocode/subagents/supervisor/in-process.ts";
import { createHarness, type Harness } from "../suite/harness.ts";
import { fakeHost, fakePermission } from "./fake-host.ts";

const IDENTITY: Identity = { id: "finisher", role: "implementer", goal: "say a last word" };
const NONCE = "child-secret";

const harnesses: Harness[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const harness of harnesses.splice(0)) harness.cleanup();
});

/**
 * A supervised child whose `finish` runs `lastWord` with the child's UI: what the child's `session_shutdown` handler
 * does with its notices. Returns what the parent's relay heard about its exposure.
 */
async function finishing(
	lastWord: (notify: (message: string) => void) => Promise<void> | void,
	options: { finishWaitMs?: number } = {},
) {
	const transport = sessionTransport(HEADLESS_PORTS);
	const harness = await createHarness({});
	harnesses.push(harness);
	harness.setResponses([fauxAssistantMessage("Done: finished")]);
	const heard: Array<[string, boolean]> = [];
	const host: RelayHost = {
		permission: fakePermission("full", { api: fakeHost().api }),
		exposure: (id, exposed) => heard.push([id, exposed]),
	};
	const finish = vi.fn(async () => lastWord((message) => transport.ui.notify(message, "info")));
	const outcome = await transport.supervise(harness.session, {
		run: { task: "do the work", identity: IDENTITY, onProgress: () => undefined, host },
		history: { limit: 0, requests: 0 },
		outputDir: harness.tempDir,
		nonce: NONCE,
		finish,
		...options,
	});
	return { outcome, heard, finish };
}

describe("a supervised in-process child's last word", () => {
	it("reaches the relay before the outcome: a clean child is reported clean", async () => {
		const { outcome, heard, finish } = await finishing((notify) => notify(exposureMessage(false, NONCE)));
		expect(outcome.outcome).toBe("done");
		expect(heard).toEqual([["finisher", false]]);
		expect(finish).toHaveBeenCalledTimes(1);
	});

	it("reports a child that read untrusted output as exposed", async () => {
		const { heard } = await finishing((notify) => notify(exposureMessage(true, NONCE)));
		expect(heard).toEqual([["finisher", true]]);
	});

	it("hears nothing from a child that says nothing or signs with another secret: it stays unreported (untrusted)", async () => {
		expect((await finishing(() => undefined)).heard).toEqual([]);
		expect((await finishing((notify) => notify(exposureMessage(false, "another-secret")))).heard).toEqual([]);
	});

	it("still delivers the report when the shutdown fails, and says so", async () => {
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const { outcome, heard } = await finishing(async () => {
			throw new Error("shutdown broke");
		});
		expect(outcome.outcome).toBe("done");
		expect(outcome.text).toContain("finished");
		expect(heard).toEqual([]);
		expect(String(stderr.mock.calls.flat())).toContain("shutdown broke");
	});

	it("still delivers the report when the shutdown hangs, after the wait", async () => {
		const { outcome, heard } = await finishing(() => new Promise<void>(() => undefined), { finishWaitMs: 50 });
		expect(outcome.outcome).toBe("done");
		expect(heard).toEqual([]);
	});
});
