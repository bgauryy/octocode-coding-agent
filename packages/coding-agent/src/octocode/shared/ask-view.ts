import { type Question, QUESTION_LIMITS } from "@octocodeai/octocode-contracts";
import { clipText } from "@octocodeai/octocode-common/clip";
import type { AskView } from "../../core/features/types.ts";

/**
 * The render projection of a `Question` (`ask/question.ts` `viewOf`): the card `card.ts` draws for askUser's questions and
 * the harness's permission prompts. A card over a selector has the selector's labels as its options.
 */
export type { AskView };

/** The suffix askUser's description asks the model to put on its recommended option. */
const RECOMMENDED = /\s*\(recommended\)\s*$/i;
export const isRecommended = (label: string): boolean => RECOMMENDED.test(label);

/** The label as a person reads it: without the `(Recommended)` suffix, which the ★ stands for. */
const plainLabel = (label: string): string => label.replace(RECOMMENDED, "");

/** The countdown line a card shows: what is taken when the time runs out, and in how many seconds. */
export const countdownText = (labels: readonly string[], seconds: number): string =>
	`auto: ${labels.map(plainLabel).join(", ")} in ${Math.max(0, seconds)}s`;

/** Body lines a collapsible body shows until expanded. */
export const PREVIEW_LINES = 3;

const fallbackOptionId = (index: number): string => String(index + 1);

const clampPositiveInt = (value: number, max: number): number | undefined =>
	Number.isFinite(value) && value >= 1 ? Math.min(max, Math.round(value)) : undefined;

/** Projects a `Question` to the closed `QuestionSchema` keys and bounds, optionally transforming every text field. */
export function projectQuestion(q: Question, mapText: (value: string, max: number) => string = clipText): Question {
	const timeout =
		q.timeoutSeconds !== undefined ? clampPositiveInt(q.timeoutSeconds, QUESTION_LIMITS.timeoutSeconds) : undefined;
	const preview =
		q.body?.previewLines !== undefined
			? clampPositiveInt(q.body.previewLines, QUESTION_LIMITS.previewLines)
			: undefined;
	return {
		id: mapText(q.id, QUESTION_LIMITS.id) || "q",
		type: q.type,
		question: mapText(q.question, QUESTION_LIMITS.question) || "?",
		...(q.header ? { header: mapText(q.header, QUESTION_LIMITS.header) } : {}),
		...(q.meta
			? { meta: q.meta.slice(0, QUESTION_LIMITS.metaLines).map((line) => mapText(line, QUESTION_LIMITS.meta)) }
			: {}),
		...(q.body
			? {
					body: {
						text: mapText(q.body.text, QUESTION_LIMITS.body),
						...(q.body.label ? { label: mapText(q.body.label, QUESTION_LIMITS.label) } : {}),
						...(q.body.collapsible ? { collapsible: true } : {}),
						...(preview !== undefined ? { previewLines: preview } : {}),
					},
				}
			: {}),
		...(q.notes
			? {
					notes: q.notes.slice(0, QUESTION_LIMITS.notes).map((note) => ({
						text: mapText(note.text, QUESTION_LIMITS.note),
						tone: note.tone,
					})),
				}
			: {}),
		...(q.options
			? {
					options: q.options.slice(0, QUESTION_LIMITS.options).map((option, index) => ({
						id: mapText(option.id, QUESTION_LIMITS.optionId) || fallbackOptionId(index),
						label: mapText(option.label, QUESTION_LIMITS.optionLabel) || fallbackOptionId(index),
						...(option.description ? { description: mapText(option.description, QUESTION_LIMITS.description) } : {}),
						...(option.recommended ? { recommended: true } : {}),
						...(option.tone ? { tone: option.tone } : {}),
						...(option.role ? { role: option.role } : {}),
					})),
				}
			: {}),
		...(q.writeIn !== undefined
			? {
					writeIn:
						q.writeIn === false
							? false
							: {
									label: mapText(q.writeIn.label, QUESTION_LIMITS.optionLabel) || "Write an answer",
									title: mapText(q.writeIn.title, QUESTION_LIMITS.question),
									...(q.writeIn.placeholder
										? { placeholder: mapText(q.writeIn.placeholder, QUESTION_LIMITS.label) }
										: {}),
								},
				}
			: {}),
		...(timeout !== undefined ? { timeoutSeconds: timeout } : {}),
		...(q.approval
			? {
					approval: {
						...(q.approval.toolCallId ? { toolCallId: mapText(q.approval.toolCallId, QUESTION_LIMITS.id) } : {}),
						...(q.approval.toolName ? { toolName: mapText(q.approval.toolName, QUESTION_LIMITS.tool) } : {}),
						...(q.approval.action ? { action: mapText(q.approval.action, QUESTION_LIMITS.action) } : {}),
						targets: q.approval.targets
							.slice(0, QUESTION_LIMITS.targets)
							.map((target) => mapText(target, QUESTION_LIMITS.target)),
					},
				}
			: {}),
	};
}
