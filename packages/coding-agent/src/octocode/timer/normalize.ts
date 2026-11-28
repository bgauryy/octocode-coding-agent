import type { EventFilter } from "./on.ts";

/** The fields of a call the normalization reads and may rewrite. */
interface NotifyShape {
	op: "set" | "on" | "off" | "list";
	event?: string;
	filter?: EventFilter & { job?: string };
	check?: string;
	after?: number;
	every?: number;
	cron?: string;
}

export type Normalized<T extends NotifyShape> = { kind: "call"; params: T } | { kind: "implicit"; job: string };

/**
 * The call a model meant, where one reading is unambiguous: `set` carrying an event is `on`, `on` carrying only a time is `set`, an `on` with no
 * event whose filter names one (`command`, `agent`, `ref` with `state`) takes that event, and `agent.ended` with no
 * agent takes the only running child. A `filter.job` is a job whose end already notifies: nothing is set.
 * `running` are the names of the running children.
 */
export function normalizeNotify<T extends NotifyShape>(params: T, running: readonly string[]): Normalized<T> {
	const next: NotifyShape = { ...params };
	const { job, ...filter } = next.filter ?? {};
	if (job !== undefined && job.trim() !== "") return { kind: "implicit", job };
	if (next.filter) next.filter = filter;
	const hasFilter = Object.values(next.filter ?? {}).some((value) => value !== undefined);
	const timed = next.after !== undefined || next.every !== undefined;
	// With a time beside the event the reading is ambiguous (`after` delays an `on`'s first check): the refusal stands.
	if (next.op === "set" && next.event !== undefined && next.event !== "time.due" && !timed) next.op = "on";
	if (
		next.op === "on" &&
		(next.event === "time.due" || (next.event === undefined && timed && !hasFilter && next.check === undefined))
	) {
		if (timed) {
			next.op = "set";
			delete next.event;
		}
	}
	if (next.op === "on" && next.event === undefined) {
		const f = next.filter ?? {};
		if (f.command !== undefined) next.event = "check.result";
		else if (f.agent !== undefined && f.ref === undefined && f.path === undefined) next.event = "agent.ended";
		else if (f.ref !== undefined && f.state !== undefined) next.event = "item.state";
	}
	if (next.op === "on" && next.event === "agent.ended" && (next.filter?.agent ?? "").trim() === "") {
		if (running.length === 1) next.filter = { ...next.filter, agent: running[0] };
		else
			throw new Error(
				`agent.ended needs filter.agent, the child's name${running.length ? ` (running: ${running.join(", ")})` : " (no child is running)"}. Example: { op: "on", event: "agent.ended", filter: { agent: ${JSON.stringify(running[0] ?? "a-1")} } }. A running child's report already notifies you.`,
			);
	}
	return { kind: "call", params: next as unknown as T };
}
