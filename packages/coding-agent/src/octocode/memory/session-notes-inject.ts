import { renderPrompt } from "../../core/prompt-template.ts";
import { type Injection, MEMORY_HEADER, MEMORY_HEADER_AGAIN } from "./inject.ts";
import { quotedLine } from "./quoted-line.ts";
import { NOTE_CHARS, sessionBudget } from "./limits.ts";
import { noteLabel, notesOutOfContext, type NoteFold, type SessionNote } from "./session-notes.ts";

/** One note on one line, as a memory line is: label, tags, `(agent-written)`, then the quoted title and body. No age, so the bytes depend on the note alone. */
function noteLine(note: SessionNote, lineMax: number): string {
	return quotedLine(
		`${noteLabel(note.id)} (session, ${note.kind}) (agent-written) `,
		note.title,
		note.body,
		`memory op=get id=${noteLabel(note.id)}`,
		lineMax,
	);
}

/**
 * The lines of the session notes the model's context does not show, in id order within `sessionBudget`, and the held-back
 * note naming the call that lists the rest. Empty when every note is in context: such a turn adds no bytes. The notes that
 * do not fit stay out of context, so the next prompt carries them.
 */
export function sessionNoteLead(
	fold: NoteFold,
	contextWindow?: number,
): { lines: string[]; notes: Array<{ id: number; version: number }> } {
	const lines: string[] = [];
	const notes: Array<{ id: number; version: number }> = [];
	const missing = notesOutOfContext(fold);
	let used = 0;
	const budget = sessionBudget(contextWindow);
	for (const note of missing) {
		const line = noteLine(note, NOTE_CHARS);
		if (used + line.length + 1 > budget) continue;
		lines.push(line);
		notes.push({ id: note.id, version: note.version });
		used += line.length + 1;
	}
	const heldBack = missing.length - notes.length;
	if (heldBack > 0)
		lines.push(renderPrompt("notices/memory-session-held-back.md", { count: heldBack, several: heldBack !== 1 }));
	return { lines: notes.length > 0 ? lines : [], notes };
}

/** The message for session notes alone (memory recall is off, found nothing, or its store failed): the caveat, then the notes. */
export function noteOnlyInjection(lead: ReturnType<typeof sessionNoteLead>, headerInContext: boolean): Injection {
	const header = headerInContext ? MEMORY_HEADER_AGAIN : MEMORY_HEADER;
	return {
		content: [header, ...lead.lines].join("\n"),
		ids: [],
		updated: [],
		titles: [],
		scopes: [],
		sessionNotes: lead.notes,
	};
}
