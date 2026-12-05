import { shellParse } from "./shell/native.ts";

/**
 * Whether `operand` of `cd` / `pushd` names the same directory for the shell and for a path check: `.` or a path that
 * starts with `/`, `./` or `~`, with no `..` component. A bare name is looked up in `CDPATH` first, so it can lead anywhere.
 */
export const followableCdTarget = (operand: string): boolean =>
	shellParse<boolean>("followableCd", { command: operand });

/**
 * The command with each `cd <plain word>` that ends in `;` or a newline joined to what follows by `&&` instead, so a
 * failed `cd` stops the command. The rewrite is a suggestion for a refusal: the caller checks it before offering it.
 */
export const joiningCd = (command: string): string => shellParse<string>("joiningCd", { command });
