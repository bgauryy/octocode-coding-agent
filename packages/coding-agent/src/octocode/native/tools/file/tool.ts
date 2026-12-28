import { readOnlyRole } from "../../../permission/read-only-role.ts";
import { fileDisplay } from "../../../files/display.ts";
import { renderPrompt } from "../../../../core/prompt-template.ts";
import type { FeatureSetup } from "../../../../core/features/index.ts";
import type { Permission } from "../../../permission/ask.ts";
import { declareToolEffect } from "../../../permission/tool-effects.ts";
import { timedTool } from "../../../render/rows.ts";
import { asRecord } from "@octocodeai/octocode-contracts/guards";
import { readPaths } from "../../../shared/home.ts";
import type { Checkpoints } from "../../../files/checkpoint.ts";
import { readView } from "../../../files/coverage.ts";
import { renderFileCall, renderFileResult } from "../../../files/render.ts";
import { recordedLocalReads } from "../../../shared/local-reads.ts";
import { FILE_TOOL_EFFECT, validateFileInput } from "../../../tool-input/file-input.ts";
import { bashReads } from "../../../files/bash-reads.ts";
import { expiredHandleReply } from "../../../files/expired-handles.ts";
import { sessionHeap } from "../../../shared/session-heap.ts";
import { repeatReadNotes } from "../../../files/repeat-reads.ts";
import { type FileGuard, returnedContent } from "../../../files/tool/guard.ts";
import type { AttachmentContent } from "../../../files/tool/attachment-source.ts";
import {
	type FileQuery,
	type FileReplacementOwner,
	Params,
	prepareChangeArguments,
} from "../../../files/tool/queries.ts";
import { exclusiveLock } from "../../../shared/locks.ts";
import { registerEditTool } from "./edit-tool.ts";
import { changeExecutor, type ChangeDeps, FILE_ABORT_GRACE_MS } from "./changes.ts";
export { projectEditHunk } from "../../../files/tool/patch-projection.ts";

/**
 * Octocode's change tools: `file` (batched write / delete queries, each with a reason line, or a Codex patch) and `edit`
 * (exact replacements, `edit-tool.ts`). Both run `changeExecutor` (`changes.ts`) and the engines of `tool/apply.ts`
 * (exact replacement with a whitespace/punctuation fallback, diffs, per-file mutation queue), replacing files atomically
 * (temp file + rename) with a content check under a cross-process lock.
 * Writers outside Octocode that do not acquire that lock can still race the check. A file read with an MCP reader role (or printed by a plain `bash` command, see `bash-reads.ts`), or changed by these
 * tools, that changed on disk since then must be read again before a write or delete; an edit re-validates each oldText
 * against the current content and applies when each still matches exactly once, also for a file never read (the match proves the content is known). A file whose earlier read left the
 * context (compaction, a branch switch, a rewind that restored it) must be read again before
 * it is overwritten, even if the disk did not move. A delete of a file the context does not show needs a checkpoint of it.
 *
 * Paths are checked against the workspace first: Octocode's own state folder (the Octocode home, holding trust
 * decisions, memory and sessions) and the curated MEMORY.md files (the `memory` tool's) are never changed, and a path
 * outside the repository is a `file.outside` permission ask. In `manual` mode the batch's review dialog is its `file.workspace` ask.
 *
 * A read is recorded by stat (size, mtime, ctime, inode) of the canonical path, without reading the file again; its
 * digest is known only when the read returned the whole file (a credited whole read) or a change tool wrote it, and is then
 * checked against the bytes the change reads anyway. Residual race: a file changed between the read tool reading it
 * and the stat here is taken as read (unless its digest was known from the returned text).
 */
export function registerFileTool(
	api: FeatureSetup,
	guard: FileGuard,
	permission: Permission,
	checkpoints?: Checkpoints,
	replacementOwner?: FileReplacementOwner,
	/** Reads a `fromAttachment` reference: the team layer's (`team/attachment-source.ts`), wired by the composition root. */
	attachmentContent?: AttachmentContent,
): void {
	const deps: ChangeDeps = { guard, permission, checkpoints, replacementOwner, attachmentContent };
	// `file` and `edit` calls run one at a time across batches, in call order: the guard, review dialog and checkpoints are shared.
	const lock = exclusiveLock();
	registerEditTool(api, deps, lock);
	api.tools.register(
		declareToolEffect(
			timedTool(
				{
					name: "file",
					abortGraceMs: FILE_ABORT_GRACE_MS,
					label: "File",
					promptSnippet: renderPrompt("tools/file/snippet.md"),
					description:
						"One of `queries` or `patch`; exact replacements: `edit`. Queries continue after errors; a patch checks all changes first and stops on failure. /rewind restores.",
					promptGuidelines: renderPrompt("tools/file/guidelines.md", { readOnly: readOnlyRole() })
						.split("\n")
						.filter(Boolean),
					parameters: Params,
					prepareArguments: prepareChangeArguments,
					// Exclusive in its batch: a `file` call starts after every earlier call of the message ended and every later one
					// waits for it, so a read or a check batched after a change sees it. Calls on either side still overlap.
					executionMode: "sequential",
					// The permission layer reads this instead of a list of tool names: every change names its path.
					effect: FILE_TOOL_EFFECT,
					// Each path's writes also queue behind Octocode's other writers through withFileMutationQueue.
					execute: changeExecutor(
						{
							name: "file",
							parameters: Params,
							validate: validateFileInput,
							queries: (params) => (Array.isArray(params.queries) ? (params.queries as FileQuery[]) : []),
							empty: "No queries: pass at least one write or delete query.",
						},
						deps,
					),
					renderCall: renderFileCall,
					renderResult: renderFileResult,
					display: fileDisplay,
				},
				{ exclusive: lock },
			),
		),
	);

	const repeats = repeatReadNotes();
	api.bus.on("tool_result", async (event, ctx) => {
		// A call another tool made may return content the script never showed the model, so only the model's own calls count as reads.
		const expired = expiredHandleReply(event, sessionHeap(ctx.sessionManager));
		if (expired) return { content: [{ type: "text" as const, text: expired }], details: event.details };
		if (event.isError || event.parentToolCallId) return undefined;
		for (const read of recordedLocalReads(event.details)) guard.record(read.file, read, !read.whole, read.lines);
		const known = returnedContent(event.toolName, event.input, event.content, event.details);
		const view = readView(event.toolName, event.input, event.content, event.details);
		for (const file of readPaths(event.toolName, event.input, ctx.cwd))
			guard.record(file, known, view?.whole !== true, view?.lines);
		// A plain file printer in bash counts as a read whichever reader is available (`bashReads`).
		if (event.toolName === "bash") {
			const { command, background } = event.input;
			const details = asRecord(event.details);
			const cut = details.truncation !== undefined || details.fullOutputPath !== undefined;
			if (typeof command === "string" && background !== true) {
				// A file the command only wrote is not read: what it holds now (an append, `sed -i`, `cmd > f`) was never shown.
				for (const read of bashReads(command, ctx.cwd, cut))
					guard.record(read.file, undefined, !read.whole, read.lines);
			}
		}
		// Once the guard has credited the read: a repeated whole read of an unchanged file becomes a note pointing at the first.
		return repeats(event, ctx);
	});
}
