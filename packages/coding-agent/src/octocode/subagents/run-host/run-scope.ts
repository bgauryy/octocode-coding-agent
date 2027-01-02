import { createMcpSessionScope } from "../../../../../mcp/src/api.ts";
import { type ChildRunBinding, withChildRun } from "../../../core/rust-core/child-run.ts";
import { withInputOrigin } from "../../../core/input-origin.ts";
import { withBackgroundSession } from "../../../storage/runtime-paths.ts";
import { createEnvScope, type EnvScope } from "../../shared/scoped-env.ts";

/**
 * Everything process-wide that a child's code would otherwise share with its parent and its siblings, made per run:
 * - the environment (`process.env`, see `scoped-env.ts`);
 * - the MCP session's published state (tool roles, tool states: `mcp/src/session-scope.ts`);
 * - the origin of its input: a process child serves an RPC client, whose input never carries the terminal user's
 *   authority, so the child's model-issued actions confirm in the parent and are not taken as typed by the user.
 * - the foreground session (`setCurrentSession`): the parent's output folder and session id stay the parent's while the
 *   child's session starts and runs.
 * - the child's runs in the runtime: with a `binding`, the agent of a session built inside `run` starts its runs in the
 *   binding's runtime, with the facts the binding gives (`core/rust-core/child-run.ts`).
 * All code of a run (creating its session, each port call) runs inside `run`.
 */
export function createRunScope(env: NodeJS.ProcessEnv, binding?: ChildRunBinding): EnvScope {
	const own = createEnvScope(env);
	const mcp = createMcpSessionScope();
	const bound = <T>(fn: () => T): T => (binding ? withChildRun(binding, fn) : fn());
	return {
		env: own.env,
		run: (fn) => own.run(() => mcp.run(() => withInputOrigin("rpc", () => withBackgroundSession(() => bound(fn))))),
	};
}
