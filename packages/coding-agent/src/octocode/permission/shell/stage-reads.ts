import { awkEffect } from "./awk-program.ts";
import { splits } from "../../shared/shell-words.ts";
import { readerStage } from "./read-only.ts";
import { awkWords, type Word } from "./program-forms.ts";
import { sedInPlace, sedWrites } from "./sed-script.ts";
import type { RunInput } from "./input-runners.ts";

/** A word that starts with a literal character (after quotes) cannot expand to an option: not `$x`, `*.ts`, `{a,b}`. */
const STARTS_LITERAL = /^(?:""|'')*["']?[A-Za-z0-9_./~]/;
/** `$((…))` with no other expansion inside: its value is an integer, whatever the variables hold. */
const ARITHMETIC = /\$\(\([^()$`\\]*\)\)/g;

/**
 * The value of a word the parse could not spell out when it is a literal text around integer arithmetic
 * (`"$((n+1)),$((n+4))p"` is `1,1p` for the sed guard); undefined for any other expansion or glob.
 */
function settled(raw: string | undefined): string | undefined {
	if (raw === undefined || !ARITHMETIC.test(raw)) return undefined;
	ARITHMETIC.lastIndex = 0;
	const inner = raw.replace(ARITHMETIC, "1");
	const text = inner.startsWith('"') && inner.endsWith('"') && inner.length > 1 ? inner.slice(1, -1) : inner;
	return /[$`\\'"*?[{~!]/.test(text) ? undefined : text;
}

/**
 * Whether one command (`literals`/`raws`, program at `real`) is known to write nothing and run nothing, for the
 * reservation gate: a reader the permission guard lists (`readerStage`), or `sed` and `awk` whose script the guard
 * reads (`sedWrites`, `awkEffect`: no `w`, `e`, `-i`, `>`, `|`, `system`). A word the line does not spell out must
 * not be able to become an option: it starts with a literal character, is integer arithmetic, or follows `--`. A script
 * is never an expansion. Behind an input runner only a reader whose input cannot make it write.
 */
export function readingStage(
	literals: ReadonlyArray<Word>,
	raws: ReadonlyArray<string>,
	real: number,
	input: RunInput | undefined,
): boolean {
	const name = literals[real];
	if (name === undefined) return false;
	const tokens: Word[] = literals.slice(real).map((word, at) => word ?? settled(raws[real + at]));
	if (readerStage(tokens, input, raws.slice(real))) return true;
	if (input) return false;
	const args = tokens.slice(1);
	const end = args.indexOf("--");
	const blind = args.some((word, at) => {
		if (word !== undefined || (end >= 0 && at >= end)) return false;
		const raw = raws[real + 1 + at] ?? "";
		return splits(raw) || !STARTS_LITERAL.test(raw);
	});
	if (blind) return false;
	if (name === "sed") {
		const written = sedWrites(args);
		return !sedInPlace(args) && written.writes.length === 0 && written.unread === undefined;
	}
	return awkWords(name, args) !== undefined && awkEffect(name, args) === undefined;
}
