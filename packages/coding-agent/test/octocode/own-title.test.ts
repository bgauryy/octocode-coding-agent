import { afterEach, describe, expect, it } from "vitest";
import { ownTitle } from "../../src/octocode/shared/process-title.ts";
import { createEnvScope } from "../../src/octocode/subagents/run-host/scoped-env.ts";

const starting = process.title;
afterEach(() => {
	process.title = starting;
});

describe("the name a session answers to", () => {
	it("is the process title for the session that owns the process", () => {
		process.title = "octocode-agent-main-01a1a2c5";
		expect(ownTitle()).toBe("octocode-agent-main-01a1a2c5");
	});

	it("is the child's own title inside an in-process child, whatever the process is called", () => {
		process.title = "octocode-agent-main-01a1a2c5";
		const scope = createEnvScope({
			OCTOCODE_SUBAGENT: "1",
			OCTOCODE_AGENT_ID: "peppy-tide",
			OCTOCODE_AGENT_ROLE: "implementer",
		});
		expect(scope.run(ownTitle)).toBe("octocode-agent-implementer-peppy-tide");
		expect(ownTitle()).toBe("octocode-agent-main-01a1a2c5");
	});
});
