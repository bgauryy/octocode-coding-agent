import { writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../../src/config.ts";
import { hookCalls } from "../../src/octocode/hooks/config/calls.ts";
import octocode from "../../src/octocode/index.ts";
import { initializeBashSyntax } from "../../src/octocode/permission/bash-syntax.ts";
import { evaluateSourcePolicy } from "../../src/octocode/permission/source-policy.ts";
import { parseSourcePolicy } from "../../src/octocode/permission/source-policy/rules.ts";
import { validateToolArguments } from "../../../ai/src/utils/validation.ts";
import { fakeCtx, fakeHost, theme } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

beforeAll(initializeBashSyntax);
afterEach(() => vi.unstubAllEnvs());

/**
 * A main session whose PATH holds one fake ACP adapter (`acp`, default) or no agent at all, with the `externalAgents`
 * setting on (default here), explicitly off, or unset (`null`: off by default): `external` also requires a
 * discoverable adapter.
 */
async function mainSession(options: { acp?: boolean; externalAgents?: boolean | null } = {}) {
	const bin = tmp();
	if (options.acp === false) vi.stubEnv("PATH", bin);
	else {
		writeFileSync(join(bin, "codex-acp"), "#!/bin/sh\n", { mode: 0o755 });
		vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH ?? ""}`);
	}
	// A home with no agent database, as before any session collaborated: the suite's own holds a trust decision, and a
	// team that finds a database opens it, which needs the session to have started.
	const home = tmp();
	vi.stubEnv("OCTOCODE_HOME", home);
	vi.stubEnv(ENV_AGENT_DIR, home); // the suite points the agent directory elsewhere; settings come from here
	const externalAgents = options.externalAgents === undefined ? true : options.externalAgents;
	if (externalAgents !== null) writeFileSync(join(home, "settings.json"), JSON.stringify({ externalAgents }));
	const fake = fakeHost();
	await octocode(fake.api);
	return { fake, agent: fake.tools.get("agent"), ctx: fakeCtx({ cwd: tmp() }) };
}

const names = (tool: { parameters: unknown }) => Object.keys((tool.parameters as { properties: object }).properties);

describe("the agent family in a main session", () => {
	it("registers task, coordinate, message and models as separate tools, none with a type field", async () => {
		const { fake } = await mainSession();
		for (const name of ["agent", "coordinate", "sendMessage", "models"]) expect(fake.tools.has(name)).toBe(true);
		for (const name of ["agent", "coordinate", "sendMessage"])
			expect(names(fake.tools.get(name))).not.toContain("type");
		expect(fake.tools.get("models").parameters.required).toEqual(["reason"]);
	});

	it("declares each tool's own fields under their own names", async () => {
		const { fake } = await mainSession();
		const agent = names(fake.tools.get("agent"));
		for (const field of ["task", "goal", "fork", "isolate", "paths", "tasks"]) expect(agent).toContain(field);
		for (const gone of ["context", "forkAt", "workingCopy", "mcp", "headless", "messages", "to", "action"])
			expect(agent).not.toContain(gone);
		const coordinate = names(fake.tools.get("coordinate"));
		for (const field of ["action", "id", "paths"]) expect(coordinate).toContain(field);
		expect(coordinate).not.toContain("withinMinutes");
		const message = names(fake.tools.get("sendMessage"));
		for (const field of ["to", "message", "delivery", "replyTo"]) expect(message).toContain(field);
		for (const gone of ["wake", "interrupt", "messages"]) expect(message).not.toContain(gone);
	});

	it("registers no externalAgent tool: vendor work goes through agent with runner, other sessions through sendMessage", async () => {
		expect((await mainSession()).fake.tools.has("externalAgent")).toBe(false);
	});

	it("accepts forkAt as an entry id, a message number written as text, or an integer", async () => {
		const { fake } = await mainSession();
		const t = fake.tools.get("agent")!;
		for (const forkAt of ["e1", "-1", 3])
			expect(() =>
				validateToolArguments(t, {
					type: "toolCall",
					id: "c",
					name: "agent",
					arguments: { reason: "r", task: "t", goal: "g", fork: true, forkAt },
				}),
			).not.toThrow();
	});

	it("runs coordinate through its own tool", async () => {
		const { fake, ctx } = await mainSession();
		const listed = await fake.tools
			.get("coordinate")!
			.execute("c1", { action: "list", reason: "who" }, undefined, undefined, ctx);
		expect(listed.content.length).toBeGreaterThan(0);
	});

	it("refuses each retired call shape and names the field to use", async () => {
		const { fake, ctx } = await mainSession();
		const refused = (tool: string, args: Record<string, unknown>) => {
			const t = fake.tools.get(tool)!;
			return expect(() =>
				validateToolArguments(t, { type: "toolCall", id: "c", name: tool, arguments: { reason: "r", ...args } }),
			);
		};
		refused("agent", { type: "task", task: "t", goal: "g" }).toThrow(
			/`type` was removed; drop it: `agent` starts a task; for messages or reservations call the `sendMessage` or `coordinate` tool/,
		);
		refused("agent", { task: "t", goal: "g", context: "fork" }).toThrow(/`context` is now fork/);
		refused("agent", { task: "t", goal: "g", fork: "maybe" }).toThrow(/fork.*boolean|boolean.*fork/s);
		refused("agent", { task: "t", goal: "g", isolate: true }).toThrow(/`isolate: true` is now `isolate: "worktree"`/);
		const forkAtAlone = () =>
			validateToolArguments(fake.tools.get("agent"), {
				type: "toolCall",
				id: "c",
				name: "agent",
				arguments: { reason: "r", task: "t", goal: "g", forkAt: 3, mcp: ["x"] },
			});
		expect(forkAtAlone).toThrow(/`mcp` is now servers/);
		expect(forkAtAlone).toThrow(/^(?![\s\S]*`forkAt`)/);
		refused("agent", { task: "t", goal: "g", workingCopy: true }).toThrow(/isolate: "copy"/);
		refused("agent", { task: "t", goal: "g", mcp: ["x"] }).toThrow(/`mcp` is now servers/);
		refused("agent", { task: "t", goal: "g", headless: true }).toThrow(
			/`headless` was removed; drop it: the browser profile sets it/,
		);
		refused("coordinate", { action: "list", withinMinutes: 5 }).toThrow(/`withinMinutes` is now since/);
		refused("coordinate", { action: "stop", subagent: "kid" }).toThrow(/`subagent` is now id/);
		refused("sendMessage", { to: "parent", message: "m", wake: false }).toThrow(/`wake` is now delivery/);
		refused("sendMessage", { to: "parent", message: "m", interrupt: true }).toThrow(/delivery: interrupt/);
		refused("sendMessage", { messages: [{ to: "a", message: "m" }] }).toThrow(/`messages` is now a `to` list/);
		refused("coordinate", { type: "coordinate", action: "list" }).toThrow(
			/`type` was removed; drop it: the tool itself is the type/,
		);
		// Claude Code's task field names are not ours either.
		refused("agent", { prompt: "p", description: "d" }).toThrow();
		await expect(
			fake.tools.get("agent").execute("c", { task: "t", reason: "r" }, undefined, undefined, ctx),
		).rejects.toThrow("A goal is required");
		await expect(
			fake.tools
				.get("agent")!
				.execute("c6", { task: "go on", resume: "general-nobody", reason: "r" }, undefined, undefined, ctx),
		).rejects.toThrow('No subagent "general-nobody" in this session');
	});

	it("renders a coordinate call with its own row", async () => {
		const { fake } = await mainSession();
		const coordinate = fake.tools.get("coordinate");
		const args = { action: "stop", id: "kid-1", reason: "r" };
		expect(coordinate.renderCall(args, theme, { args }).render(120).join("\n")).toMatch(/Coordinate.*stop kid-1/);
	});
});

describe("permission and hook policy for the agent tools", () => {
	const source = { path: "/home/test/.claude/settings.json", anchor: "/home/test/.claude" };
	const decide = (rule: string, toolName: string, input: Record<string, unknown>) =>
		evaluateSourcePolicy(
			parseSourcePolicy({ permissions: { deny: [rule] } }, source),
			{ toolName, input, toolCallId: "one", active: true },
			"/work",
		).decision;

	it("matches each tool's rule name and the task's own arguments", () => {
		const task = { goal: "g", task: "t", profile: "reviewer", reason: "r" };
		expect(decide("Agent(reviewer)", "agent", task)).toBe("deny");
		expect(decide("Agent(researcher)", "agent", task)).toBe("none");
		expect(decide("agent.message", "sendMessage", { to: "parent", message: "m", reason: "r" })).toBe("deny");
		expect(decide("agent.coordinate", "coordinate", { action: "list", reason: "r" })).toBe("deny");
		expect(decide("agent.coordinate", "sendMessage", { to: "parent", reason: "r" })).toBe("none");
		expect(decide("Agent", "coordinate", { action: "list", reason: "r" })).toBe("none");
	});

	it("gives hooks the task call as Claude Code's Task", () => {
		const input = { goal: "g", task: "t", reason: "r" };
		expect(hookCalls("agent", input, "/work")).toEqual([
			{ names: ["agent", "Task"], tool_name: "agent", tool_input: input },
		]);
	});
});
