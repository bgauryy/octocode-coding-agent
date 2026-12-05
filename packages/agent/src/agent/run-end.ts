/** One run of an `Agent`, from its start to idle. */
export type ActiveRun = {
	promise: Promise<void>;
	resolve: () => void;
	abortController: AbortController;
	/** The loop already emitted `agent_end`; a later failure must not end the run a second time. */
	ended?: boolean;
	/** Tool calls a failed batch left running, each settled once they all end; awaited (bounded) after the abort. */
	abandoned: Promise<void>[];
	/** The loop threw: what its abandoned calls still emit is refused, as after the run. */
	loopFailed?: boolean;
};

/**
 * How long a failed run waits, after its abort, for the tool calls its loop abandoned to end before it goes idle anyway.
 * A call that honours its signal ends well within it; one that ignores it is left behind rather than holding the agent.
 */
const ABANDONED_TOOLS_GRACE_MS = 2_000;

/** Wait for abandoned tool calls (promises that never reject) to end, at most `graceMs`; the timer is always cleared. */
export async function settleAbandonedTools(
	abandoned: readonly Promise<void>[],
	graceMs = ABANDONED_TOOLS_GRACE_MS,
): Promise<void> {
	if (abandoned.length === 0) return;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			Promise.all(abandoned),
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, graceMs);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}
