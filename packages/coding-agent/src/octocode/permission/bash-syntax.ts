import { rememberedSyntax } from "./bash-syntax-memo.ts";
import type { BashSyntax } from "./bash-types.ts";
import { shellParse, shellParserLoad } from "./shell/native.ts";

/**
 * The bash parse of a command line for the permission checks (`BashSyntax`): its simple commands, the source-rule
 * candidates of each, and the files it reads and writes. Rust parses it (`shellParse` kind `syntax`); a line the parser
 * cannot read comes back `incomplete` with the reason in `unsupported`.
 */
export const bashSyntax = (source: string): BashSyntax =>
	rememberedSyntax(source, (command) => shellParse<BashSyntax>("syntax", { command }));

/** Loads the parser (the addon). It throws when the addon is missing. */
export function initializeBashSyntax(): Promise<void> {
	return Promise.resolve().then(shellParserLoad);
}
