import type { WorkspaceEvent, WorkspaceSnapshot } from "@octocodeai/octocode-contracts/workspace";

export const EVENT_LIMIT = 200;
export function mergeEvents(
	domain: WorkspaceSnapshot,
	application: readonly WorkspaceEvent[],
	applicationSessionId: string | undefined,
): WorkspaceSnapshot {
	const extra = applicationSessionId === domain.sessionId ? application : [];
	return { ...domain, events: mergeOrdered(domain.events, extra) };
}

const isTimeOrdered = (events: readonly WorkspaceEvent[]) =>
	events.every((e, i) => i === 0 || events[i - 1].at <= e.at);

/** The newest EVENT_LIMIT of two lists by time, domain first on ties; walks from the newest end of ordered inputs. */
function mergeOrdered(first: readonly WorkspaceEvent[], second: readonly WorkspaceEvent[]): WorkspaceEvent[] {
	if (!isTimeOrdered(first) || !isTimeOrdered(second)) {
		return [...first, ...second].sort((a, b) => a.at - b.at).slice(-EVENT_LIMIT);
	}
	const out: WorkspaceEvent[] = [];
	let i = first.length - 1;
	let j = second.length - 1;
	while (out.length < EVENT_LIMIT && (i >= 0 || j >= 0)) {
		out.push(j < 0 || (i >= 0 && first[i].at > second[j].at) ? first[i--] : second[j--]);
	}
	return out.reverse();
}
