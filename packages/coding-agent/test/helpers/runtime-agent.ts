import { type AgentOptions } from "@octocodeai/octocode-agent-core";
import { createRustRuntime, RuntimeAgent } from "../../src/core/runtime-agent/index.ts";

/** One runtime for the agents a test file makes: its runs share the process's pool. */
const runtime = createRustRuntime();

/** The agent a session test builds: a `RuntimeAgent` on the Rust runtime, constructed like the application's. */
export class Agent extends RuntimeAgent {
	constructor(options: AgentOptions) {
		super({ ...options, runtime });
	}
}
