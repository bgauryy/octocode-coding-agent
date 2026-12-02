import { afterEach, describe, expect, it } from "vitest";
import { captureChild, describeRequest, prepareChild } from "../agent-context/capture.ts";
import { hostChild, type HostedChild } from "./harness.ts";

const hosted: HostedChild[] = [];
afterEach(async () => {
	for (const each of hosted.splice(0)) await each.host.dispose();
});

/** The first request a run host's start carries, described as the capture harness describes a process child's. */
async function viaRunHost(name: string, role: string | undefined) {
	const prepared = await prepareChild(name, role);
	try {
		const child = await hostChild(prepared);
		hosted.push(child);
		const { host } = child;
		const request = {
			context: { messages: [...(host.systemMessage ? [host.systemMessage] : []), ...host.startMessages] } as never,
			roleVariant: new Set(host.session.agent.state.tools.filter((tool) => tool.roleVariant).map((tool) => tool.name)),
			deferred: [],
		};
		return { prepared, host, request };
	} catch (error) {
		prepared.cleanup();
		throw error;
	}
}

describe("run host prompt and tools", () => {
	for (const [name, role] of [
		["general", undefined],
		["reviewer", "reviewer"],
		["lean", "lean"],
	] as const) {
		it(`${name}: the host's prompt and tool declarations are the process child's`, async () => {
			const processSide = await captureChild(name, role);
			const { prepared, host, request } = await viaRunHost(name, role);
			try {
				const hostSide = describeRequest(name, "child", role, request, prepared.normalize);
				expect(hostSide.sections).toEqual(processSide.sections);
				expect(host.toolDeclarations.map((tool) => tool.name)).toEqual(processSide.tools.map((tool) => tool.name));
				expect(hostSide.tools.map(({ name: n, description, parameters }) => ({ n, description, parameters }))).toEqual(
					processSide.tools.map(({ name: n, description, parameters }) => ({ n, description, parameters })),
				);
				expect(host.toolDeclarations.every((tool) => tool.runner === "host")).toBe(true);
				expect(host.systemPrompt.length).toBeGreaterThan(0);
			} finally {
				prepared.cleanup();
			}
		}, 120_000);
	}
});
