import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { renderAgentReference, withAgentReference } from "../../scripts/generate-agent-reference.ts";

const doc = () => readFileSync(new URL("../../docs/subagents.md", import.meta.url), "utf-8");

describe("generated agent reference", () => {
	it("is stable across runs and lists the bundled agents", () => {
		const first = renderAgentReference();
		expect(renderAgentReference()).toBe(first);
		for (const id of ["general", "researcher", "reviewer", "implementer", "lean"]) expect(first).toContain(`\`${id}\``);
		expect(first).not.toMatch(/\/Users\/|\/tmp\/|\/var\//);
	});

	it("is what docs/subagents.md holds", () => {
		expect(withAgentReference(doc()), "docs/subagents.md is stale; run yarn run generate:agent-reference").toBe(doc());
	});
});
