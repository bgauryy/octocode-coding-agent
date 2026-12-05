import { statSync } from "node:fs";
import { glob } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { reservationPath } from "../../shared/home.ts";

const MAX_WORDS = 4000;
/** Glob matches checked per line: a pattern over a large tree stops here, so the check stays bounded. */
const MAX_MATCHES = 2000;
/**
 * Entries the glob walks of one line may visit, matched or not: a pattern that matches little under a large tree (`/**x`
 * walks the whole disk) stops here too.
 */
const MAX_VISITS = 20_000;
const GLOB = /[*?[]/;

/** Why a glob was not checked to the end: past the budget, the line is held back instead of passed unchecked. */
const TOO_WIDE = (word: string): string =>
	`The glob \`${word}\` reaches too many files to check against the files other agents reserved. Name the files, or narrow the glob.`;
const SKIPPED_DIRS = new Set(["node_modules", ".git"]);

/**
 * The reservation a command's text runs into: the first word of the line (inside quoted code too) that names a path another
 * agent has reserved, as `reservation` (the check every file write uses) answers for it, or undefined when no word does.
 * Inline interpreter code cannot be read for what it writes, but it cannot reach a reserved file without spelling it, so
 * only a line that names one is held back. Words resolve against `cwd` like the paths of a shell write.
 */
export function namedReservation(
	command: string,
	cwd: string,
	reservation: (absolute: string, display: string) => string | undefined,
): string | undefined {
	const words = new Set(
		command
			.split(/[\s'"`()[\]{},;|&<>=:*?$!#\\]+/)
			.map((word) => word.replace(/^\.{3,}|\.+$/g, ""))
			.filter((word) => /[\p{L}\p{N}]/u.test(word)),
	);
	let checked = 0;
	for (const word of words) {
		if (++checked > MAX_WORDS) break;
		const reason = reservation(reservationPath(cwd, word), word);
		if (reason) return reason;
	}
	return undefined;
}

/**
 * The glob words of a line (`src/*.ts`, `h?ld`, the value of `F=held/*`) as the shell would expand them; a word with `$`
 * is not expanded here. The shell service removes here-document data before this scanner reads the line.
 */
function globWords(command: string): string[] {
	const words = new Set<string>();
	for (const raw of command.split(/[\s;|&()<>'"`]+/)) {
		const word = raw.slice(raw.indexOf("=") + 1);
		if (GLOB.test(word) && !word.includes("$") && /[\p{L}\p{N}]/u.test(word)) words.add(word);
	}
	// A bare `*` or `?` expands only unquoted: inside quotes (`git commit -m "a * b"`) it is text, not a glob.
	for (const word of command.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, " ").split(/[\s;|&()<>`]+/))
		if (/^[*?]+$/.test(word)) words.add(word);
	return [...words];
}

/** A leading `cd <dir>;` or `cd <dir> &&` whose folder the line spells out, and no later `cd`, `pushd` or `popd`. */
const LEADING_CD = /^\s*cd\s+([^\s;&|$`'"*?[\](){}<>\\]+)\s*(;|&&)/;
const LATER_CD = /(?:^|[\s;&|(){}`])(?:cd|pushd|popd)(?=$|[\s;&|)}])/;

/**
 * The folder the line's globs expand in and the text they are read from: past a leading literal `cd`, its folder. After
 * `cd X;` a missing `X` leaves the shell where it was, so the rest expands in `cwd`; after `cd X &&` it does not run.
 */
function globBase(command: string, cwd: string): { cwd: string; text: string } {
	const cd = LEADING_CD.exec(command);
	const rest = cd ? command.slice(cd[0].length) : command;
	if (!cd?.[1] || LATER_CD.test(rest)) return { cwd, text: command };
	const dir = path.resolve(cwd, cd[1] === "~" || cd[1].startsWith("~/") ? path.join(homedir(), cd[1].slice(1)) : cd[1]);
	if (cd[2] === ";" && !statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return { cwd, text: command };
	return { cwd: dir, text: rest };
}

/**
 * The reservation a glob of the line expands into: a file it matches that `reservation` refuses, or a folder it matches
 * that holds a reserved path (`treeReservation`). Matches resolve against `cwd`, or past a leading literal `cd` against
 * its folder (`globBase`); `node_modules` and `.git` are not walked,
 * and at most `MAX_MATCHES` matches and `MAX_VISITS` visited entries are read per line. A glob past either budget is
 * refused (`TOO_WIDE`), never passed unchecked.
 */
export async function globReservation(
	command: string,
	cwd: string,
	reservation: (absolute: string, display: string) => string | undefined,
	treeReservation: (absolute: string, display: string) => string | undefined,
	/**
	 * The line is only readers with no write form (`onlyAllowedReaders`): a match is read, not written, so a reserved one
	 * passes, unless its name starts with `-` and the reader would take it as an option (`--pre=x`). Only those names are
	 * checked, so a glob past the budget is not refused here: it stops, as the line has no write for it to reach.
	 */
	readers = false,
): Promise<string | undefined> {
	let seen = 0;
	let visited = 0;
	const base = globBase(command, cwd);
	for (const word of globWords(base.text)) {
		const pattern = word.startsWith("~/") ? path.join(homedir(), word.slice(2)) : word;
		// The walk calls `exclude` on every entry it reads: past the budget it excludes the rest, so the walk winds down.
		const matches = glob(pattern, {
			cwd: base.cwd,
			withFileTypes: true,
			exclude: (entry) =>
				++visited > MAX_VISITS || SKIPPED_DIRS.has(typeof entry === "string" ? path.basename(entry) : entry.name),
		});
		for await (const entry of matches) {
			if (++seen > MAX_MATCHES) return readers ? undefined : TOO_WIDE(word);
			if (readers && !entry.name.startsWith("-")) continue;
			const absolute = path.join(entry.parentPath, entry.name);
			const shown = path.relative(cwd, absolute) || ".";
			const reason = entry.isDirectory()
				? treeReservation(absolute, shown)
				: reservation(reservationPath(cwd, absolute), shown);
			if (reason) return reason;
		}
		if (visited > MAX_VISITS && !readers) return TOO_WIDE(word);
	}
	return undefined;
}

/** The reservation a line's words name or its globs expand into (`namedReservation`, `globReservation`). */
export async function lineReservation(
	command: string,
	cwd: string,
	reservation: (absolute: string, display: string) => string | undefined,
	treeReservation: (absolute: string, display: string) => string | undefined,
	globSource: string,
): Promise<string | undefined> {
	return (
		namedReservation(command, cwd, reservation) ??
		(await globReservation(globSource, cwd, reservation, treeReservation))
	);
}
