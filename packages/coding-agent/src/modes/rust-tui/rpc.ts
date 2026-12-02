/**
 * `rpc` (`crates/octocode-tui/WIRE.md` §5.2): the allowlisted RPC commands (queue editing, tree, fork, model and
 * thinking lists, retry and bash aborts, stats) run through the RPC mode's own handler under the terminal's origin. The
 * contract refuses every other command type before it reaches here; the allowlist is checked again so a schema change
 * cannot widen it.
 */

import { redactData } from "@octocodeai/octocode-common/sanitize";
import { TERMINAL_RPC_COMMANDS, type TerminalRpcCommand } from "@octocodeai/octocode-contracts";
import { isRecord } from "@octocodeai/octocode-contracts/guards";
import type { AgentSession } from "../../core/agent-session.ts";
import type { AgentSessionRuntime } from "../../core/agent-session-runtime.ts";
import { withInputOrigin } from "../../core/input-origin.ts";
import { validateRpcCommand } from "../rpc/rpc-command-schema.ts";
import { handleCommand } from "../rpc/rpc-mode/commands.ts";
import type { RpcCommand } from "../rpc/rpc-types.ts";

const ALLOWED: ReadonlySet<string> = new Set(TERMINAL_RPC_COMMANDS);
/**
 * Replies that carry session content (every entry's messages and tool output, the user messages to fork from): their
 * text is redacted as the application stream redacts it, so no reply shows a credential the transcript would not.
 */
const SESSION_CONTENT: ReadonlySet<string> = new Set(["get_tree", "get_fork_messages"]);

/** Runs `command` as RPC request `id` and resolves with its `data` (`null` when it has none). */
export async function runRpc(
	runtimeHost: AgentSessionRuntime,
	session: () => AgentSession,
	id: string,
	command: TerminalRpcCommand,
): Promise<unknown> {
	if (!ALLOWED.has(command.type)) throw new Error(`${command.type} is not available to the terminal client.`);
	const full = { ...command, id };
	const validation = validateRpcCommand(full);
	if (!validation.ok) throw new Error(validation.message);
	const response = await withInputOrigin("terminal", () =>
		handleCommand(
			{
				get session() {
					return session();
				},
				runtimeHost,
				// Only RPC `prompt` writes through `output`, and it is not allowlisted.
				output: () => {
					throw new Error("The terminal client's RPC commands write no output.");
				},
			},
			full as RpcCommand,
		),
	);
	if (!response) throw new Error(`${command.type} returned nothing.`);
	if (!response.success) throw new Error(response.error);
	const data = "data" in response ? (response.data ?? null) : null;
	const shaped = command.type === "get_tree" ? flatTree(data) : data;
	return SESSION_CONTENT.has(command.type) ? redactData(shaped) : shaped;
}

/**
 * `get_tree` as the client takes it (`TerminalTreeDataSchema`): `{nodes, leafId}`, every node without its `children` and with the index of its
 * `parent` in `nodes` (`null` for a root), in preorder. RPC nests each entry inside its parent, so a long session is a
 * chain as deep as it has entries: deeper than a JSON reader (the client's stops at 128 levels) or `redactData` goes.
 */
function flatTree(data: unknown): unknown {
	if (!isRecord(data) || !Array.isArray(data.tree)) return data;
	const { tree, ...rest } = data;
	const nodes: Array<Record<string, unknown>> = [];
	const stack: Array<{ node: unknown; parent: number | null }> = tree.map((node) => ({ node, parent: null })).reverse();
	for (let next = stack.pop(); next; next = stack.pop()) {
		if (!isRecord(next.node)) continue;
		const { children, ...node } = next.node;
		const index = nodes.push({ ...node, parent: next.parent }) - 1;
		if (Array.isArray(children))
			for (let child = children.length - 1; child >= 0; child--) stack.push({ node: children[child], parent: index });
	}
	return { ...rest, nodes };
}
