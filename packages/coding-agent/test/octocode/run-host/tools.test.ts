import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { degrade } from "../../../src/octocode/ask/degrade.ts";
import type { RelayHost } from "../../../src/octocode/subagents/relay.ts";
import { prepareChild, type PreparedChild } from "../agent-context/capture.ts";
import { channel, textOf, toolResult } from "./calls.ts";
import { type HostedChild, hostChild } from "./harness.ts";

const open: Array<{ prepared: PreparedChild; child: HostedChild; channel: ReturnType<typeof channel> }> = [];
afterEach(async () => {
	for (const each of open.splice(0)) {
		await each.channel.hosts.dispose();
		each.prepared.cleanup();
	}
});

async function started(role?: string, options: Parameters<typeof hostChild>[1] = {}) {
	const prepared = await prepareChild(role ?? "general", role);
	const child = await hostChild(prepared, options);
	const pipe = channel();
	pipe.add(child.host);
	open.push({ prepared, child, channel: pipe });
	return { prepared, child, pipe, runId: child.host.runId };
}

const write = (file: string, content: string) => ({
	reason: "write",
	queries: [{ reason: "write", type: "write", path: file, content }],
});

describe("tool.execute through the run host", () => {
	it("runs a file write through the session's tools: the disk changes and the result carries blocks", async () => {
		const { prepared, pipe, runId } = await started();
		const target = path.join(prepared.runIn.cwd, "hosted.txt");
		const result = toolResult(
			await pipe.call(runId, "tool.execute", { toolCallId: "t1", name: "file", input: write(target, "hello\n") }),
		);
		expect(result.isError).toBe(false);
		expect(fs.readFileSync(target, "utf8")).toBe("hello\n");
		expect(result.content.length).toBeGreaterThan(0);
		expect(textOf(result)).toContain("hosted.txt");
	}, 60_000);

	it("an unknown tool and invalid arguments come back as error results, not failures", async () => {
		const { pipe, runId } = await started();
		const unknown = toolResult(
			await pipe.call(runId, "tool.execute", { toolCallId: "t2", name: "no_such_tool", input: {} }),
		);
		expect(unknown.isError).toBe(true);
		const invalid = toolResult(
			await pipe.call(runId, "tool.execute", { toolCallId: "t3", name: "file", input: { nope: 1 } }),
		);
		expect(invalid.isError).toBe(true);
	}, 60_000);
});

/** The parent's UI for a relayed dialog: `pick` answers each select (an approval's options), and every dialog is recorded. */
function parentUi(pick: (title: string, options: string[]) => string | undefined) {
	const dialogs = {
		select: vi.fn(async (title: string, options: string[]) => pick(title, options)),
		confirm: vi.fn(async () => true),
		input: vi.fn(async () => undefined),
		notify: vi.fn(),
	};
	const ask = vi.fn((questions: Parameters<typeof degrade>[1], opts?: Parameters<typeof degrade>[2]) =>
		degrade(dialogs as unknown as Parameters<typeof degrade>[0], questions, opts),
	);
	return { ...dialogs, ask };
}

const relayHost = (ui: ReturnType<typeof parentUi>): RelayHost => ({
	permission: { allows: () => false, relayedAllow: vi.fn(), adopt: vi.fn(), relayNote: vi.fn() },
	ui,
});

/** A manual-mode child whose dialogs go to the parent: `manual` asks before every file change. */
const manual = { permission: { mode: "manual" as const, grants: [] }, relay: true };

describe("permission through the run host", () => {
	it("asks the parent before a change the mode asks about; a refusal is a result and nothing is written", async () => {
		const ui = parentUi((_title, options) => options.find((option) => /^Reject all$/.test(option)));
		const { prepared, pipe, runId } = await started("implementer", { relayHost: relayHost(ui), identity: manual });
		const target = path.join(prepared.runIn.cwd, "denied.txt");
		const result = toolResult(
			await pipe.call(runId, "tool.execute", { toolCallId: "p1", name: "file", input: write(target, "no\n") }),
		);
		expect(ui.select.mock.calls.length + ui.ask.mock.calls.length).toBeGreaterThan(0);
		expect(result.isError).toBe(true);
		expect(fs.existsSync(target)).toBe(false);
	}, 60_000);

	it("runs the call once the parent allows it", async () => {
		const ui = parentUi((_title, options) => options.find((option) => /^Apply all$/.test(option)));
		const { prepared, pipe, runId } = await started("implementer", { relayHost: relayHost(ui), identity: manual });
		const target = path.join(prepared.runIn.cwd, "allowed.txt");
		const result = toolResult(
			await pipe.call(runId, "tool.execute", { toolCallId: "p2", name: "file", input: write(target, "yes\n") }),
		);
		expect(ui.ask).toHaveBeenCalled();
		expect(result.isError).toBe(false);
		expect(fs.readFileSync(target, "utf8")).toBe("yes\n");
	}, 60_000);

	it("a child with no parent session to ask is refused the call, not allowed it", async () => {
		const { prepared, pipe, runId } = await started("implementer", {
			identity: { permission: { mode: "manual", grants: [] } },
		});
		const target = path.join(prepared.runIn.cwd, "nobody.txt");
		const result = toolResult(
			await pipe.call(runId, "tool.execute", { toolCallId: "p3", name: "file", input: write(target, "x\n") }),
		);
		expect(result.isError).toBe(true);
		expect(fs.existsSync(target)).toBe(false);
	}, 60_000);
});
