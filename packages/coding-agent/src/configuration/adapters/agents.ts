import { resolveAgents } from "../../octocode/harness-config/resolve.ts";
import { closestIds, nameOf, refused } from "../result.ts";
import fs from "node:fs";
import { isUnderPath } from "@octocodeai/octocode-common/paths";
import type { ConfigAdapter, ConfigEntry, ConfigScope } from "../types.ts";

/** Where an agent's definition comes from: shipped (`default`), the workspace's folders, or the user's. */
function setByOf(source: string, cwd: string): ConfigScope | "default" {
	if (source === "built-in") return "default";
	// Profile paths may be canonical while `cwd` is a symlinked spelling (macOS /var -> /private/var).
	let real = cwd;
	try {
		real = fs.realpathSync(cwd);
	} catch {
		/* a missing cwd keeps its spelling */
	}
	return isUnderPath(source, cwd) || isUnderPath(source, real) ? "project" : "global";
}

const READ_ONLY =
	"Agents are defined by their profile files and built-in defaults; configuration does not write them yet.";

/** `agent:<id>`: every agent's effective definition (`main`, `general`, each profile), read only. */
export const agentsAdapter: ConfigAdapter = {
	kinds: ["agent"],
	async list(ctx) {
		return resolveAgents(ctx).map((agent): ConfigEntry => ({
			id: `agent:${agent.id}`,
			kind: "agent",
			label: agent.id,
			description: agent.description,
			valueType: { type: "json" },
			value: agent,
			scopes: setByOf(agent.source, ctx.cwd) === "default" ? {} : { [setByOf(agent.source, ctx.cwd)]: agent.source },
			setBy: setByOf(agent.source, ctx.cwd),
			appliesWhen: "next-session",
			locked: READ_ONLY,
			detail: `${agent.execution} · ${agent.source}`,
		}));
	},
	async apply(op, ctx) {
		const known = resolveAgents(ctx).map((agent) => `agent:${agent.id}`);
		if (!known.includes(op.id)) return refused(op, `Unknown agent "${nameOf(op.id)}".`, closestIds(op.id, known));
		return refused(op, `${READ_ONLY} "${op.verb}" is refused for ${op.id}.`);
	},
};
