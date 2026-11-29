import { resolveAgents } from "../../octocode/harness-agents/resolve.ts";
import { closestIds, nameOf, refused } from "../result.ts";
import fs from "node:fs";
import { isUnderPath } from "@octocodeai/octocode-common/paths";
import type { ConfigAdapter, ConfigContext, ConfigEntry, ConfigOp, ConfigScope } from "../types.ts";
import { applyDocument, previewDocument } from "./harness-write.ts";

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

function checked(op: ConfigOp, ctx: ConfigContext) {
	const known = resolveAgents(ctx).map((agent) => `agent:${agent.id}`);
	if (!known.includes(op.id)) return refused(op, `Unknown agent "${nameOf(op.id)}".`, closestIds(op.id, known));
	if (op.id === "agent:main") return refused(op, "The main session cannot be switched off by a harness document.");
	return undefined;
}

/** `agent:<id>`: every agent's effective definition (`main`, `general`, each profile); its `enabled` switch is written to `harness.json`. */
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
			...(agent.id === "main" ? { locked: "The main session is not started by a coordinator." } : {}),
			detail: `${agent.execution} · ${agent.source}`,
		}));
	},
	async preview(op, ctx) {
		return checked(op, ctx) ?? previewDocument(op, ctx, { kind: "agent", id: nameOf(op.id) });
	},
	async apply(op, ctx) {
		return checked(op, ctx) ?? applyDocument(op, ctx, { kind: "agent", id: nameOf(op.id) });
	},
};
