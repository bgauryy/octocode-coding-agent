import { createMcpSessionScope } from "../../../../../mcp/src/api.ts";
import { withInputOrigin } from "../../../core/input-origin.ts";
import { withBackgroundSession } from "../../../storage/runtime-paths.ts";
import { createOptInSandboxScope } from "../../permission/sandbox/opt-in.ts";
import { createEnvScope, type EnvScope } from "./scoped-env.ts";

/**
 * Everything process-wide that a child's code would otherwise share with its parent and its siblings, made per run:
 * - the environment (`process.env`, see `scoped-env.ts`);
 * - the MCP session's published state (tool roles, tool states: `mcp/src/session-scope.ts`);
 * - the origin of its input: a process child serves an RPC client, whose input never carries the terminal user's
 *   authority, so the child's model-issued actions confirm in the parent and are not taken as typed by the user.
 * - the opt-in sandbox (hooks and MCP servers with `sandbox: true`): its policy source and prompts are the child's,
 *   and the process's stay the parent's;
 * - the foreground session (`setCurrentSession`): the parent's output folder and session id stay the parent's while the
 *   child's session starts and runs.
 * All code of a run (creating its session, each port call) runs inside `run`.
 */
export function createRunScope(env: NodeJS.ProcessEnv): EnvScope {
	const own = createEnvScope(env);
	const mcp = createMcpSessionScope();
	const optIn = createOptInSandboxScope();
	return {
		env: own.env,
		run: (fn) => own.run(() => mcp.run(() => optIn.run(() => withInputOrigin("rpc", () => withBackgroundSession(fn))))),
	};
}
