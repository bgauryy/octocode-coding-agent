import { envFlag, SKILL_SNAPSHOT_FILE_ENV, SUBAGENT_ENV } from "@octocodeai/octocode-common/env";
import { parseArgs } from "../../../cli/args.ts";
import { getAgentDir } from "../../../config.ts";
import type { AgentSession } from "../../../core/agent-session.ts";
import { shutdownSession } from "../../../core/agent-session-runtime/shutdown.ts";
import type { Args } from "../../../cli/args.ts";
import type { CreateAgentSessionRuntimeFactory } from "../../../core/agent-session-runtime.ts";
import type { SkillResourceSnapshot } from "../../../core/skill-resource-snapshot.ts";
import type { AgentSessionServices } from "../../../core/agent-session-services.ts";
import type { CommandActions, SessionUI } from "../../../core/features/index.ts";
import type { FolderTrustResolver } from "../../../core/folder-trust.ts";
import type { ModelRuntime } from "../../../core/model-runtime.ts";
import type { DefaultResourceLoaderOptions } from "../../../core/resource-loader.ts";
import type { NativeFeatureSet } from "../../../core/resource-loader/types.ts";
import { SessionManager } from "../../../core/session-manager.ts";
import { readSkillResourceSnapshot, withoutCoordinatorSkills } from "../../../core/skill-resource-snapshot.ts";
import { folderTrustResolver } from "../../trust/port.ts";

/** The answer a parent gives to a child's dialog request: it carries the request's `id`. */
export interface UiResponse {
	readonly type: "extension_ui_response";
	readonly id: string;
	readonly [field: string]: unknown;
}

/** The child's dialogs still waiting for their answer, by request id. */
export type PendingRequests = Map<string, { resolve: (response: UiResponse) => void }>;

/** What a run host tells the runtime factory about the run it hosts. */
export interface RunHostRuntimeOptions {
	parsed: Args;
	cwd: string;
	folderTrust: FolderTrustResolver;
	requireTrust: boolean;
	getAppMode(): "rpc";
	skillResourceSnapshot: SkillResourceSnapshot | undefined;
	nativeFeatures: NativeFeatureSet;
	embedded: {
		modelRuntime?: ModelRuntime;
		resourceLoaderOptions?: Omit<DefaultResourceLoaderOptions, "cwd" | "agentDir" | "settingsManager">;
	};
}

/**
 * The terminal-layer pieces a run host needs. This layer must not import `modes/`, so the process that composes the
 * product hands them over (`main/run-host-ports.ts`).
 */
export interface HeadlessPorts {
	/** Builds the runtime factory a run's session is created from (`main/runtime-factory.ts`). */
	createRuntime(options: RunHostRuntimeOptions): CreateAgentSessionRuntimeFactory;
	/** The child's request UI: each dialog is sent as a request through `output`, then waits in `pending` for its answer. */
	createUi(output: (request: object) => void, pending: PendingRequests): SessionUI;
	/** The command actions print and RPC modes share, acting on the session `getSession` returns. */
	commandActions(getSession: () => AgentSession): Pick<CommandActions, "waitForIdle" | "navigateTree" | "reload">;
}

/** What a run host takes from its host process; the rest of a child's configuration is the run itself. */
export interface RunHostParent {
	/** The terminal-layer pieces (`main/run-host-ports.ts`). */
	headless: HeadlessPorts;
	/** The parent's environment, which a child inherits as a process child does. Default: `process.env`. */
	env?: NodeJS.ProcessEnv;
	/** The native feature set every session of this process registers (`main/native-features.ts`). */
	nativeFeatures: NativeFeatureSet;
	/** The stored folder-trust decision; a child never asks. Default: the trust store. */
	folderTrust?: FolderTrustResolver;
	/** A model runtime the child shares (credentials and catalog of the host) instead of building its own. */
	modelRuntime?: ModelRuntime;
	/** More resource loader options (a test adds its provider feature here). */
	resourceLoaderOptions?: Omit<DefaultResourceLoaderOptions, "cwd" | "agentDir" | "settingsManager">;
}

export interface ChildSessionHandle {
	session: AgentSession;
	services: AgentSessionServices;
	/** Ends the session as the product ends one: aborts its run, emits `session_shutdown`, releases its resources. */
	end(): Promise<void>;
}

/**
 * Builds the session a process child builds in its own process (`main/run-session.ts`, `main/runtime-factory.ts`): the
 * run's command-line arguments choose its tools, model, skills and session file, and the environment that
 * `subagentProcessEnv` composed is the `process.env` of the calling scope (`scoped-env.ts`). Call it inside that scope.
 * The session's own manager writes its conversation, as a process child's does, and its agent runs the child's task.
 */
export async function createChildSession(
	args: readonly string[],
	cwd: string,
	parent: RunHostParent,
	ui: SessionUI,
	/** What the child is for: it names a new child's conversation. */
	goal?: string,
): Promise<ChildSessionHandle> {
	const parsed = parseArgs([...args]);
	const failed = parsed.diagnostics.find((diagnostic) => diagnostic.type === "error");
	if (failed) throw new Error(`The child's arguments are invalid: ${failed.message}`);
	const env = process.env;
	const snapshotFile = env[SKILL_SNAPSHOT_FILE_ENV];
	const skillResourceSnapshot =
		envFlag(env, SUBAGENT_ENV) && snapshotFile
			? withoutCoordinatorSkills(readSkillResourceSnapshot(snapshotFile))
			: undefined;
	const sessionDir = parsed.sessionDir;
	const sessionManager = await openSessionManager(cwd, sessionDir, parsed.sessionId, goal);
	const createRuntime = parent.headless.createRuntime({
		parsed,
		cwd,
		folderTrust: parent.folderTrust ?? folderTrustResolver(),
		requireTrust: true,
		getAppMode: () => "rpc",
		skillResourceSnapshot,
		nativeFeatures: parent.nativeFeatures,
		embedded: { modelRuntime: parent.modelRuntime, resourceLoaderOptions: parent.resourceLoaderOptions },
	});
	const { session, services } = await createRuntime({ cwd, agentDir: getAgentDir(), sessionManager });
	const end = () => shutdownSession(session, { type: "session_shutdown", reason: "quit" }, undefined, services);
	try {
		await session.bindFeatures({
			uiContext: ui,
			mode: "rpc",
			commandContextActions: { ...parent.headless.commandActions(() => session), ...noSessionSwitches },
			shutdownHandler: () => undefined,
		});
	} catch (error) {
		try {
			await end();
		} catch (endError) {
			throw new AggregateError([error, endError], "The child session failed to start and to shut down", {
				cause: endError,
			});
		}
		throw error;
	}
	return { session, services, end };
}

const noSwitch = async (): Promise<never> => {
	throw new Error("A subagent's session cannot be replaced.");
};
/** The session controls a process child's RPC mode gives its runtime; this child has no runtime to switch. */
const noSessionSwitches = { newSession: noSwitch, fork: noSwitch, switchSession: noSwitch };

/**
 * `--session-id` of a child that runs its own loop, as a process child opens it: a saved conversation of that id is
 * opened and continued, a new id starts a conversation under the session folder. The child's session manager is the one
 * writer of the file. A new conversation is named after the child's goal.
 */
async function openSessionManager(
	cwd: string,
	sessionDir: string | undefined,
	sessionId: string | undefined,
	goal: string | undefined,
): Promise<SessionManager> {
	const existing = sessionId ? SessionManager.findById(cwd, sessionId, sessionDir) : undefined;
	if (existing) return SessionManager.openAsync(existing, sessionDir);
	const sessionManager = SessionManager.create(cwd, sessionDir, { id: sessionId });
	const name = goal?.replace(/[\r\n]+/g, " ").trim();
	if (name) sessionManager.appendSessionInfo(name, "goal");
	return sessionManager;
}
