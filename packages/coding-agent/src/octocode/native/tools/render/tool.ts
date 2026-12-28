import { QUESTION_LIMITS } from "@octocodeai/octocode-contracts";
import { StringEnum } from "@octocodeai/octocode-ai";
import { Type } from "typebox";
import type { FeatureSetup } from "../../../../core/features/index.ts";
import { renderPrompt } from "../../../../core/prompt-template.ts";
import { ask } from "../../../ask/ask.ts";
import { askUserResult, confirmed } from "../../../ask/decode.ts";
import { timedTool } from "../../../render/rows.ts";
import { toolHeader } from "../../../render/tool.ts";
import { clip, plural } from "../../../shared/text.ts";
import { textResult } from "../../../shared/util.ts";
import { formatAnswers } from "../ask-user/tool.ts";
import {
	type RenderParams,
	type TableShown,
	MAX_FIELDS,
	MAX_ROWS,
	MAX_COLUMNS,
	PROCEED_ID,
	displayOf,
	questionsOf,
	tableShown,
} from "./compile.ts";

const parameters = Type.Object({
	type: StringEnum(["status", "table", "confirm", "form"], {
		description: "confirm, form: ask",
	}),
	title: Type.String({ description: "Heading; confirm: question" }),
	body: Type.Optional(Type.String({ description: "status text; confirm detail" })),
	rows: Type.Optional(
		Type.Array(Type.Array(Type.String()), {
			description: `table: header + up to ${MAX_ROWS} rows, ${MAX_COLUMNS} columns`,
		}),
	),
	fields: Type.Optional(
		Type.Array(
			Type.Object({
				id: Type.String({ description: `Unique, ≤${QUESTION_LIMITS.id} chars, excluding ${PROCEED_ID}` }),
				label: Type.String({ description: "Question" }),
				options: Type.Optional(Type.Array(Type.String(), { description: "2-8; none: free text" })),
			}),
			{ description: `1–${MAX_FIELDS} form questions` },
		),
	),
	permission: Type.Optional(Type.Boolean({ description: "true: ask to proceed; no reply is no" })),
});

/** Report the table bounds separately because only the host knows which format the user saw. */
function shownResult(call: RenderParams) {
	if (call.type !== "table") return textResult("Shown.");
	const shown = tableShown(call.rows);
	const cuts = [
		shown.rows.shown < shown.rows.total ? `${shown.rows.shown} of ${shown.rows.total} rows` : "",
		shown.columns.shown < shown.columns.total ? `${shown.columns.shown} of ${shown.columns.total} columns` : "",
	].filter(Boolean);
	const parts = [
		cuts.length > 0 ? `cut to ${cuts.join(" and ")}` : "",
		shown.richClippedCells > 0 ? `${plural(shown.richClippedCells, "cell")} clipped in the table` : "",
		shown.clippedCells > 0 ? `${plural(shown.clippedCells, "cell")} clipped in plain text` : "",
	].filter(Boolean);
	const text = parts.length === 0 ? "Shown." : `Shown, ${parts.join("; ")}.`;
	return textResult<TableShown>(text, shown);
}

/**
 * The main session's `render` tool: a status or table drawn in the transcript, and a confirm or form asked through the
 * same dialog as `askUser`. `permission: true` adds an accept step; it never replaces or skips a tool's own permission
 * check, which `render` has none of: it changes nothing.
 */
export function registerRender(api: FeatureSetup, options: { isSubagent: boolean }): void {
	// A subagent has no screen of its own: it reports to its parent, which renders.
	if (options.isSubagent) return;
	api.tools.register(
		timedTool({
			name: "render",
			roleVariant: true,
			label: "Render",
			promptSnippet: renderPrompt("tools/render/snippet.md"),
			description: "Show status or a table, ask for confirmation or collect a form.",
			parameters,
			async execute(_id, params, signal, _onUpdate, ctx) {
				const call = params as RenderParams;
				if (!ctx.hasUI)
					throw new Error(
						"render needs the user's screen and this session has none (print or headless): say it in your reply, and ask a question in text only if it cannot wait.",
					);
				const questions = questionsOf(call);
				if (questions.length === 0) return shownResult(call);
				const table = call.type === "table" ? shownResult(call) : undefined;
				const replies = await ask(ctx, questions, signal ? { signal } : {});
				const result = askUserResult(questions, replies);
				const needsAccept = call.type === "confirm" || call.permission === true;
				const proceedQuestion = needsAccept ? questions.at(-1) : undefined;
				const accepted =
					proceedQuestion !== undefined &&
					confirmed(
						proceedQuestion,
						replies.find((reply) => reply.id === PROCEED_ID),
					);
				const refused = needsAccept && !accepted;
				const tableText = table && table.content[0].text !== "Shown." ? `\n${table.content[0].text}` : "";
				const note = refused
					? `\nNot accepted: do not proceed with "${clip(call.title, 80)}" unless the user asks.`
					: "";
				return {
					content: [{ type: "text", text: `${formatAnswers(result)}${tableText}${note}` }],
					details: {
						...result,
						...(table ? { table: table.details } : {}),
						...(needsAccept ? { accepted: !refused, step: PROCEED_ID } : {}),
					},
				};
			},
			display(input) {
				const text = input.result?.content?.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
				return displayOf(input.args as Partial<RenderParams>, text, input.status === "failed");
			},
			renderCall(args, theme, context) {
				const input = args as Partial<RenderParams>;
				return toolHeader(
					theme,
					context,
					"Render",
					[input.type, clip(input.title ?? "", 80)].filter(Boolean).join(": "),
				);
			},
		}) as never,
	);
}
