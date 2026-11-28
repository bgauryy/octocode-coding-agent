import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import { agentSurface } from "../../src/octocode/native/tools/agent/tool.ts";
import { shellScript } from "../../src/octocode/files/bash-jobs/shell.ts";
import octocode from "../../src/octocode/index.ts";
import { validateToolArguments } from "../../../ai/src/utils/validation.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

const validate = (tool: any, args: Record<string, unknown>) =>
	validateToolArguments(tool, { type: "toolCall", id: "c", name: tool.name, arguments: args as never });

describe("agent tool family", () => {
	it("passes a live update and the result of the registered tool through unchanged", async () => {
		const fake = fakeHost();
		const surface = agentSurface(fake.api);
		const progress = { content: [{ type: "text" as const, text: "working" }], details: { elapsed: 1 } };
		surface.register({
			name: "agent",
			label: "Task",
			description: "Task",
			parameters: Type.Object({}),
			execute: async (_id, _input, _signal, update) => {
				update?.(progress);
				return progress;
			},
		});
		const update = vi.fn();
		const result = await fake.tools
			.get("agent")!
			.execute("id", { reason: "r" }, new AbortController().signal, update, fakeCtx({ cwd: tmp() }));
		expect(update).toHaveBeenCalledWith(progress);
		expect(result).toEqual(progress);
	});

	it("registers each tool under its own name and runs it with the arguments it was sent", async () => {
		const fake = fakeHost();
		const surface = agentSurface(fake.api);
		const execute = vi.fn(async (_id, _input, signal) => ({
			content: [{ type: "text" as const, text: "failed" }],
			isError: true,
			details: { aborted: signal.aborted },
		}));
		surface.register({
			name: "sendMessage",
			label: "external",
			description: "External",
			parameters: Type.Object({ action: Type.Literal("list") }),
			execute,
		});
		expect([...fake.tools.keys()]).toEqual(["sendMessage"]);
		expect(surface.has("sendMessage")).toBe(true);
		expect(surface.has("agent")).toBe(false);
		const signal = new AbortController().signal;
		const result = await fake.tools
			.get("sendMessage")!
			.execute("id", { action: "list", reason: "r" }, signal, undefined, fakeCtx({ cwd: tmp() }));
		expect(execute).toHaveBeenCalledWith("id", { action: "list", reason: "r" }, signal, undefined, expect.anything());
		expect(result).toMatchObject({ isError: true, details: { aborted: false } });
		expect(() =>
			validate(fake.tools.get("sendMessage"), { action: "list", reason: "r", skills: ["release"] }),
		).toThrow();
		expect(() => validate(fake.tools.get("sendMessage"), { action: "spawn", reason: "r" })).toThrow();
	});

	it("refuses to register a tool twice", () => {
		const surface = agentSurface(fakeHost().api);
		const tool = { name: "agent", label: "a", description: "a", parameters: Type.Object({}), execute: vi.fn() };
		surface.register(tool);
		expect(() => surface.register(tool)).toThrow("registered twice");
	});

	it("validates input like a directly registered tool: coercion, optional nulls and a named field", async () => {
		const fake = fakeHost();
		const surface = agentSurface(fake.api);
		const execute = vi.fn(async (_id, input) => ({
			content: [{ type: "text" as const, text: "ok" }],
			details: { input },
		}));
		surface.register({
			name: "agent",
			label: "Task",
			description: "Task",
			parameters: Type.Object({ task: Type.String(), background: Type.Optional(Type.Boolean()) }),
			execute,
		});
		const agent = fake.tools.get("agent")!;
		expect(validate(agent, { task: "a", background: "true", reason: "r" })).toEqual({
			task: "a",
			background: true,
			reason: "r",
		});
		expect(validate(agent, { task: "b", background: null, reason: "r" })).toEqual({ task: "b", reason: "r" });
		expect(() => validate(agent, { background: true, reason: "r" })).toThrow(/task/);
	});

	it("gives a tool's renderers its own arguments as context.args, also for an error", () => {
		const fake = fakeHost();
		const surface = agentSurface(fake.api);
		const seen: unknown[] = [];
		const component = { render: () => [], invalidate() {} } as never;
		surface.register({
			name: "sendMessage",
			label: "Message",
			description: "Message",
			parameters: Type.Object({ to: Type.String() }),
			execute: async () => ({ content: [], details: {} }),
			renderCall: (_args, _theme, context) => (seen.push(context.args), component),
			renderResult: (_result, _options, _theme, context) => (seen.push(context.args), component),
		});
		const message = fake.tools.get("sendMessage")!;
		const args = { to: "inky" };
		message.renderCall(args, {}, { args });
		message.renderResult({ content: [{ type: "text", text: "boom" }], details: {}, isError: true }, {}, {}, { args });
		expect(seen).toEqual([{ to: "inky" }, { to: "inky" }]);
	});

	it("lists the commands this session registered in /status, not a fixed set", async () => {
		const fake = fakeHost();
		await octocode(fake.api);
		const ctx = fakeCtx({ cwd: tmp() });
		await fake.commands.get("status").handler("", ctx);
		const line = ctx.ui.notes
			.map((note: { message: string }) => note.message)
			.join("\n")
			.split("\n")
			.find((text: string) => text.startsWith("Commands: "));
		const native = [...fake.commands.keys()].filter((name) => !["octocode"].includes(name));
		for (const name of [...native, "mcp"]) expect(line).toContain(`/${name}`);
	});

	it("keeps only coordination and messaging in a child without an installed runner", async () => {
		vi.stubEnv("OCTOCODE_SUBAGENT", "1");
		vi.stubEnv("PATH", tmp());
		try {
			const fake = fakeHost();
			await octocode(fake.api);
			for (const name of ["coordinate", "sendMessage"]) expect(fake.tools.has(name)).toBe(true);
			for (const name of ["agent", "models", "read", "powershell"]) expect(fake.tools.has(name)).toBe(false);
		} finally {
			vi.unstubAllEnvs();
		}
	});
});

it("keeps shell prefixes separate across syntaxes", () => {
	expect(shellScript("echo hi", { type: "bash", commandPrefix: "export TEST=1" })).toBe("export TEST=1\necho hi");
	const script = shellScript("Write-Output hi", { type: "powershell", commandPrefix: "export TEST=1" });
	expect(script).toContain("[Console]::OutputEncoding");
	expect(script).toContain("Write-Output hi");
	expect(script).not.toContain("export TEST");
});
