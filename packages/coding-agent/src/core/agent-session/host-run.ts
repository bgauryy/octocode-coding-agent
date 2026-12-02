/**
 * A run whose loop lives outside this session (the Rust runtime's run host). The session prepares the run as `prompt`
 * would, so the prompt and tool loadout are the ones a process child builds, but sends nothing: the caller's loop
 * makes the requests and runs each tool call through the session's pipeline (`agent.beforeToolCall`, the tool,
 * `agent.afterToolCall`).
 */

import { randomUUID } from "node:crypto";
import type { AgentMessage, AgentTool } from "@octocodeai/octocode-agent-core";
import { getCurrentSystemMessage, type SystemMessage, toToolDeclaration } from "@octocodeai/octocode-ai";
import type { SessionInternals } from "./host.ts";
import { expandSkillInput, runInputHandlers } from "./prompt-expansion.ts";
import type { SessionRunLoop } from "./run-loop.ts";
import { createRunOutcome } from "./run-outcome.ts";
import type { SessionToolLoadout } from "./tool-loadout.ts";

/** What the first request of a hosted run is made of. */
export interface HostRunStart {
	/** The messages the run starts with: a prompt patch when the prompt changed, the task, and what `before_agent_start` handlers added. */
	messages: AgentMessage[];
	/** The leading system message the model sees: its content and sections replayed over the transcript, and the declaration of every tool the session can run (what the agent loop declares before a first request). */
	systemMessage: SystemMessage | undefined;
	/** The tools the request declares, as implementations. */
	tools: AgentTool[];
}

export async function startHostRun(
	host: Pick<SessionInternals, "session" | "run">,
	runLoop: SessionRunLoop,
	tools: SessionToolLoadout,
	task: string,
): Promise<HostRunStart> {
	const { session, run } = host;
	if (run.active) throw new Error("A run is already active in this session.");
	run.logicalTurnId = randomUUID();
	run.outcome = createRunOutcome();
	run.hasRun = true;
	run.active = true;
	try {
		// The task takes the way a prompt does (`prompting.ts`): `input` handlers, skill commands and templates.
		const processed = await runInputHandlers(session.featureHost, task, undefined, "rpc");
		if (!processed) throw new Error("A feature's input handler consumed the task of a hosted run.");
		const { text, expandedPaths } = expandSkillInput({ session, cwd: session.sessionManager.getCwd() }, processed.text);
		const prepared = await runLoop.prepareRun(
			{ messageType: "user", prompt: text, images: processed.images },
			{ text: processed.text, images: processed.images, source: "rpc", expandedPaths },
		);
		// What the loop does with its first batch: the `user_input` hooks may add context or refuse the task, mentioned
		// skills join the task, and a changed tool loadout is declared.
		const committed: AgentMessage[] = [];
		const input = await session.agent.prepareInput?.(
			{ kind: "initial", messages: prepared },
			undefined,
			async (batch) => {
				committed.push(...batch);
			},
		);
		if (input?.stop) throw new Error("A feature's user_input handler refused the task of a hosted run.");
		const messages = session.agent.prepareInput ? [...committed, ...(input?.messages ?? [])] : prepared;
		const history = [...session.agent.state.messages, ...messages];
		const tools = session.agent.state.tools.slice();
		const prompt = getCurrentSystemMessage(history);
		const systemMessage: SystemMessage = {
			role: "system",
			content: "",
			...prompt,
			...(tools.length > 0 ? { toolsAdded: tools.map(toToolDeclaration) } : {}),
			timestamp: prompt?.timestamp ?? Date.now(),
		};
		return { messages, systemMessage, tools };
	} catch (error) {
		endHostRun(host, tools);
		throw error;
	}
}

export function endHostRun(host: Pick<SessionInternals, "run">, tools: SessionToolLoadout): void {
	host.run.active = false;
	host.run.logicalTurnId = undefined;
	tools.runSystemPromptOptions = undefined;
}
