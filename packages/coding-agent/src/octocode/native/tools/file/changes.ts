import type { TSchema } from "typebox";
import { type JsonObject, validateToolArguments } from "@octocodeai/octocode-ai";
import { captureToolInvocation } from "../../../../core/tools/tool-invocation.ts";
import { rewriteFileQuery, type FileInputReplacement } from "../../../tool-input/claude-file.ts";
import type { ToolContext } from "../../../../core/features/index.ts";
import type { Permission } from "../../../permission/ask.ts";
import { systemLines } from "../../../permission/effect.ts";
import { changesOnlyWorkspace, runsLater } from "../../../permission/file-access.ts";
import { workspaceRoot } from "../../../../utils/git-repository.ts";
import { changedOnDisk } from "@octocodeai/octocode-common/atomic-file";
import { canonicalPath } from "@octocodeai/octocode-common/canonical-path";
import { isRecord } from "@octocodeai/octocode-contracts/guards";
import { resolveToolPath } from "../../../shared/home.ts";
import type { Checkpoints } from "../../../files/checkpoint.ts";
import type { QueryOutcome } from "../../../files/outcome.ts";
import { parsePatch } from "../../../tool-input/codex-patch/patch.ts";
import { patchChanges } from "../../../tool-input/file-input.ts";
import { askReview } from "../../../files/review.ts";
import type { FileGuard } from "../../../files/tool/guard.ts";
import { protectedFileRefusal } from "../../../files/tool/protected-files.ts";
import { inspectQueryBatch, preparePatch } from "../../../files/tool/prepare.ts";
import { type AttachmentContent, withAttachments } from "../../../files/tool/attachment-source.ts";
import {
	changePurpose,
	type FileQuery,
	type FileReplacementOwner,
	batchText,
	type PreparedChange,
} from "../../../files/tool/queries.ts";
import { runQuery } from "../../../files/tool/run.ts";
import { KILL_GRACE_MS } from "../../../shared/process.ts";
import { PS_TIMEOUT_MS } from "../../../shared/process-table.ts";

/**
 * Batch review may cancel a command hook: allow its two bounded POSIX snapshots and TERM/KILL settle phases,
 * plus result delivery. Current Windows command hooks use taskkill without a job-helper RPC wait.
 */
export const FILE_ABORT_GRACE_MS = 2 * PS_TIMEOUT_MS + 2 * KILL_GRACE_MS + 500;

/** What the `file` and `edit` tools share: the guard, permission, checkpoints and hook replacement they run through. */
export interface ChangeDeps {
	guard: FileGuard;
	permission: Permission;
	checkpoints?: Checkpoints;
	replacementOwner?: FileReplacementOwner;
	/** Reads a `fromAttachment` reference: the team layer's (`team/attachment-source.ts`), wired by the composition root. */
	attachmentContent?: AttachmentContent;
}

/** How one change tool reads its call: its name and schema, its shape check, and the engine queries it stands for. */
export interface ChangeTool {
	name: string;
	parameters: TSchema;
	validate(input: Record<string, unknown>): void;
	/** The call's queries; each already has a reason (`prepareArguments` gave it the call's when it had none). */
	queries(params: Record<string, unknown>): FileQuery[];
	/** The refusal for a call with no queries. */
	empty: string;
}

type Params = Record<string, unknown> & { patch?: string; reason?: string };

/**
 * The `execute` of a change tool: one engine for `file` and `edit`. Every query is checked against protected files,
 * reviewed as one batch (the review is the `file.workspace` ask in manual mode), applied through `runQuery` (guard,
 * per-file mutation queue, checkpoints for /rewind) and reported as one outcome per query. A hook's replacement of the
 * call (`replacementOwner`) is validated against the tool's own schema and shape before it is reviewed.
 */
export function changeExecutor(tool: ChangeTool, deps: ChangeDeps) {
	const { guard, permission, checkpoints, replacementOwner, attachmentContent } = deps;
	return async (id: string, params: Params, signal: AbortSignal | undefined, _onUpdate: unknown, ctx: ToolContext) => {
		tool.validate(params);
		const canonical = params.patch !== undefined ? parsePatch(params.patch) : undefined;
		if (canonical?.environment_id)
			throw new Error("Remote patch environment routing is not available in this local file tool");
		let queries: FileQuery[] = canonical
			? patchChanges(params.patch!, params.reason ?? "Apply patch")
			: tool.queries(params);
		if (!queries.length)
			throw new Error(
				canonical
					? "Empty patch: it changes no file. Put at least one `*** Add File:`, `*** Update File:` or `*** Delete File:` section between `*** Begin Patch` and `*** End Patch`."
					: tool.empty,
			);
		// An attachment's text joins its write here, so every check below sees the bytes that will be written.
		if (!canonical) queries = withAttachments(queries, ctx, attachmentContent);
		const queryLabel = (query: FileQuery) =>
			query.movePath ? `${query.type} ${query.path} -> ${query.movePath}` : `${query.type} ${query.path}`;
		// A curated memory file and Octocode's own state folder are never changed: refused in every mode before any dialog asks.
		const patchTargets = canonical ? new Map<string, string>() : undefined;
		let patchOutside = false;
		const root = canonical ? workspaceRoot(ctx.cwd) : undefined;
		for (const query of queries) {
			for (const target of [query.path, ...(query.movePath ? [query.movePath] : [])]) {
				const real = canonicalPath(resolveToolPath(ctx.cwd, target));
				const refusal = protectedFileRefusal(real, target, ctx.cwd);
				if (refusal) {
					permission.refused([queryLabel(query)], refusal, tool.name);
					throw new Error(refusal);
				}
				if (patchTargets) {
					patchTargets.set(target, real);
					patchOutside ||= !root || !changesOnlyWorkspace(real, root) || runsLater(real, root);
				}
			}
		}
		const sourceBatch = !canonical && replacementOwner?.enabled(params, ctx.cwd, tool.name) === true;
		const originalInspection = sourceBatch ? await inspectQueryBatch(queries, guard, ctx, signal) : undefined;
		let effectivePrepared: PreparedChange[] | undefined;
		let replacementCommitted = false;
		let reviewQueries = queries;
		const originalInvocation = ctx.invocation ?? captureToolInvocation(id, tool.name, params, () => !signal?.aborted);
		const invocationActive = () => originalInvocation?.active !== false;
		const prepareReplacement = async (proposals: FileInputReplacement[]) => {
			if (!sourceBatch || !replacementOwner) throw new Error("File replacement is unavailable for this call");
			let candidate: Record<string, unknown> = structuredClone(params);
			const indices = new Set<number>();
			for (const proposal of proposals) {
				if (
					!Number.isInteger(proposal.index) ||
					proposal.index < 0 ||
					proposal.index >= queries.length ||
					indices.has(proposal.index)
				)
					throw new Error("Invalid or duplicate file replacement index");
				indices.add(proposal.index);
				if (!isRecord(proposal.input)) throw new Error("File replacement must be an object");
				if (Object.keys(proposal.input).length) candidate = rewriteFileQuery(candidate, proposal.index, proposal.input);
			}
			candidate = validateToolArguments(
				{ name: tool.name, description: "File changes", parameters: tool.parameters },
				{
					type: "toolCall",
					id,
					name: tool.name,
					arguments: candidate as JsonObject,
				},
			);
			tool.validate(candidate);
			const nextQueries = withAttachments(tool.queries(candidate), ctx, attachmentContent);
			await replacementOwner.refresh(ctx);
			signal?.throwIfAborted();
			const inspected = await inspectQueryBatch(nextQueries, guard, ctx, signal, true);
			reviewQueries = nextQueries;
			const invocation = captureToolInvocation(
				id,
				tool.name,
				candidate,
				() => originalInvocation?.active !== false && !signal?.aborted,
			);
			return {
				fileIndices: [...indices],
				request: {
					action: "file.workspace" as const,
					...(inspected.outside ? { also: ["file.outside" as const] } : {}),
					title: "Apply replacement file changes?",
					what: nextQueries.map(queryLabel),
					...changePurpose(nextQueries),
					toolCallId: id,
					cwd: ctx.cwd,
					signal,
					invocation,
				},
				commit: async (approvalSignal: AbortSignal, approvedSource: ReturnType<Permission["sourceDecision"]>) => {
					if (replacementCommitted || approvalSignal.aborted || signal?.aborted || !invocationActive())
						throw new Error("File replacement expired before commit");
					await replacementOwner.refresh(ctx);
					const final = await inspectQueryBatch(nextQueries, guard, ctx, approvalSignal, true);
					for (const [index, item] of final.prepared.entries())
						if (
							item.digest !== inspected.prepared[index].digest ||
							item.canonicalPath !== inspected.prepared[index].canonicalPath ||
							final.outside !== inspected.outside
						)
							throw changedOnDisk(item.query.path);
					const source = invocation && permission.replacementSourceDecision(invocation, ctx.cwd, [...indices]);
					if (
						source?.decision === "deny" ||
						source?.decision === "unsupported" ||
						(source?.decision === "ask" && approvedSource?.decision !== "ask")
					)
						throw new Error(source.message ?? "Source policy changed before file replacement commit");
					if (approvalSignal.aborted || signal?.aborted || !invocationActive())
						throw new Error("File replacement expired before commit");
					for (const key of Object.keys(params)) delete params[key];
					replacementOwner.committed?.(id, candidate, ctx.cwd);
					Object.assign(params, candidate);
					queries = nextQueries;
					effectivePrepared = final.prepared;
					replacementCommitted = true;
				},
			};
		};
		const approve: Permission["check"] = sourceBatch
			? (context, request, dialog) => permission.checkWithFileReplacement(context, request, prepareReplacement, dialog)
			: permission.check.bind(permission);
		const outcomes: QueryOutcome[] = [];
		// When the mode asks (manual), the review is the ask: nothing is applied until the user has said yes to each
		// change (or to all of them). Without a UI to ask in, the batch is refused.
		let rejected = new Map<number, string | undefined>();
		const verdict = await approve(
			ctx,
			{
				action: "file.workspace",
				...(originalInspection?.outside || patchOutside ? { also: ["file.outside" as const] } : {}),
				...(sourceBatch ? { invocation: originalInvocation } : {}),
				title: "Apply these file changes?",
				what: queries.map(queryLabel),
				...changePurpose(queries),
				toolCallId: id,
				cwd: ctx.cwd,
				...(signal ? { signal } : {}),
			},
			async (dialogCtx, request) => {
				const answer = await askReview(
					dialogCtx,
					reviewQueries,
					request.signal,
					systemLines(request, permission.mode),
					{ toolCallId: request.toolCallId ?? id, toolName: tool.name },
				);
				if (answer === "cancelled") return undefined;
				if (answer === "session") return "kind";
				rejected = answer;
				if (answer.size !== reviewQueries.length) return "once";
				const notes = [...answer].flatMap(([index, note]) => (note ? [`${reviewQueries[index].path}: ${note}`] : []));
				return notes.length > 0 ? { deny: notes.join("\n") } : "deny";
			},
		);
		// A dismissed or interrupted review is not a verdict on the changes.
		if ((!verdict.allowed && verdict.via === "cancelled") || signal?.aborted)
			throw new Error("Cancelled before any change was applied.");
		if (!verdict.allowed) throw new Error(verdict.message);
		if (sourceBatch && !replacementCommitted) {
			const final = await inspectQueryBatch(queries, guard, ctx, signal);
			if (
				final.outside !== originalInspection!.outside ||
				final.prepared.some((item, index) => item.canonicalPath !== originalInspection!.prepared[index].canonicalPath)
			)
				throw new Error("File target identity changed after approval; no changes applied");
		}
		if (canonical && rejected.size) throw new Error("Patch rejected; no changes applied");
		const prepared = canonical
			? await preparePatch(canonical, params.reason ?? "Apply patch", guard, ctx, signal, permission, id, patchTargets)
			: undefined;
		if (prepared) queries = prepared.map((item) => item.query);
		for (const [index, query] of queries.entries()) {
			const note = rejected.get(index);
			const skip = rejected.has(index)
				? `Rejected by the user; do not retry this change.${note ? ` User's note: ${note}` : ""}`
				: signal?.aborted
					? "Not applied: the batch was aborted."
					: undefined;
			const skipped = skip
				? { type: query.type, path: query.path, reason: query.reason, ok: false, message: skip }
				: undefined;
			outcomes.push(
				skipped ??
					(await runQuery(
						query,
						id,
						guard,
						ctx,
						signal,
						permission,
						checkpoints,
						prepared?.[index] ?? effectivePrepared?.[index],
						sourceBatch
							? (effectivePrepared ?? originalInspection!.prepared)[index].canonicalPath
							: prepared?.[index]?.canonicalPath,
					)),
			);
			if (canonical && !outcomes.at(-1)!.ok) break;
		}
		const receipts = outcomes.flatMap((outcome) => (outcome.receipt ? [outcome.receipt] : []));
		// Any failed query makes the result an error. Its `details.outcomes` still name what was applied
		// (`appliedFileOutcomes`), which is what a consumer reads, not the error flag.
		const failed = outcomes.filter((outcome) => !outcome.ok).length;
		const isError = failed > 0;
		const text = batchText(outcomes, failed, canonical ? undefined : queries.length);
		if (isError && !receipts.length) throw new Error(text);
		return {
			content: [{ type: "text" as const, text }],
			details: { outcomes, receipts },
			...(isError ? { isError: true } : {}),
		};
	};
}
