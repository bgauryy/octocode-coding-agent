import { shellParse } from "./native.ts";

/** The first program form in `command` a read-only role refuses, described, or undefined. */
export const roleExecChange = (command: string): string | undefined =>
	shellParse<string | null>("roleExecChange", { command }) ?? undefined;
