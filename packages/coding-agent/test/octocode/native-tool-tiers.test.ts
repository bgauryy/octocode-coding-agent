import {
	NATIVE_TOOL_TIERS,
	NATIVE_PINNABLE_TOOLS,
	NATIVE_USAGE_ONLY_TOOLS,
} from "@octocodeai/octocode-contracts/config";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import octocode from "../../src/octocode/index.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

let saved: NodeJS.ProcessEnv;
beforeEach(() => {
	saved = { ...process.env };
	process.env.OCTOCODE_HOME = tmp();
	for (const key of ["OCTOCODE_SUBAGENT", "OCTOCODE_BROWSER_VISIBLE", "OCTOCODE_READ_ONLY"]) delete process.env[key];
});
afterEach(() => {
	process.env = saved;
});

describe("native tool tiers", () => {
	it("gives every registered native tool a tier", async () => {
		const fake = fakeHost({ mcpExposure: "direct" });
		Object.assign(fake.api.session, { getName: () => undefined });
		await octocode(fake.api);
		const ctx = fakeCtx({ cwd: tmp(), hasUI: true });
		Object.assign(ctx.ui, { onTerminalInput: () => () => undefined });
		await fake.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
		const missing = fake.api.tools
			.getAll()
			.map((tool) => tool.name)
			.filter((name) => !(name in NATIVE_TOOL_TIERS));
		expect(missing).toEqual([]);
	});

	it("names only tools some role registers", async () => {
		const registered = new Set<string>();
		for (const subagent of [false, true]) {
			if (subagent) process.env.OCTOCODE_SUBAGENT = "1";
			else delete process.env.OCTOCODE_SUBAGENT;
			const fake = fakeHost({ mcpExposure: "direct" });
			Object.assign(fake.api.session, { getName: () => undefined });
			await octocode(fake.api);
			const ctx = fakeCtx({ cwd: tmp(), hasUI: !subagent });
			Object.assign(ctx.ui, { onTerminalInput: () => () => undefined });
			await fake.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
			for (const tool of fake.api.tools.getAll()) registered.add(tool.name);
		}
		// `mcp` is the built-in client the host provides, not a feature registration.
		const stale = Object.keys(NATIVE_TOOL_TIERS).filter((name) => name !== "mcp" && !registered.has(name));
		expect(stale).toEqual([]);
	});

	it("keeps every tool a pin or the usage rule can defer common, and the rest core or common by name", () => {
		for (const name of [...NATIVE_PINNABLE_TOOLS, ...NATIVE_USAGE_ONLY_TOOLS])
			expect(NATIVE_TOOL_TIERS[name], name).toBe("common");
	});
});
