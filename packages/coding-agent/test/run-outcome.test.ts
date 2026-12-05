import { fauxAssistantMessage } from "@octocodeai/octocode-ai";
import { describe, expect, it } from "vitest";
import { createRunOutcome, recordRunFailure, recordRunMessage } from "../src/core/agent-session/run-outcome.ts";

const aborted = () => fauxAssistantMessage("", { stopReason: "aborted", errorMessage: "Request was aborted" });

describe("a failed recovery followed by cancellation", () => {
	it("keeps the recovery reason through the abort replies that stop the run", () => {
		const outcome = createRunOutcome();
		recordRunFailure(outcome, "Compaction could not free enough context");
		recordRunMessage(outcome, aborted());
		recordRunMessage(outcome, aborted());
		expect(outcome).toMatchObject({ status: "aborted", errorMessage: "Compaction could not free enough context" });
	});

	it("lets a successful retry clear the failure before a later cancellation", () => {
		const outcome = createRunOutcome();
		recordRunFailure(outcome, "Compaction failed");
		recordRunMessage(outcome, fauxAssistantMessage("recovered"));
		expect(outcome).toMatchObject({ status: "completed", errorMessage: undefined });
		recordRunMessage(outcome, aborted());
		expect(outcome.errorMessage).toBe("Request was aborted");
	});

	it("reports a new provider error after the recovery failure", () => {
		const outcome = createRunOutcome();
		recordRunFailure(outcome, "Compaction failed");
		recordRunMessage(outcome, fauxAssistantMessage("", { stopReason: "error", errorMessage: "Provider unavailable" }));
		expect(outcome).toMatchObject({ status: "failed", errorMessage: "Provider unavailable" });
	});
});
