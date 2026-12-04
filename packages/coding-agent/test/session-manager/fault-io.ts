import { statSync } from "node:fs";
import type * as SessionIoModule from "../../src/core/session-manager/session-io.ts";

/**
 * Failing appends for tests: the session writer is native, so a disk that fills up cannot be mocked underneath it. While
 * `faults.next` is set, an append writes `keep` leading characters of its text for real, then fails as the drive would.
 */
export interface AppendFault {
	keep: number;
	message: string;
	code?: string;
}

export const faults: { next: ((text: string) => AppendFault) | undefined } = { next: undefined };

type SessionIo = typeof SessionIoModule;

export function withFaults(actual: SessionIo): SessionIo {
	return {
		...actual,
		appendSessionText(file, text, mode) {
			const fault = faults.next?.(text);
			if (!fault) return actual.appendSessionText(file, text, mode);
			if (fault.keep > 0) actual.appendSessionText(file, text.slice(0, fault.keep), "plain");
			throw new actual.SessionWriteError({
				ok: false,
				error: fault.message,
				code: fault.code ?? "EIO",
				after: statSync(file).size,
			});
		},
	};
}
