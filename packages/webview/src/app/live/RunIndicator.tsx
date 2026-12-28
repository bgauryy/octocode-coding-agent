import { useState } from "react";
import { useElapsed } from "../hooks.ts";
import { span } from "../model/format.ts";
import { SparkIcon } from "../ui/icons.tsx";
import { StateMark } from "../ui/StateMark.tsx";
import type { RunPhase } from "./model.ts";
import { jobWords } from "./phase-words.ts";
import { clockNow, useNow } from "./profiler/use-now.ts";

type ShownPhase = Exclude<RunPhase, { kind: "idle" }>;

function phaseLabel(phase: ShownPhase, now?: number): string {
	switch (phase.kind) {
		case "working":
			return "Working";
		case "thinking":
			return "Thinking";
		case "tool":
			return `Running ${phase.name}`;
		case "writing":
			return "Writing response";
		case "compacting":
			return "Compacting context";
		case "stalled":
			return phase.detail || "Model not answering";
		case "retrying": {
			const words = phase.detail || "Retrying request";
			const left = now === undefined || phase.until === undefined ? 0 : phase.until - now;
			return left > 0 ? `${words} in ${span(Math.ceil(left / 1000) * 1000)}` : words;
		}
		case "job":
			return jobWords(phase.phase, now);
		case "waiting":
			return `Waiting for you${phase.awaiting.id ? "" : " in the terminal"}${phase.awaiting.title ? `: ${phase.awaiting.title}` : ""}`;
	}
}

const COMPACTION_REASON = {
	manual: "Requested manually",
	threshold: "Context threshold reached",
	overflow: "Context window exceeded",
};

/** A cached phase retains its last observation. Its duration and countdown are only shown on a live connection. */
function RunLine({ phase, now, elapsed }: { phase: ShownPhase; now?: number; elapsed?: number }) {
	const stale = now === undefined;
	const waiting =
		phase.kind === "waiting" ||
		phase.kind === "stalled" ||
		(phase.kind === "job" && phase.phase.state !== "resuming") ||
		(phase.kind === "retrying" && phase.until !== undefined && now !== undefined && phase.until > now);
	const progress = phase.kind === "compacting" ? phase.progress : undefined;
	return (
		<div className={`run-indicator phase-${phase.kind}${stale ? " is-stale" : ""}`}>
			<span className="run-stage">
				{(stale || (phase.kind !== "thinking" && phase.kind !== "writing")) && (
					<StateMark state={stale ? "pending" : waiting ? "waiting" : "running"} />
				)}
				<output className="run-label" aria-atomic="true">
					{phaseLabel(phase, now)}
				</output>
			</span>
			{progress && (
				<span className="run-detail">
					{COMPACTION_REASON[progress.reason]}
					{progress.receivedChars !== undefined &&
						` · ${progress.receivedChars.toLocaleString()} summary characters received`}
				</span>
			)}
			<span className="run-meta">
				{stale && <span className="muted">last known</span>}
				{elapsed !== undefined && <span className="run-elapsed">{span(elapsed)}</span>}
			</span>
		</div>
	);
}

function TimedRun({ phase, startedAt }: { phase: ShownPhase; startedAt?: number }) {
	const [seen] = useState(clockNow);
	const now = useNow();
	const elapsed = phase.kind === "compacting" ? (phase.progress?.elapsedMs ?? now - seen) : now - (startedAt ?? seen);
	return <RunLine phase={phase} now={now} elapsed={Math.max(0, elapsed)} />;
}

/** Only a live, visible phase needs the shared clock. The session announcer handles start and finish. */
export function RunIndicator({
	phase,
	startedAt,
	stale = false,
}: {
	phase: RunPhase;
	startedAt?: number;
	stale?: boolean;
}) {
	if (phase.kind === "idle") return null;
	return stale ? <RunLine phase={phase} /> : <TimedRun phase={phase} startedAt={startedAt} />;
}

export function ThoughtFor({ ms }: { ms: number }) {
	return (
		<span className="thought-for">
			<SparkIcon size={12} />
			First response in {span(ms)}
		</span>
	);
}

/** A live-updating duration for something still running. */
export function Elapsed({ since, prefix = "" }: { since: number; prefix?: string }) {
	const elapsed = useElapsed(since, true);
	return (
		<span className="elapsed">
			{prefix}
			{span(elapsed)}
		</span>
	);
}
