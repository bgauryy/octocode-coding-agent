import { NATIVE_TOOL_TIERS } from "@octocodeai/octocode-contracts/config";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deferredInputSchema } from "../../../mcp/src/api.ts";
import octocode from "../../src/octocode/index.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

/**
 * Octocode validates tool arguments against the schema and refuses a call that breaks a bound, echoing every argument back:
 * the model pays for its input twice and retries. So the extension's schemas describe shape (types, enums, required
 * fields) and never size or range; the tools normalize at runtime (clamp numbers, clip display labels, spill long text).
 */
const BOUNDS = [
	"maxLength",
	"minLength",
	"maxItems",
	"minItems",
	"maximum",
	"minimum",
	"exclusiveMaximum",
	"exclusiveMinimum",
	"pattern",
	"maxProperties",
	"minProperties",
];

function boundsIn(schema: unknown, at: string, found: string[]): string[] {
	if (Array.isArray(schema))
		schema.forEach((item, index) => {
			boundsIn(item, `${at}[${index}]`, found);
		});
	else if (schema && typeof schema === "object") {
		for (const [key, value] of Object.entries(schema)) {
			if (BOUNDS.includes(key)) found.push(`${at}.${key}`);
			boundsIn(value, `${at}.${key}`, found);
		}
	}
	return found;
}

let saved: NodeJS.ProcessEnv;
beforeEach(() => {
	saved = { ...process.env };
	process.env.OCTOCODE_HOME = tmp();
});
afterEach(() => {
	process.env = saved;
});

describe("tool schemas", () => {
	for (const subagent of [false, true]) {
		it(`carry no size or range bounds (${subagent ? "subagent" : "main session"})`, async () => {
			if (subagent) process.env.OCTOCODE_SUBAGENT = "1";
			const fake = fakeHost();
			Object.assign(fake.api.session, { getName: () => undefined });
			await octocode(fake.api);
			const ctx = fakeCtx({ cwd: tmp(), hasUI: !subagent });
			Object.assign(ctx.ui, { onTerminalInput: () => () => undefined });
			await fake.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
			const tools = fake.api.tools.getAll();
			expect(tools.length).toBeGreaterThan(5);
			const found = tools.flatMap((tool: { name: string; parameters: unknown }) =>
				boundsIn(tool.parameters, tool.name, []),
			);
			expect(found).toEqual([]);
		});
	}

	it("requires the skill names its execute reads", async () => {
		const fake = fakeHost({ mcpExposure: "direct" });
		Object.assign(fake.api.session, { getName: () => undefined });
		await octocode(fake.api);
		const ctx = fakeCtx({ cwd: tmp(), hasUI: true });
		Object.assign(ctx.ui, { onTerminalInput: () => () => undefined });
		await fake.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
		const skill = fake.api.tools.getAll().find((tool: { name: string }) => tool.name === "skill") as
			| { parameters: { required?: string[]; properties: { names: { description?: string } } } }
			| undefined;
		expect(skill?.parameters.required).toContain("names");
		expect(skill?.parameters.properties.names.description).toBeTruthy();
	});

	it("describes every field of render, nested ones too", async () => {
		const fake = fakeHost();
		Object.assign(fake.api.session, { getName: () => undefined });
		await octocode(fake.api);
		const ctx = fakeCtx({ cwd: tmp(), hasUI: true });
		Object.assign(ctx.ui, { onTerminalInput: () => () => undefined });
		await fake.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
		const render = fake.api.tools.getAll().find((tool: { name: string }) => tool.name === "render") as
			| { parameters: unknown }
			| undefined;
		expect(render).toBeDefined();
		const bare: string[] = [];
		const walk = (schema: unknown, at: string) => {
			if (!schema || typeof schema !== "object") return;
			const node = schema as { properties?: Record<string, object>; items?: unknown; description?: string };
			for (const [name, field] of Object.entries(node.properties ?? {})) {
				// `reason` carries no description by design (`shared/reason.ts`).
				if (name !== "reason" && !(field as { description?: string }).description) bare.push(`${at}.${name}`);
				walk(field, `${at}.${name}`);
			}
			walk(node.items, `${at}[]`);
		};
		// A deferred render declares thin parameters; its full schema, sent on use, is the one that must describe each field.
		walk(deferredInputSchema(render?.parameters) ?? render?.parameters, "render");
		expect(bare).toEqual([]);
	});

	it("names native tool fields in camelCase, except codemode's two kept snake_case fields", async () => {
		const fake = fakeHost({ mcpExposure: "direct" });
		Object.assign(fake.api.session, { getName: () => undefined });
		await octocode(fake.api);
		const ctx = fakeCtx({ cwd: tmp(), hasUI: true });
		Object.assign(ctx.ui, { onTerminalInput: () => () => undefined });
		await fake.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
		// `timeout_ms` carries its unit (every other timeout is seconds); both names are in saved blocks and docs.
		const kept = new Set(["codemode.timeout_ms", "codemode.save_as"]);
		const snake: string[] = [];
		for (const tool of fake.api.tools.getAll() as { name: string; parameters: unknown }[]) {
			if (!(tool.name in NATIVE_TOOL_TIERS)) continue;
			const walk = (schema: unknown) => {
				if (!schema || typeof schema !== "object") return;
				const node = schema as { properties?: Record<string, unknown>; items?: unknown };
				for (const [name, field] of Object.entries(node.properties ?? {})) {
					if (name.includes("_") && !kept.has(`${tool.name}.${name}`)) snake.push(`${tool.name}.${name}`);
					walk(field);
				}
				walk(node.items);
			};
			walk(tool.parameters);
		}
		expect(snake).toEqual([]);
	});
});
