import { shellParse } from "./native.ts";

/** Whether a command line only reads, as the Rust parse judges it (plan mode and the reservation gate rely on it). */
export const readOnlyCommand = (command: string, shell: "bash" | "powershell" = "bash"): boolean =>
	shellParse<boolean>("readOnly", { command, powershell: shell === "powershell" });
