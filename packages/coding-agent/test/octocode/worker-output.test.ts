import { createToolDisplayAttacher } from "../../src/modes/rpc/tool-display.ts";
import { describe, expect, it } from "vitest";
import { getApplicationPort } from "../../src/core/application/index.ts";
import type { AgentSession, AgentSessionEvent } from "../../src/core/agent-session.ts";
import { agentTaskDisplay, agentMessageDisplay } from "../../src/octocode/subagents/display.ts";
import { fenceUntrusted } from "../../src/octocode/shared/fence.ts";
import { WorkspaceRuntime } from "../../src/octocode/workspace/runtime.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";
import { displayText } from "../../src/octocode/render/display.ts";

const skill = { name: "octocode-subagents", location: "/private/SKILL.md" };
const instructions = {
	type: "text",
	text: `<skill name="${skill.name}" location="${skill.location}">\nINTERNAL_RULES\n</skill>`,
};
const report = "done: project.txt = 5 seconds";
const warning = "Warning: check the original evidence.";
function output(mode: string) {
	const structured = mode === "valid" || mode === "invalid" || mode === "partial";
	const status = mode === "partial" ? "valid" : mode;
	const text =
		mode === "background"
			? "Started worker in the background."
			: fenceUntrusted(
					"Subagent worker reported done · cite as report:worker",
					(mode === "partial" ? report.replace("done:", "partial:") : report) +
						(structured ? '\nStructured result:\n```json\n{"hidden":"MACHINE_VALUE"}\n```' : ""),
					{ footer: warning },
				);
	return {
		content: [{ type: "text", text }, instructions],
		details: {
			id: "worker",
			status: mode === "background" ? "background" : "done",
			outcome: mode === "partial" ? "partial" : "done",
			loadedSkills: [skill],
			toolCalls: 1,
			activity: [],
			...(structured
				? {
						structured: {
							version: 1,
							status,
							...(mode === "invalid" ? { error: { code: "schema" } } : { data: { hidden: "MACHINE_VALUE" } }),
						},
					}
				: {}),
		},
	};
}

describe("worker output", () => {
	it("preserves skill examples from workers and explicitly requested skills", () => {
		expect(displayText({ content: [instructions], details: { loadedSkills: [skill] } })).toBe(instructions.text);
		expect(displayText({ ...output("plain"), details: {} })).toContain(instructions.text);
		const data = output("plain");
		expect(displayText({ ...data, details: { ...data.details, skills: [skill] } })).toContain(instructions.text);
		expect(displayText({ ...data, content: [instructions, ...data.content] })).toContain(instructions.text);
	});
	for (const mode of ["plain", "valid", "invalid", "partial", "background"]) {
		it.each(["live", "restored"])("shows only the " + mode + " report in %s application views", async (view) => {
			const result = output(mode);
			const isError = mode === "invalid" || mode === "partial";
			const call = { toolCallId: "worker-call", toolName: "agent" };
			const message = { role: "toolResult", ...call, ...result, isError, timestamp: Date.now() };
			const original = JSON.stringify(message);
			let receive: ((event: AgentSessionEvent) => void) | undefined;
			const session = {
				sessionId: "worker-view",
				messages: view === "restored" ? [message] : [],
				isStreaming: false,
				getToolRenderers: () => ({ display: agentTaskDisplay }),
				subscribe(fn: typeof receive) {
					receive = fn;
					return () => {};
				},
			} as unknown as AgentSession;
			const application = getApplicationPort(session);
			if (view === "live") {
				receive?.({ type: "tool_execution_start", ...call, args: {} });
				receive?.({ type: "tool_execution_end", ...call, result, isError });
			}
			const terminal = application.getSnapshot().tools?.[0];
			expect(JSON.stringify(terminal)).not.toMatch(/INTERNAL_RULES|SKILL.md/);
			const fake = fakeHost();
			new WorkspaceRuntime(fake.api, { application: () => application } as never);
			await fake.emit("session_start", {}, fakeCtx({ cwd: process.cwd() }));
			const tool = application.getSnapshot().tools?.[0];
			const attach = createToolDisplayAttacher(() => ({ display: agentTaskDisplay }));
			attach({ type: "tool_execution_start", ...call, args: {} });
			const event = attach({ type: "tool_execution_end", ...call, result, isError });
			expect("result" in event && event.result).toBe(result);
			const rpc = "display" in event ? event.display : undefined;
			for (const text of [
				JSON.stringify(rpc),
				JSON.stringify(terminal?.display),
				JSON.stringify(tool?.display),
				tool?.text,
			]) {
				expect(text).toBeTruthy();
				expect(text).not.toMatch(/INTERNAL_RULES|SKILL.md|<<<untrusted-|MACHINE_VALUE/);
				if (mode === "background") {
					expect(text?.toLowerCase()).toContain("background");
					continue;
				}
				expect(text).toContain("project.txt = 5 seconds");
				expect(text).toContain(warning);
				if (mode !== "plain") expect(text).toContain("Structured result: " + (mode === "partial" ? "valid" : mode));
				if (mode === "partial") expect(text).toContain("partial:");
				if (isError) expect(text).not.toMatch(/reported done|done:/i);
			}
			expect(JSON.stringify(message)).toBe(original);
			expect(original).toContain("INTERNAL_RULES");
		});
	}
	it("keeps the warning on a structured background report", () => {
		const result = output("valid");
		expect(JSON.stringify(agentMessageDisplay({ ...result, content: result.content[0].text }))).toContain(warning);
	});
});
