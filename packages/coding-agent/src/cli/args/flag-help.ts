import { FLAG_SPECS } from "./flags.ts";

/** Where `--help` starts each option's text; a longer flag puts its text on the next row, in this column. */
export const HELP_COLUMN = 33;

/** The Options section of `--help`, one row per flag in table order. */
export function flagHelpRows(): string[] {
	const indent = " ".repeat(HELP_COLUMN);
	return FLAG_SPECS.filter((spec) => !spec.hidden).flatMap((spec) => {
		const head = `  ${spec.name}${spec.short ? `, ${spec.short}` : ""}${spec.arg ? ` ${spec.arg}` : ""}`;
		const [first, ...rest] = spec.help;
		const lead = head.length < HELP_COLUMN ? [`${head.padEnd(HELP_COLUMN)}${first}`] : [head, `${indent}${first}`];
		return [...lead, ...rest.map((line) => `${indent}${line}`)];
	});
}
