/** The one title of a pending question batch: the working line, the dialog notification and the remote prompt. */

/** `2 questions: <first question>` for a batch (the count first, so clipping keeps it), the question itself for one. */
export function askTitle(questions: readonly { readonly question: string }[]): string {
	const first = questions[0]?.question ?? "";
	return questions.length > 1 ? `${questions.length} questions: ${first}` : first;
}
