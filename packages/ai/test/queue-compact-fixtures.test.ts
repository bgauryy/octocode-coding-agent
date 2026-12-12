import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { planModel, type QueueDrainFacts } from "../src/model-planner.ts";
import {
	compactQueueFixtures,
	compactQueueFixturePath,
	writeCompactQueueFixtures,
} from "./provider-split/queue-compact-fixtures.ts";

it("keeps every grouped queue decision with compact TypeScript facts read by Rust", () => {
	if (process.env.OCTOCODE_TEST_UPDATE_WIRE_FIXTURES === "1") writeCompactQueueFixtures();
	const fixture = readFileSync(compactQueueFixturePath, "utf8");
	expect(fixture).toBe(compactQueueFixtures());
	for (const line of fixture.trim().split("\n")) {
		const row = JSON.parse(line) as { input: QueueDrainFacts; plan: { count: number } };
		expect(planModel("queue-drain", row.input)).toEqual(row.plan);
	}
});
