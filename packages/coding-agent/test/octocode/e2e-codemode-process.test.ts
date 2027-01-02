import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	type Endpoint,
	killEverything,
	outputOfRuns,
	sandbox,
	script,
	startEndpoint,
	type Step,
} from "./e2e-real-process-harness.ts";

/**
 * `codemode` in a real CLI process started from source, as a user's session runs it: the executor is a second process
 * that the CLI starts under the executor's sandbox. Asserted on what the model is sent back and on the process ending.
 */
vi.setConfig({ testTimeout: 120_000 });

let endpoint: Endpoint;
beforeAll(async () => {
	endpoint = await startEndpoint();
});
afterAll(async () => {
	await killEverything();
	await endpoint?.close();
});

const results = (steps: readonly Step[]) =>
	endpoint.requests.filter((one) => one.script === script(steps).slice("B64SCRIPT:".length)).at(-1)?.toolResults ?? [];

describe.runIf(process.platform === "darwin")("codemode in a real process", () => {
	it("answers a script and ends the run", async () => {
		const box = sandbox(endpoint);
		fs.writeFileSync(path.join(box.project, "data.txt"), "codemode-file-marker\n");
		const steps: Step[] = [
			{ tool: "codemode", args: { code: 'print((await fs.read("data.txt")).trim() + " " + (6 * 7));' } },
			{ text: "final-text" },
		];
		const run = box.start(["-p", script(steps)]);
		const { code } = await run.exited;
		if (code !== 0) console.error(outputOfRuns());
		expect(code).toBe(0);
		expect(run.stdout().trim()).toBe("final-text");
		expect(results(steps)[0]).toContain("codemode-file-marker 42");
	});
});
