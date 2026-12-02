import { randomBytes } from "node:crypto";
import fs from "node:fs";
import type { AgentMessage } from "@octocodeai/octocode-agent-core";
import type { SystemMessage } from "@octocodeai/octocode-ai";
import { SHELL_GROUPS_FILE_ENV } from "../../shared/shell-groups.ts";
import type { AgentSession } from "../../../core/agent-session.ts";
import type { HostPortHandler } from "../../../core/rust-core/host-ports.ts";
import { writeRolePrompt } from "../../native/prompts/role.ts";
import { sessionOutputDir } from "../../shared/home.ts";
import {
	type ChildResourceFiles,
	prepareChildResourceFilesAsync,
	removeChildResourceFilesAsync,
} from "../process/handoff-files.ts";
import { subagentProcessEnv, writeNonceFile } from "../process/env.ts";
import type { ChildRun } from "../process/run-phase.ts";
import { declarationsOf, promptOf, type RunToolDeclaration } from "./convert.ts";
import { modelStream } from "./model.ts";
import { relayUi } from "./relay-ui.ts";
import { createRunScope } from "./run-scope.ts";
import { outsideRunEnv } from "./scoped-env.ts";
import { assertNoProcessWideSandbox, createChildSession, type RunHostParent } from "./session.ts";
import { runHostRefusal } from "./support.ts";
import { toolExecute } from "./tools.ts";
import { RunHostUnsupported } from "./unsupported.ts";

export { RunHostUnsupported } from "./unsupported.ts";
export type { RunHostParent } from "./session.ts";

/** The ports a run host serves (stage 1); the others stay with the runtime. */
interface RunHostHandlers {
	"tool.execute": HostPortHandler<"tool.execute">;
	"model.stream": HostPortHandler<"model.stream">;
}

/**
 * The service behind the host ports of one run: a headless child session built in this process as a process child
 * builds it in its own, but never running its own loop. The runtime's loop asks it for tool results and model
 * streams; it answers from the session's tool pipeline and stream function.
 */
export interface RunHost {
	readonly runId: string;
	/** The session, for the caller's inspection; it is driven only through `handlers`. */
	readonly session: AgentSession;
	/** The child's environment: what its code sees as `process.env`. */
	readonly env: NodeJS.ProcessEnv;
	/** The system prompt the session assembled for this child's tools, as the start request carries it. */
	readonly systemPrompt: string;
	/** The same prompt as the session built it (named sections, full tool definitions): what a model request is made from. */
	readonly systemMessage: SystemMessage | undefined;
	/** The tools the request declares, each run by the host. */
	readonly toolDeclarations: readonly RunToolDeclaration[];
	/** The task and what `before_agent_start` handlers added (memory notes, reminders): the history a run starts from. */
	readonly startMessages: readonly AgentMessage[];
	/** The child's session file (`--session-id` in its session folder). */
	readonly sessionFile: string | undefined;
	readonly handlers: RunHostHandlers;
	/** Runs `fn` as the run's own code: its environment, MCP state and input origin (for a caller that reaches into the session). */
	inRun<T>(fn: () => T): T;
	/** Closes the session and what it started (MCP servers, bash jobs, its handoff files). Safe to call twice. */
	dispose(): Promise<void>;
}

/**
 * A run host for `run`: its tools, prompt, hooks mode, permission mode and grants, skills, memory, MCP servers and
 * session file are the ones a process child gets (`runChild`), because the same handoff files, environment and
 * arguments build it. Its permission dialogs reach `run.host` (the parent's UI) through the same relay.
 */
export async function createRunHost(
	run: ChildRun,
	parent: RunHostParent,
	runId: string = run.identity.runId ?? run.identity.id,
): Promise<RunHost> {
	if (run.signal?.aborted) throw new Error("Subagent cancelled");
	const { profile, identity } = run;
	if (identity.relay === true && !run.host)
		throw new RunHostUnsupported(runHostRefusal(run) ?? `Subagent ${identity.id} relays its dialogs without a parent.`);
	const parentEnv = parent.env ?? outsideRunEnv(() => ({ ...process.env }));
	const cleanup: Array<() => unknown> = [];
	const release = async (): Promise<void> => {
		for (const step of cleanup.splice(0).reverse()) await Promise.resolve(step()).catch(() => undefined);
	};
	try {
		const resources: ChildResourceFiles = await outsideRunEnv(() => prepareChildResourceFilesAsync(identity));
		cleanup.push(() => removeChildResourceFilesAsync(resources));
		const rolePromptFile = profile?.prompt ? writeRolePrompt(profile.prompt, sessionOutputDir("output")) : undefined;
		const nonce = randomBytes(16).toString("hex");
		const nonceFile = writeNonceFile(nonce, identity.id);
		if (nonceFile) cleanup.push(() => fs.promises.rm(nonceFile, { force: true }));
		const vouched = nonceFile ? run.host?.vouch?.(identity.id, nonce) : undefined;
		if (vouched) cleanup.push(vouched);
		if (!nonceFile)
			run.host?.permission.relayNote(
				identity.id,
				"no secret file could be written for this subagent: its audit entries and permission headers are not accepted, and the user's messages to it are not signed",
			);
		const env = {
			...subagentProcessEnv(
				profile,
				parentEnv,
				identity,
				nonceFile,
				rolePromptFile,
				resources.skillSnapshotFile,
				resources.mcpServersFile,
				resources.parentHeapFile,
			),
			...(resources.shellGroupsFile ? { [SHELL_GROUPS_FILE_ENV]: resources.shellGroupsFile } : {}),
		};
		const scope = createRunScope(env);
		const ui = relayUi({ id: identity.id, role: identity.role, goal: identity.goal }, run.host, nonce, parent.headless);
		cleanup.push(() => ui.close());
		const child = await scope.run(async () => {
			assertNoProcessWideSandbox();
			const created = await createChildSession(run.args, run.cwd, parent, ui.ui);
			try {
				return { ...created, started: await created.session.prepareHostRun(run.task) };
			} catch (error) {
				await created.end();
				throw error;
			}
		});
		const { session, started } = child;
		cleanup.push(() => scope.run(() => child.end()));
		cleanup.push(() => scope.run(() => session.endHostRun()));
		const inScope =
			<P extends keyof RunHostHandlers>(handler: HostPortHandler<P>): HostPortHandler<P> =>
			(payload, ctx) =>
				scope.run(() => handler(payload, ctx));
		let disposed: Promise<void> | undefined;
		return {
			runId,
			session,
			env: scope.env,
			systemPrompt: promptOf(started.systemMessage),
			systemMessage: started.systemMessage,
			toolDeclarations: declarationsOf(
				started.systemMessage,
				(name) => session.getToolDefinition(name)?.annotations?.readOnlyHint,
			),
			startMessages: started.messages.filter((message) => message.role !== "system"),
			sessionFile: session.sessionManager.getSessionFile(),
			handlers: {
				"tool.execute": inScope(toolExecute(session)),
				"model.stream": inScope(modelStream(session, { system: started.systemMessage })),
			},
			inRun: (fn) => scope.run(fn),
			dispose: () => (disposed ??= release()),
		};
	} catch (error) {
		await release();
		throw error;
	}
}
