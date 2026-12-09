import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { settleSessionDispatch } from "./dispatch.ts";
import type { SessionInputQueue } from "./input-queue.ts";
import type { SessionInternals } from "./host.ts";
import { recordRunWarning } from "./run-outcome.ts";

/**
 * A run that failed to start leaves what was queued while it prepared in the agent's queues with nobody to read it. Queued
 * wakes are appended to the conversation by the settle (`Delivery`); typed input is named in the outcome so it is not lost silently.
 */
export async function settleStranded(
	host: Pick<SessionInternals, "session" | "run"> & { readonly inputs: SessionInputQueue },
	settle: () => Promise<void>,
): Promise<void> {
	const { session, run, inputs } = host;
	if (!session.agent.hasQueuedMessages()) return;
	try {
		const { steering, followUp } = inputs.clear();
		const typed = [...steering, ...followUp];
		if (typed.length > 0)
			recordRunWarning(run.outcome, `Input queued while the run started was not sent: ${typed.join(" | ")}`);
		await settleSessionDispatch(session, settle);
	} catch (error) {
		recordRunWarning(run.outcome, errorMessage(error));
	}
}
