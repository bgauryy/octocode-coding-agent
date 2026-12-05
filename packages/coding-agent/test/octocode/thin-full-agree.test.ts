import { NATIVE_TOOL_TIERS } from "@octocodeai/octocode-contracts/config";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { thinParameters } from "../../../mcp/src/api.ts";
import octocode from "../../src/octocode/index.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

interface Schema {
	properties?: Record<string, { enum?: string[]; type?: string }>;
	required?: string[];
}

let saved: NodeJS.ProcessEnv;
beforeEach(() => {
	saved = { ...process.env };
	process.env.OCTOCODE_HOME = tmp();
	for (const key of ["OCTOCODE_SUBAGENT", "OCTOCODE_BROWSER_VISIBLE", "OCTOCODE_READ_ONLY"]) delete process.env[key];
});
afterEach(() => {
	process.env = saved;
});

describe("thin and full declarations of common-tier tools", () => {
	it("agree on field names, required fields and the values a field allows", async () => {
		const fake = fakeHost({ mcpExposure: "direct" });
		Object.assign(fake.api.session, { getName: () => undefined });
		await octocode(fake.api);
		const ctx = fakeCtx({ cwd: tmp(), hasUI: true });
		Object.assign(ctx.ui, { onTerminalInput: () => () => undefined });
		await fake.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
		const common = fake.api.tools
			.getAll()
			.filter((tool: { name: string }) => NATIVE_TOOL_TIERS[tool.name] === "common") as {
			name: string;
			parameters: Schema;
		}[];
		expect(common.length).toBeGreaterThan(3);
		const disagreements: string[] = [];
		for (const { name, parameters: full } of common) {
			const thin = thinParameters(full, { nested: false }) as Schema;
			const names = (schema: Schema) => Object.keys(schema.properties ?? {}).sort();
			if (names(thin).join() !== names(full).join()) disagreements.push(`${name}: field names`);
			if ([...(thin.required ?? [])].sort().join() !== [...(full.required ?? [])].sort().join())
				disagreements.push(`${name}: required`);
			for (const [field, schema] of Object.entries(full.properties ?? {}))
				if (schema.enum && schema.enum.length <= 16 && thin.properties?.[field]?.enum?.join() !== schema.enum.join())
					disagreements.push(`${name}.${field}: enum`);
		}
		expect(disagreements).toEqual([]);
	});
});
