import type { TerminalCommandRequest, TerminalCommandResult } from "@octocodeai/octocode-contracts/protocol";
import type { ApplicationSession } from "./session-port.ts";

type Handler = (request: TerminalCommandRequest) => TerminalCommandResult;
const handlers = new WeakMap<ApplicationSession, Handler>();

export function terminalCommandsFor(session: ApplicationSession): Handler | undefined {
	return handlers.get(session);
}
