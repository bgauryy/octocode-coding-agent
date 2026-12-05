import { describe, expect, it } from "vitest";
import { bashSchema } from "../../src/core/tools/bash/schema.ts";
import { bashParameters } from "../../src/octocode/files/bash/declaration.ts";

const timeout = (schema: unknown) =>
	(schema as { properties: { timeout: { description: string } } }).properties.timeout.description;

describe("bash declarations", () => {
	it("describe timeout's default the same way", () => {
		for (const schema of [bashSchema, bashParameters]) {
			expect(timeout(schema)).toContain("Unset: never stopped");
			expect(timeout(schema)).not.toContain("no default timeout");
		}
	});

	it("declare the core fields with the core field types", () => {
		const core = bashSchema.properties;
		const native = bashParameters.properties;
		expect(native.maxOutputTokens).toBe(core.maxOutputTokens);
		expect(native.timeout.type).toBe(core.timeout.type);
		expect(native.command.type).toBe(core.command.type);
	});
});
