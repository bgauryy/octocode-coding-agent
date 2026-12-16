/**
 * Process-level safety net while the terminal client runs. An exception or rejection nothing caught (a UI or feature
 * callback, a stray promise) is recovered like a boundary failure: logged, shown as one notice, and the session goes
 * on. A `SessionWriteError` is not: the session file is the state, so it is recorded as a crash and the process ends
 * loudly.
 */

import { type BoundaryRecovery, describeThrown, findFatalHostError } from "../../core/boundary-recovery.ts";
import { recordCrash } from "../../core/crash-log.ts";

export interface ProcessRecoveryPorts {
	/** The recovery of the live bridge, or of the host before there is one and after it has closed. */
	recovery: () => BoundaryRecovery;
	cwd: string;
	emitter?: Pick<NodeJS.Process, "on" | "off">;
	exit: (code: number) => void;
	writeError?: (line: string) => void;
}

/** Installs the handlers and returns the function that removes them. */
export function installProcessRecovery(ports: ProcessRecoveryPorts): () => void {
	const emitter = ports.emitter ?? process;
	const writeError = ports.writeError ?? ((line: string) => void process.stderr.write(line));
	const handle = (boundary: string) => (thrown: unknown) => {
		try {
			const fatal = findFatalHostError(thrown);
			if (fatal) {
				const { message } = describeThrown(fatal);
				recordCrash({ kind: "uncaught_exception", error: fatal, cwd: ports.cwd });
				writeError(`Octocode stopped: the session could not be saved (${message.split("\n", 1)[0]})\n`);
				ports.exit(1);
				return;
			}
			ports.recovery().report(boundary, thrown);
		} catch {
			// A handler that throws would end the process: the record is best effort.
		}
	};
	const onException = handle("uncaught exception");
	const onRejection = handle("unhandled rejection");
	emitter.on("uncaughtException", onException);
	emitter.on("unhandledRejection", onRejection);
	return () => {
		emitter.off("uncaughtException", onException);
		emitter.off("unhandledRejection", onRejection);
	};
}
