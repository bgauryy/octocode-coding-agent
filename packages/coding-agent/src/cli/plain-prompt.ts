import { createInterface } from "node:readline";
import { requireInput } from "./no-input.ts";

/**
 * The questions asked before any session exists (folder trust, first-time setup, the `--resume` picker) are plain
 * terminal lines: a numbered list, a typed answer. They need no screen takeover, so they work the same whichever
 * terminal UI starts afterwards.
 */

export interface PromptIO {
	print(text: string): void;
	/** One typed line, or `undefined` when the terminal closed before an answer. */
	ask(prompt: string): Promise<string | undefined>;
}

/** stderr for the text, the line reader on stdin; a fresh reader per question so stdin is free for the UI after it. */
export const terminalIO: PromptIO = {
	print: (text) => void process.stderr.write(`${text}\n`),
	ask: (prompt) =>
		new Promise<string | undefined>((resolve) => {
			const reader = createInterface({ input: process.stdin, output: process.stderr, terminal: false });
			let answered = false;
			reader.once("close", () => {
				if (!answered) resolve(undefined);
			});
			process.stderr.write(prompt);
			reader.once("line", (line) => {
				answered = true;
				reader.close();
				resolve(line);
			});
		}),
};

// Text from outside (file names, session titles, folder paths) can carry terminal controls: drop them.
const CONTROLS = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[\u0000-\u001f\u007f-\u009f]/g;

/** The text without terminal control sequences or characters. */
export const plain = (text: string): string => text.replace(CONTROLS, "");

export interface ChoiceRow<T> {
	label: string;
	/** A phrase after the label: what the answer does. */
	note?: string;
	value: T;
}

export interface Choice<T> {
	title: string;
	body?: string[];
	/** Printed under the body, before the rows. */
	detail?: string;
	rows: ChoiceRow<T>[];
	/** The row a bare Enter takes (default: the first). */
	defaultIndex?: number;
	/** Extra answers the caller handles itself (the session picker's `a`). */
	extra?: Record<string, string>;
}

/**
 * Prints the question and asks until a row number, Enter (the default row) or `q` comes. Returns the row's value, or
 * `undefined` for `q` and a closed terminal. Under `--no-input` it throws instead of waiting.
 */
export async function chooseOne<T>(io: PromptIO, choice: Choice<T>): Promise<T | undefined> {
	const picked = await chooseRow(io, choice);
	return picked === undefined || typeof picked === "string" ? undefined : picked.value;
}

/** Like `chooseOne`, but an `extra` key typed returns that key. */
export async function chooseRow<T>(io: PromptIO, choice: Choice<T>): Promise<ChoiceRow<T> | string | undefined> {
	requireInput(choice.title);
	const { rows } = choice;
	const fallback = Math.min(Math.max(choice.defaultIndex ?? 0, 0), rows.length - 1);
	io.print("");
	io.print(plain(choice.title));
	for (const line of choice.body ?? []) io.print(plain(line));
	if (choice.detail) io.print(plain(choice.detail));
	rows.forEach((row, index) => {
		io.print(`  ${index + 1}. ${plain(row.label)}${row.note ? `  ${plain(row.note)}` : ""}`);
	});
	const extras = Object.keys(choice.extra ?? {});
	const hint = [
		`Enter = ${fallback + 1}`,
		...extras.map((key) => `${key} = ${plain(choice.extra?.[key] ?? "")}`),
		"q = cancel",
	];
	for (;;) {
		const raw = await io.ask(`Choose 1-${rows.length} (${hint.join(", ")}): `);
		if (raw === undefined) return undefined;
		const answer = raw.trim();
		if (answer === "") return rows[fallback];
		if (/^q(uit)?$/i.test(answer)) return undefined;
		const extra = extras.find((key) => key === answer.toLowerCase());
		if (extra !== undefined) return extra;
		const number = /^\d+$/.test(answer) ? Number(answer) : 0;
		if (number >= 1 && number <= rows.length) return rows[number - 1];
		io.print(`Type a number from 1 to ${rows.length}.`);
	}
}
