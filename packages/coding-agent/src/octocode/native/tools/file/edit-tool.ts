import { fileDisplay } from "../../../files/display.ts";
import { renderPrompt } from "../../../../core/prompt-template.ts";
import type { FeatureSetup } from "../../../../core/features/index.ts";
import { declareToolEffect } from "../../../permission/tool-effects.ts";
import { timedTool } from "../../../render/rows.ts";
import { renderFileCall, renderFileResult } from "../../../files/render.ts";
import { EDIT_TOOL_EFFECT } from "../../../tool-input/file-input.ts";
import { validateEditInput } from "../../../tool-input/edit-shape.ts";
import { EditParams, editQueries, prepareEditArguments } from "../../../files/tool/edit-queries.ts";
import type { ExclusiveLock } from "../../../shared/locks.ts";
import { changeExecutor, type ChangeDeps, FILE_ABORT_GRACE_MS } from "./changes.ts";

/**
 * Octocode's `edit` tool: exact replacements, grouped by file, each query with a reason line. It is the `file` tool's
 * engine (`changes.ts`) with its own schema: the same guard, `file.workspace` permission and review, checkpoints
 * for /rewind, and the `lock` that runs `file` and `edit` calls one at a time.
 */
export function registerEditTool(api: FeatureSetup, deps: ChangeDeps, lock: ExclusiveLock): void {
	api.tools.register(
		declareToolEffect(
			timedTool(
				{
					name: "edit",
					abortGraceMs: FILE_ABORT_GRACE_MS,
					label: "Edit",
					promptSnippet: renderPrompt("tools/edit/snippet.md"),
					description:
						"Replace text in files you have inspected. A file's edits [{oldText,newText}] match the file before the call. Use unique oldText, replaceAll for every match, or line+sourceSha256 to disambiguate. Whole-file writes and patches: file. /rewind restores.",
					parameters: EditParams,
					prepareArguments: prepareEditArguments,
					// Exclusive in its batch, as `file`: a read or a check batched after an edit sees it.
					executionMode: "sequential",
					effect: EDIT_TOOL_EFFECT,
					execute: changeExecutor(
						{
							name: "edit",
							parameters: EditParams,
							validate: validateEditInput,
							queries: editQueries,
							empty: "No queries: pass at least one {path, edits: [{oldText, newText}]}.",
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
}
