import type { Agent, AgentOptions } from "@octocodeai/octocode-agent-core";
import { envFlag, SUBAGENT_ENV } from "@octocodeai/octocode-common/env";
import { createRustRuntime, RuntimeAgent } from "../runtime-agent/index.ts";

type SessionLane = "main" | "subagent";

const runtimes = new Map<SessionLane, ReturnType<typeof createRustRuntime>>();

/**
 * The lane of the runs of a session built under `env`: a subagent's session (the environment a subagent run composes
 * carries the subagent flag, in a child process and in a pooled run's scope alike) counts against the runtime's limit
 * (`subagents.maxPool`); every other session's runs are outside it.
 */
export function sessionLane(env: NodeJS.ProcessEnv = process.env): SessionLane {
	return envFlag(env, SUBAGENT_ENV) ? "subagent" : "main";
}

/**
 * Constructs the session's agent: a `RuntimeAgent`, whose runs the Rust runtime sequences. The sessions of a process
 * share one runtime per lane; it throws `RustRuntimeMissingError` (naming `yarn build:rust`) on the first run when the
 * addon is not built.
 */
export function createSessionAgent(options: AgentOptions, lane: SessionLane = sessionLane()): Agent {
	let runtime = runtimes.get(lane);
	if (!runtime) {
		runtime = createRustRuntime({ lane });
		runtimes.set(lane, runtime);
	}
	return new RuntimeAgent({ ...options, runtime });
}
