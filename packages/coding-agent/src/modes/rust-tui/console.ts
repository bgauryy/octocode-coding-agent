/**
 * While the terminal client runs, the screen is its own: `console.*` output and direct stderr writes from this process
 * go to the console log in the agent folder instead of over its frame. `captureConsoleToLog` keys on the Node screen
 * owner, so the bridge keys on the child instead and writes the same log.
 */

import { appendConsoleLine, getConsoleLogPath } from "../../main/console-capture.ts";
import { captureConsole } from "../../core/output-guard.ts";

/** One log line for `text`; a write that ends its own line adds no empty one. */
const appendLine = (file: string, level: string, text: string): void =>
	appendConsoleLine(file, level, text.replace(/\n$/, ""));

type StderrWrite = typeof process.stderr.write;

/** Redirects console and stderr output to `file` while `clientRunning()`; returns the function that restores both. */
export function captureClientOutput(clientRunning: () => boolean, file: string = getConsoleLogPath()): () => void {
	const restoreConsole = captureConsole((level, text) => appendLine(file, level, text), clientRunning);
	const real = process.stderr.write;
	const installed = function (
		this: NodeJS.WriteStream,
		chunk: string | Uint8Array,
		encoding?: BufferEncoding | ((error?: Error | null) => void),
		callback?: (error?: Error | null) => void,
	): boolean {
		if (!clientRunning()) return Reflect.apply(real, process.stderr, [chunk, encoding, callback].filter(Boolean));
		const done = typeof encoding === "function" ? encoding : callback;
		const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
		appendLine(file, "stderr", text);
		done?.();
		return true;
	} as StderrWrite;
	process.stderr.write = installed;
	return () => {
		restoreConsole();
		if (process.stderr.write === installed) process.stderr.write = real;
	};
}
