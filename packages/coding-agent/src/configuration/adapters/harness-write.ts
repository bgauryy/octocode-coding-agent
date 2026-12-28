import { resolveAgents } from "../../octocode/harness-agents/resolve.ts";
import { type Mutation, plan, write, harnessPath } from "../../octocode/harness-config/store.ts";
import type { HarnessScopeDocument } from "../../octocode/shared/harness-document.ts";
import { announceConfigChange } from "../../octocode/events/config-change.ts";
import { applied, refused } from "../result.ts";
import type { ConfigChange, ConfigContext, ConfigOp, ConfigPreview, ConfigRefused, ConfigResult } from "../types.ts";
import { isRecord } from "@octocodeai/octocode-contracts/guards";

/** Where in the document an id points: `agent:<id>` is `agents.<id>`, `harness-config:<section>.<key>` a tool set or default. */
export type DocumentTarget = { kind: "agent"; id: string } | { kind: "field"; section: string; key: string };

function leaves(value: unknown, prefix: string, out: Map<string, unknown>): void {
	if (isRecord(value))
		for (const [key, inner] of Object.entries(value)) leaves(inner, prefix ? `${prefix}.${key}` : key, out);
	else out.set(prefix, value);
}

/** The semantic difference of two documents: each leaf path whose value differs (arrays are leaves). */
function diffDocuments(before: HarnessScopeDocument, after: HarnessScopeDocument): ConfigChange[] {
	const a = new Map<string, unknown>();
	const b = new Map<string, unknown>();
	leaves(before, "", a);
	leaves(after, "", b);
	return [...new Set([...a.keys(), ...b.keys()])]
		.filter((path) => JSON.stringify(a.get(path)) !== JSON.stringify(b.get(path)))
		.sort()
		.map((path) => ({ path, before: a.get(path), after: b.get(path) }));
}

const pathOf = (target: DocumentTarget): string[] =>
	target.kind === "agent" ? ["agents", target.id] : [target.section, target.key];

function assign(root: Record<string, unknown>, path: readonly string[], value: unknown): void {
	let node = root;
	for (const part of path.slice(0, -1)) {
		if (!isRecord(node[part])) node[part] = {};
		node = node[part] as Record<string, unknown>;
	}
	node[path[path.length - 1]] = value;
}

function remove(root: Record<string, unknown>, path: readonly string[]): void {
	const chain: Record<string, unknown>[] = [root];
	for (const part of path.slice(0, -1)) {
		const next = chain[chain.length - 1][part];
		if (!isRecord(next)) return;
		chain.push(next);
	}
	delete chain[chain.length - 1][path[path.length - 1]];
	for (let depth = chain.length - 1; depth > 0 && Object.keys(chain[depth]).length === 0; depth--)
		delete chain[depth - 1][path[depth - 1]];
}

function coerce(value: unknown): unknown {
	if (typeof value !== "string") return value;
	try {
		return JSON.parse(value);
	} catch {
		return value;
	}
}

/** The edit a verb makes to the document, or why it cannot. The whole candidate is validated after it. */
function mutationFor(op: ConfigOp, target: DocumentTarget): Mutation | string {
	const path = pathOf(target);
	const agent = target.kind === "agent";
	switch (op.verb) {
		case "enable":
		case "disable":
			if (!agent) return `${op.id} is a value: use "set" or "unset".`;
			return (draft) => assign(draft, [...path, "enabled"], op.verb === "enable");
		case "unset":
			return (draft) => remove(draft, agent ? [...path, "enabled"] : path);
		case "set":
			return (draft) => assign(draft, path, coerce(op.value));
		default:
			return `"${op.verb}" is not available for ${op.id}; use enable, disable, set or unset.`;
	}
}

function affected(target: DocumentTarget, ctx: ConfigContext): string[] {
	if (target.kind === "agent") return [target.id];
	return resolveAgents(ctx)
		.filter((agent) => agent.execution !== "coordinator")
		.map((agent) => agent.id);
}

type Prepared = { op: ConfigOp; file: string; mutate: Mutation; scope: "global" | "project" };

function prepare(op: ConfigOp, ctx: ConfigContext, target: DocumentTarget): Prepared | ConfigRefused {
	const scope = op.scope ?? "global";
	if (scope === "run")
		return refused(op, "A harness document is a file: use global or project scope (a run-only override is not saved).");
	const mutate = mutationFor(op, target);
	if (typeof mutate === "string") return refused(op, mutate);
	return { op, file: harnessPath(ctx, scope), mutate, scope };
}

export async function previewDocument(
	op: ConfigOp,
	ctx: ConfigContext,
	target: DocumentTarget,
): Promise<ConfigPreview | ConfigRefused> {
	const prepared = prepare(op, ctx, target);
	if ("status" in prepared) return prepared;
	const planned = plan(prepared.file, prepared.mutate);
	if (!planned.ok) return refused(op, planned.reason);
	const { read, after, hash } = planned.candidate;
	return {
		status: "preview",
		id: op.id,
		verb: op.verb,
		scope: prepared.scope,
		file: prepared.file,
		baseRevision: read.revision,
		changes: diffDocuments(read.document, after),
		affectedAgents: affected(target, ctx),
		hashes: { before: read.revision, after: hash },
		appliesWhen: "next-session",
	};
}

export async function applyDocument(op: ConfigOp, ctx: ConfigContext, target: DocumentTarget): Promise<ConfigResult> {
	const prepared = prepare(op, ctx, target);
	if ("status" in prepared) return prepared;
	const baseRevision = "baseRevision" in op ? op.baseRevision : undefined;
	const written = write(prepared.file, prepared.mutate, baseRevision);
	if (!written.ok) return refused(op, written.reason);
	announceConfigChange({
		source: prepared.scope === "project" ? "project_settings" : "user_settings",
		file: prepared.file,
	});
	return applied(
		op,
		"next-session",
		`Saved ${prepared.file} (revision ${written.revision.slice(0, 12)}). Sessions started later read it; a running session keeps what it loaded.`,
	);
}
