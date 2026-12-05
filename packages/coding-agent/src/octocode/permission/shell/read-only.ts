import { shellParse } from "./native.ts";

/** Whether a command line only reads, as the Rust parse judges it (plan mode and the reservation gate rely on it). */
export const readOnlyCommand = (command: string, shell: "bash" | "powershell" = "bash"): boolean =>
	shellParse<boolean>("readOnly", { command, powershell: shell === "powershell" });

/**
 * Whether `command` is one plain simple command that only reads, judged by its text alone: words with no operator,
 * redirection, expansion, glob or line break, a reader, or `sed -n 'A,Bp'`.
 */
export const plainReader = (command: string): boolean => shellParse<boolean>("plainReader", { command });
