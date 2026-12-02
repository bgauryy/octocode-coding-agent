import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { baseEnv, prepareChild, type PreparedChild } from "../agent-context/capture.ts";
import { approveFixtureHooks } from "../guard-helpers.ts";
import { channel, toolResult } from "./calls.ts";
import { hostChild } from "./harness.ts";

const open: Array<{ prepared: PreparedChild; pipe: ReturnType<typeof channel> }> = [];
afterEach(async () => {
	for (const each of open.splice(0)) {
		await each.pipe.hosts.dispose();
		each.prepared.cleanup();
	}
});

const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/** A child whose project configures one PreToolUse command hook, approved as the user would approve it. */
async function withPreToolUseHook(command: (marker: string) => string, hooks: "off" | "decisions" | "all") {
	const prepared = await prepareChild("implementer", "implementer");
	const marker = path.join(prepared.fx.root, "hook-input.json");
	fs.mkdirSync(path.join(prepared.runIn.cwd, ".octocode"), { recursive: true });
	fs.writeFileSync(
		path.join(prepared.runIn.cwd, ".octocode", "hooks.json"),
		JSON.stringify({
			hooks: { PreToolUse: [{ hooks: [{ type: "command", command: command(marker), timeout: 30 }] }] },
		}),
	);
	approveFixtureHooks(prepared.runIn.cwd, prepared.fx.home, { guard: { env: baseEnv(prepared.fx) } });
	const child = await hostChild(prepared, { identity: { hooks } });
	const pipe = channel();
	pipe.add(child.host);
	open.push({ prepared, pipe });
	return { prepared, pipe, runId: child.host.runId, marker };
}

const write = (file: string) => ({
	reason: "write",
	queries: [{ reason: "write", type: "write", path: file, content: "hooked\n" }],
});

describe("hooks through the run host", () => {
	it("runs the project's PreToolUse hook for a call, with the call as its input", async () => {
		const { prepared, pipe, runId, marker } = await withPreToolUseHook((file) => `cat > ${quote(file)}`, "decisions");
		const target = path.join(prepared.runIn.cwd, "hooked.txt");
		const result = toolResult(
			await pipe.call(runId, "tool.execute", { toolCallId: "h1", name: "file", input: write(target) }),
		);
		expect(result.isError).toBe(false);
		const input = JSON.parse(fs.readFileSync(marker, "utf8")) as { hook_event_name: string; tool_input: unknown };
		expect(input.hook_event_name).toBe("PreToolUse");
		expect(JSON.stringify(input.tool_input)).toContain(target);
	}, 60_000);

	it("a hook that refuses the call stops it: an error result, nothing written", async () => {
		const { prepared, pipe, runId } = await withPreToolUseHook(() => "echo refused-by-hook >&2; exit 2", "decisions");
		const target = path.join(prepared.runIn.cwd, "stopped.txt");
		const result = toolResult(
			await pipe.call(runId, "tool.execute", { toolCallId: "h2", name: "file", input: write(target) }),
		);
		expect(result.isError).toBe(true);
		expect(fs.existsSync(target)).toBe(false);
	}, 60_000);

	it("a child whose hooks mode is off runs none", async () => {
		const { prepared, pipe, runId, marker } = await withPreToolUseHook((file) => `cat > ${quote(file)}`, "off");
		const target = path.join(prepared.runIn.cwd, "unhooked.txt");
		const result = toolResult(
			await pipe.call(runId, "tool.execute", { toolCallId: "h3", name: "file", input: write(target) }),
		);
		expect(result.isError).toBe(false);
		expect(fs.existsSync(marker)).toBe(false);
	}, 60_000);
});
