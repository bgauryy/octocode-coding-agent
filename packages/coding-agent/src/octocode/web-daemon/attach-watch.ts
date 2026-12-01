import { isPendingApplicationPhase, type ApplicationPort } from "@octocodeai/octocode-contracts";
import type { AttachSessionState } from "@octocodeai/octocode-contracts/daemon";
import { redactSecrets } from "@octocodeai/octocode-common/sanitize";
import { activity, type ActivityFacts } from "@octocodeai/octocode-projections";
import { watchSelection } from "@octocodeai/octocode-tui";
import type { ApplicationStateSource } from "../../core/application/state.ts";

const TITLE_MAX = 300;

export function hasSessionStateSource(
	application: ApplicationPort | undefined,
): application is ApplicationPort & { stateSource: ApplicationStateSource } {
	return Boolean(
		application &&
			"stateSource" in application &&
			typeof (application as { stateSource?: ApplicationStateSource }).stateSource?.getState === "function",
	);
}

export function sessionStateFromFacts(
	facts: ActivityFacts & { awaiting?: { title?: string } },
): AttachSessionState {
	const rawTitle = facts.awaiting && typeof facts.awaiting === "object" ? facts.awaiting.title : undefined;
	const title = rawTitle ? redactSecrets(rawTitle).slice(0, TITLE_MAX) : undefined;
	return {
		busy: Boolean(facts.streaming) || (facts.phase !== undefined && isPendingApplicationPhase(facts.phase)),
		...(title ? { needsYou: title } : {}),
		activity: activity(facts),
	};
}

function sameSessionState(a: AttachSessionState, b: AttachSessionState): boolean {
	return (
		a.busy === b.busy &&
		a.needsYou === b.needsYou &&
		a.activity.tone === b.activity.tone &&
		a.activity.state === b.activity.state &&
		a.activity.label === b.activity.label
	);
}

/**
 * Emits the session's attention and light state now and whenever it changes, reading `stateSource` directly so zero
 * `ApplicationFrameStream` sinks or per-token redactions run while no browser tab views the session.
 */
export function watchAttachSession(
	source: ApplicationStateSource,
	send: (state: AttachSessionState) => void,
): () => void {
	const read = () => sessionStateFromFacts(source.getState());
	send(read());
	return watchSelection(source, read, send, sameSessionState);
}
