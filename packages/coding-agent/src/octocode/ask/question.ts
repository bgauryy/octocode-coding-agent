import { type OptionRole, type Question, QUESTION_LIMITS, type QuestionOption } from "@octocodeai/octocode-contracts";
import { sanitizeTerminalText } from "@octocodeai/octocode-common/sanitize";
import { type AskView, isRecommended, projectQuestion } from "../shared/ask-view.ts";
import { clipText } from "../shared/util.ts";
import { type AskQuestion, SUBMIT_PICKS, TYPE_OWN } from "./dialog/answers.ts";
import { autoSeconds } from "./countdown.ts";

/** Builders for the one `Question` and its render projection `viewOf`; `decode.ts` reads the replies back. */

/** How a host asks: `signal` dismisses the dialogs, `blocking` marks work waiting on the person, `timeout` is milliseconds, `header` a subagent's permission header. */
export type { AskOptions } from "../../core/features/types.ts";

const YES = "Yes";
const NO = "No";

/** The id of the option at `index` of a question built from plain labels: `1`, `2`, … */
const optionId = (index: number): string => String(index + 1);

const clampPositiveInt = (value: number, max: number): number | undefined =>
	Number.isFinite(value) && value >= 1 ? Math.min(max, Math.round(value)) : undefined;

/** The write-in a choice or multi question offers beside its options (askUser's "Write an answer" row). */
const writeInOf = (question: string): NonNullable<Question["writeIn"]> => ({
	label: TYPE_OWN,
	title: clipText(question, QUESTION_LIMITS.question),
});

/** Text the model wrote, clipped and made safe to draw: no terminal control reaches any host (the web, RPC or the TUI). */
const clean = (text: string, max: number): string => clipText(sanitizeTerminalText(text), max);

/**
 * askUser's questions as `Question`s with ids `q1`, `q2`, …: text when it has no options, multi when `multiSelect`, else
 * choice. A label ending in "(Recommended)" marks its option recommended (the label keeps the suffix, as the model wrote
 * it). The write-in row is offered as today. A forwarded child question leads `question` with its label and text, as the
 * answer line reads it, and travels again as the body so hosts can identify the forwarded content. `timeoutSeconds` is
 * askUser's `timeout`, carried by each question that offers options.
 */
export function fromAskUser(questions: readonly AskQuestion[], timeoutSeconds?: number): Question[] {
	const timeout =
		timeoutSeconds !== undefined ? clampPositiveInt(timeoutSeconds, QUESTION_LIMITS.timeoutSeconds) : undefined;
	return questions.slice(0, QUESTION_LIMITS.questions).map((q, index): Question => {
		const id = `q${index + 1}`;
		const questionText = clean(q.question, QUESTION_LIMITS.question) || "?";
		const header = q.header ? { header: clean(q.header, QUESTION_LIMITS.header) } : {};
		const body = q.forwarded
			? {
					body: {
						label: clean(q.forwarded.label, QUESTION_LIMITS.label),
						text: clean(q.forwarded.text, QUESTION_LIMITS.body),
						collapsible: true,
					},
				}
			: {};
		if (q.options.length === 0) return { id, type: "text", question: questionText, ...header, ...body };
		return {
			id,
			type: q.multiSelect ? "multi" : "choice",
			question: questionText,
			...header,
			...body,
			...(timeout !== undefined ? { timeoutSeconds: timeout } : {}),
			options: q.options.slice(0, QUESTION_LIMITS.options).map((option, at) => ({
				id: optionId(at),
				label: clean(option.label, QUESTION_LIMITS.optionLabel) || optionId(at),
				...(option.description ? { description: clean(option.description, QUESTION_LIMITS.description) } : {}),
				...(isRecommended(option.label) ? { recommended: true } : {}),
			})),
			writeIn: writeInOf(questionText),
		};
	});
}

/** A choice of plain labels, or of options with descriptions; `extra` sets anything else (header, body, a write-in). */
export function choice(
	id: string,
	question: string,
	options: readonly (string | Omit<QuestionOption, "id">)[],
	extra: Partial<Omit<Question, "id" | "type" | "question" | "options">> = {},
): Question {
	return projectQuestion({
		...extra,
		id,
		type: "choice",
		question,
		options: options.slice(0, QUESTION_LIMITS.options).map((option, index) => {
			const entry = typeof option === "string" ? { label: option } : option;
			return {
				id: optionId(index),
				label: entry.label,
				...(entry.description ? { description: entry.description } : {}),
				...(entry.role ? { role: entry.role } : {}),
				...(entry.recommended ? { recommended: true } : {}),
				...(entry.tone ? { tone: entry.tone } : {}),
			};
		}),
	});
}

/** A yes/no question; `message` is its detail. */
export function confirm(id: string, question: string, message?: string): Question {
	return {
		id: clipText(id, QUESTION_LIMITS.id) || "q",
		type: "confirm",
		question: clipText(question, QUESTION_LIMITS.question) || "?",
		...(message ? { body: { text: clipText(message, QUESTION_LIMITS.body) } } : {}),
		options: [
			{ id: "yes", label: YES, role: "yes" },
			{ id: "no", label: NO, role: "no" },
		],
	};
}

/** A free-text question; `placeholder` hints the editor. */
export function text(id: string, question: string, placeholder?: string): Question {
	const clippedQuestion = clipText(question, QUESTION_LIMITS.question) || "?";
	return {
		id: clipText(id, QUESTION_LIMITS.id) || "q",
		type: "text",
		question: clippedQuestion,
		...(placeholder
			? {
					writeIn: {
						label: TYPE_OWN,
						title: clippedQuestion,
						placeholder: clipText(placeholder, QUESTION_LIMITS.label),
					},
				}
			: {}),
	};
}

/**
 * The permission prompt as a question. `view` is the card `permission/ask/view.ts` builds for the request (title,
 * metadata, targets, effect card, what each choice does, the deny-with-a-note write-in): its content is reused whole, never
 * rebuilt here. `roles` names what each option label means, so no one decodes a label; ids are the role names. `approval`
 * is the action asked about. Only harness code builds one.
 */
export function approvalQuestion(input: {
	id: string;
	view: AskView;
	roles: Readonly<Record<string, OptionRole>>;
	approval: NonNullable<Question["approval"]>;
}): Question {
	const { id, view, roles, approval } = input;
	const seenIds = new Set<string>();
	return projectQuestion({
		id: id || "approval",
		type: "approval",
		question: view.question,
		...(view.meta ? { meta: [...view.meta] } : {}),
		...(view.body ? { body: { ...view.body } } : {}),
		...(view.notes ? { notes: view.notes.map((note) => ({ text: note.text, tone: note.tone })) } : {}),
		options: view.options.slice(0, QUESTION_LIMITS.options).map((option, index) => {
			const role = roles[option.label];
			const candidate = role && !seenIds.has(role) ? role : optionId(index);
			seenIds.add(candidate);
			return {
				id: candidate,
				label: option.label,
				...(option.description ? { description: option.description } : {}),
				...(option.recommended ? { recommended: true } : {}),
				...(option.tone ? { tone: option.tone } : {}),
				...(role ? { role } : {}),
			};
		}),
		...(view.writeIn !== undefined ? { writeIn: view.writeIn === false ? false : { ...view.writeIn } } : {}),
		approval,
	});
}

/** A forwarded child question's leading text: `label`, then the child's text, then a blank line. */
const forwardedLead = (q: Question): string | undefined =>
	q.body?.label !== undefined ? `${q.body.label}\n${q.body.text}\n\n` : undefined;

/**
 * The question as the card draws it: its full text bold, including a forwarded child's question before the parent's.
 * The duplicate forwarded body is omitted. Then come metadata, effect notes, options and, when not already one of them,
 * the write-in row (and a multi question's submit row). The same view `permissionView` and askUser's `questionView`
 * give for the same content.
 */
export function viewOf(q: Question): AskView {
	const lead = forwardedLead(q);
	const forwarded = lead !== undefined && q.question.startsWith(lead);
	const question = q.question;
	const rows: AskView["options"] = (q.options ?? []).map((option) => ({
		label: option.label,
		...(option.description ? { description: option.description } : {}),
		...(option.recommended ? { recommended: true } : {}),
		...(option.tone ? { tone: option.tone } : {}),
	}));
	const writeIn = q.writeIn ? q.writeIn : undefined;
	if (writeIn && q.type !== "text" && !rows.some((row) => row.label === writeIn.label))
		rows.push({ label: writeIn.label });
	if (q.type === "multi") rows.push({ label: SUBMIT_PICKS });
	return {
		question,
		...(q.meta?.length ? { meta: q.meta } : {}),
		...(q.body && !forwarded ? { body: q.body } : {}),
		...(q.notes?.length ? { notes: q.notes } : {}),
		options: rows,
		...(q.writeIn !== undefined ? { writeIn: q.writeIn } : {}),
		...(q.type === "multi" ? { multiSelect: true } : {}),
		...(autoSeconds([q]) ? { timeoutSeconds: autoSeconds([q]) } : {}),
	};
}

/** The line an approval's metadata carries for what the agent says: unverified, so plain text puts it after the system's lines. */
const AGENT_SAYS = "agent says (unverified):";

/** One line of agent-chosen text: line breaks shown as `⏎`, so it cannot forge a line of its own. */
const folded = (text: string): string => sanitizeTerminalText(text.replace(/\r\n|\r|\n/g, "⏎"));

/**
 * The question as plain text for a host that draws no card: the question, its metadata, body and effect lines. An
 * approval shows each target it asks about on one line (breaks as `⏎`), then the system's effect lines led by `▸`, which
 * agent text cannot forge (one line each, after them), and what the agent says about its purpose last.
 */
export function plainTitle(q: Question): string {
	if (q.type !== "approval") {
		return sanitizeTerminalText(
			[
				q.question,
				...(q.meta ?? []),
				...(q.body && q.body.label === undefined ? q.body.text.split("\n").map((line) => `  ${line}`) : []),
				...(q.notes ?? []).map((note) => `  ${note.text}`),
			].join("\n"),
		);
	}
	const targets = q.approval?.targets ?? [];
	const agent = (q.meta ?? []).filter((line) => line.startsWith(AGENT_SAYS));
	const other = (q.meta ?? []).filter((line) => !agent.includes(line));
	const shown = targets.length > 0 ? targets.map(folded) : [...other, ...(q.body?.text.split("\n") ?? [])];
	// Who is asking (a relayed prompt's subagent) is shown even when the targets stand in for the body.
	const lead = targets.length > 0 ? other.filter((line) => !shown.some((target) => target.includes(line))) : [];
	const lines = [
		q.question,
		...lead.map((line) => `  ${line}`),
		...shown.map((line) => `  ${line}`),
		...(q.notes ?? []).map((note) => `  ▸ ${note.text}`),
		...agent.map((line) => `  ${line}`),
	];
	return sanitizeTerminalText(lines.join("\n"));
}
