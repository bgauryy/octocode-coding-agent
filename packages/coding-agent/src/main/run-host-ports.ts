import type { HeadlessPorts } from "../octocode/subagents/run-host/session.ts";
import { createCliRuntimeFactory } from "./runtime-factory.ts";
import { headlessCommandActions } from "../modes/headless-actions.ts";
import { createSessionUI } from "../modes/rpc/rpc-mode/ui-context.ts";

/** The terminal-layer pieces a run host needs: RPC mode's request UI and the command actions print and RPC modes share. */
export const HEADLESS_PORTS: HeadlessPorts = {
	createUi: (output, pending) => createSessionUI(output, pending, { ask: true }),
	commandActions: headlessCommandActions,
	createRuntime: createCliRuntimeFactory,
};
