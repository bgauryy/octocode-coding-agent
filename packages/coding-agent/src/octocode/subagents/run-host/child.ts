import type { AgentSession } from "../../../core/agent-session.ts";
import type { ChildRunBinding } from "../../../core/rust-core/child-run.ts";
import { reportDir } from "../process/session.ts";
import type { SubagentOutcome } from "../process/outcome.ts";
import type { ChildRun } from "../process/run-phase.ts";
import { sessionTransport, type SessionTransport } from "../supervisor/in-process.ts";
import { prepareRunEnvironment } from "./environment.ts";
import { createChildSession, type RunHostParent } from "./session.ts";
import { runHostRefusal } from "./support.ts";
import { RunHostUnsupported } from "./unsupported.ts";

type Supervised = Parameters<SessionTransport["supervise"]>[0];

/**
 * A child that runs as a real session in this process: the session a process child builds in its own process, run by its
 * own agent on the shared runtime, supervised by the same code that supervises a process child (`ChildSupervisor`).
 */
export interface ChildHost {
	/** The child's session, for the caller's inspection. */
	readonly session: AgentSession;
	/** The child's environment: what its code sees as `process.env`. */
	readonly env: NodeJS.ProcessEnv;
	/** Runs `fn` as the child's own code: its environment, MCP state and input origin (for a caller that reaches into the session). */
	inRun<T>(fn: () => T): T;
	/** Runs the child's task to its report and returns the outcome; the soft request limit and the requests already made come from `history`. `as`: the run as the supervisor reads it, when it differs from the one the child was built for. */
	supervise(history: { limit: number; requests: number }, as?: ChildRun): Promise<SubagentOutcome>;
	/** Delivers `content` to the run in progress; `toolChoice: "none"` makes the next request without tools. */
	steer(content: string, options?: { readonly toolChoice?: "none" }): Promise<void>;
	/** Queues `content` as another turn once the run would otherwise settle. */
	followUp(content: string): Promise<void>;
	/** Closes the session and what it started (MCP servers, bash jobs, handoff files). Safe to call twice. */
	dispose(): Promise<void>;
}

/**
 * Builds the child session of `run`: its tools, prompt, hooks mode, permission mode and grants, skills, memory, MCP
 * servers and session file are the ones a process child gets, because the same handoff files, environment and
 * arguments build it, inside the run's own scope (`createRunScope`). Its dialogs reach `run.host` through the
 * supervisor's relay, as a process child's do. The session's own manager writes its conversation. Its runs start in the
 * runtime `binding` names.
 */
export async function createChildHost(
	run: ChildRun,
	parent: RunHostParent,
	binding: ChildRunBinding,
): Promise<ChildHost> {
	if (run.signal?.aborted) throw new Error("Subagent cancelled");
	const { identity } = run;
	if (identity.relay === true && !run.host)
		throw new RunHostUnsupported(runHostRefusal(run) ?? `Subagent ${identity.id} relays its dialogs without a parent.`);
	const environment = await prepareRunEnvironment(run, parent, binding);
	const { scope } = environment;
	try {
		const transport = sessionTransport(parent.headless);
		const child = await scope.run(() => createChildSession(run.args, run.cwd, parent, transport.ui, identity.goal));
		// The session ends once, whoever asks first: the supervised run (so the relay hears its last word) or the release.
		let ending: Promise<void> | undefined;
		const end = () => (ending ??= scope.run(() => child.end()));
		environment.onRelease(end);
		const closed = () => new Error(`Subagent ${identity.id} is shutting down.`);
		const { session } = child;
		// Everything the supervisor asks of the session runs as the child's own code: its environment, MCP state and runtime.
		const inScope: Supervised = {
			subscribe: (listener) => session.subscribe(listener),
			prompt: (text, options) => scope.run(() => session.prompt(text, options)),
			steer: (text, images, options) => scope.run(() => session.steer(text, images, options)),
			followUp: (text, images, options) => scope.run(() => session.followUp(text, images, options)),
			abort: (reason) => scope.run(() => session.abort(reason)),
			settled: () => scope.run(() => session.settled()),
			agent: session.agent,
		};
		return {
			session,
			env: scope.env,
			inRun: (fn) => scope.run(fn),
			supervise: (history, as = run) =>
				transport.supervise(inScope, {
					run: as,
					history,
					outputDir: identity.scratch ?? reportDir(identity.id),
					// Without a file the child holds no secret: nothing it sends can carry one.
					nonce: environment.signed ? environment.nonce : "",
					finish: end,
				}),
			steer: (content, options) => {
				if (ending) return Promise.reject(closed());
				if (options?.toolChoice) session.agent.nextToolChoice = options.toolChoice;
				return inScope.steer(content, undefined, { source: "rpc" }).then(() => undefined);
			},
			followUp: (content) =>
				ending
					? Promise.reject(closed())
					: inScope.followUp(content, undefined, { source: "rpc" }).then(() => undefined),
			dispose: environment.release,
		};
	} catch (error) {
		await environment.release();
		throw error;
	}
}
