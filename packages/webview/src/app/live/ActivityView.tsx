import { memo, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { useFollowLatest } from "../hooks.ts";
import { type ActivityFilter, selectEvents } from "../../state.ts";
import type { ViewProps } from "../extension.ts";
import { plural } from "../model/format.ts";
import { SegmentedControl } from "../ui/fields.tsx";
import { AlertIcon, ArrowDownIcon, FeedIcon, PauseIcon, PlayIcon, PulseIcon, TerminalIcon } from "../ui/icons.tsx";
import { Button, cx, EmptyState } from "../ui/primitives.tsx";
import { StateMark } from "../ui/StateMark.tsx";
import { isPendingApplicationPhase, type UiState } from "@octocodeai/octocode-contracts";
import {
	type ConnectionTone,
	EVENT_LIMIT,
	type FeedEntry,
	type FeedEvent,
	groupFeed,
	modelChanges,
	runPhase,
	settleToolStarts,
	terminalEntries,
} from "./model.ts";
import { RunIndicator } from "./RunIndicator.tsx";
import { HistoryPanel } from "./HistoryPanel.tsx";
import { ResultCard } from "./ResultCard.tsx";
import { SessionComposer } from "./SessionComposer.tsx";
import { SessionUnavailable } from "./SessionUnavailable.tsx";
import { useLive } from "./session.tsx";
import { TerminalTranscript } from "./TerminalView.tsx";

const FILTERS: readonly { value: ActivityFilter; label: string }[] = [
	{ value: "all", label: "All activity" },
	{ value: "results", label: "Results" },
	{ value: "tools", label: "Tools & skills" },
	{ value: "agents", label: "Agents" },
	{ value: "attention", label: "Needs attention" },
];
const LAYOUTS = [
	{ value: "feed", label: "Feed", icon: <FeedIcon /> },
	{ value: "terminal", label: "Terminal", icon: <TerminalIcon /> },
] as const;

export function ActivityView({ index, params, setParams }: ViewProps) {
	const { workspace, session } = useLive();
	const tone = useStore(session, (state) => state.status.tone);
	const working = useStore(session, ({ application }) =>
		Boolean(application?.streaming || (application?.phase && isPendingApplicationPhase(application.phase))),
	);
	const available = useStore(workspace, (state) => state.snapshot !== null);
	const { filter, paused, displayedEvents } = useStore(
		workspace,
		useShallow((state) => ({ filter: state.filter, paused: state.paused, displayedEvents: state.displayedEvents })),
	);
	const layout = params.mode === "terminal" ? "terminal" : "feed";
	const liveProgress = working && tone === "live" && !paused;
	// A new request can start while a previous card is still in the feed. Only
	// the current assistant tail may own a live summary or text cursor.
	const liveReply = useStore(session, ({ application }) => {
		if (!application?.streaming) return undefined;
		const last = application.messages.at(-1);
		if (last?.role !== "assistant" || last.complete) return undefined;
		const phase = runPhase(application).kind;
		return phase === "thinking" || phase === "writing" || phase === "working" ? last.id : undefined;
	});
	const events = useMemo(() => selectEvents({ filter, displayedEvents }), [filter, displayedEvents]);
	const feed = useMemo(() => groupFeed(events, filter === "tools"), [events, filter]);
	const modelShown = useMemo(() => modelChanges(events), [events]);
	const newest = feed.at(-1);
	const { unseen, updated, jump } = useFollowLatest(
		feed,
		newest && (newest.kind === "tools" ? `tools:${newest.id}` : String(newest.event.id)),
		events.length,
		available && layout === "feed",
	);
	const settledEvents = useMemo(
		() => (layout === "terminal" ? settleToolStarts(displayedEvents) : []),
		[layout, displayedEvents],
	);
	const commands = useMemo(
		() => (layout === "terminal" ? terminalEntries(settledEvents) : []),
		[layout, settledEvents],
	);
	const ongoing = index.items.filter((it) => it.state === "ongoing").length;

	if (!available)
		return (
			<div className="view activity-view">
				<SessionUnavailable hint="Open /web from a running Octocode session to message that agent." />
			</div>
		);
	return (
		<div className="view activity-view">
			<div className="view-heading">
				<h2>Activity</h2>
				<div className="view-actions">
					<SegmentedControl
						label="Activity layout"
						idPrefix="activity-layout"
						options={LAYOUTS}
						value={layout}
						onChange={(value) => setParams(value === "terminal" ? { mode: "terminal" } : {})}
					/>
					<Button
						id="pause-activity"
						icon={paused ? <PlayIcon /> : <PauseIcon />}
						aria-pressed={paused}
						onClick={() => workspace.getState().setPaused(!paused)}
					>
						{paused ? "Resume live updates" : "Pause feed"}
					</Button>
				</div>
			</div>
			<Overview ongoing={ongoing} />
			<SessionComposer />
			<LiveRun paused={paused} />
			{layout === "terminal" ? (
				<TerminalTranscript entries={commands} live={liveProgress} />
			) : (
				<>
					<div className="feed-controls">
						<SegmentedControl
							label="Filter activity"
							idPrefix="activity-filter"
							options={FILTERS}
							value={filter}
							onChange={(value) => workspace.getState().setFilter(value)}
						/>
						<p className="muted feed-status" title={`The latest ${EVENT_LIMIT} events are retained.`}>
							{tone === "error" ? (
								<AlertIcon size={12} />
							) : (
								<span className={cx("live-dot", (paused || tone !== "live") && "is-paused")} aria-hidden="true" />
							)}
							{feedStatus(paused, tone)} · {plural(events.length, "event")}
						</p>
					</div>
					<HistoryPanel />
					{feed.length ? (
						<ol className="activity-feed" role="log" aria-label="Activity feed" aria-live="off">
							{feed.map((entry, position) => (
								<LazyItem
									key={entry.kind === "tools" ? `tools:${entry.id}` : entry.event.id}
									eager={position >= feed.length - EAGER_TAIL}
								>
									{entry.kind === "tools" ? (
										<ToolGroup entry={entry} live={liveProgress} />
									) : (
										<ResultCard
											event={entry.event}
											live={
												liveProgress &&
												(entry.event.type !== "message" || (entry.event as FeedEvent).message?.id === liveReply)
											}
											showModel={modelShown.has(entry.event.id)}
										/>
									)}
								</LazyItem>
							))}
						</ol>
					) : (
						<EmptyState
							icon={<PulseIcon size={20} />}
							title={filter === "all" ? "No activity yet" : "No activity matches this filter"}
						>
							{filter === "all" ? "Agent results will appear here." : "Choose “All activity” to see everything."}
						</EmptyState>
					)}
					{(unseen > 0 || updated) && (
						<Button size="sm" variant="primary" className="feed-jump" icon={<ArrowDownIcon />} onClick={jump}>
							{unseen > 0 ? `${unseen} new` : "Jump to latest"}
						</Button>
					)}
				</>
			)}
		</div>
	);
}

/** The newest feed entries always render, so following the latest never waits on an observer. */
const EAGER_TAIL = 20;

/**
 * A feed row whose body mounts when it first nears the viewport and stays mounted after. Without IntersectionObserver
 * (SSR, jsdom) the body renders immediately.
 */
function LazyItem({ eager, children }: { eager: boolean; children: ReactNode }) {
	const ref = useRef<HTMLLIElement>(null);
	const supported = typeof IntersectionObserver !== "undefined";
	const [seen, setSeen] = useState(!supported);
	const [height, setHeight] = useState<number>();
	const shown = eager || seen;
	useEffect(() => {
		const node = ref.current;
		if (shown || !node) return;
		const observer = new IntersectionObserver(
			(entries) => {
				if (entries.some((entry) => entry.isIntersecting)) setSeen(true);
			},
			{ rootMargin: "600px 0px" },
		);
		observer.observe(node);
		return () => observer.disconnect();
	}, [shown]);
	useEffect(() => {
		if (shown && ref.current) setHeight(ref.current.offsetHeight);
	}, [shown]);
	return (
		<li ref={ref} style={shown ? undefined : { minHeight: height ?? 72 }}>
			{shown ? children : null}
		</li>
	);
}

/** The current run's phase and elapsed time; renders nothing while the session is idle. */
export function LiveRun({ paused = false }: { paused?: boolean } = {}) {
	const session = useLive().session;
	// The phase, not the snapshot: a streamed delta replaces the snapshot but rarely changes what this line shows.
	const phase = useStore(
		session,
		useShallow((state) => runPhase(state.application)),
	);
	const { jobStartedAt, run, tone } = useStore(
		session,
		useShallow((state) => ({
			jobStartedAt: state.application?.jobStartedAt,
			run: state.run,
			tone: state.status.tone,
		})),
	);
	return (
		<RunIndicator
			key={run ? "run" : phase.kind}
			phase={phase}
			startedAt={phase.kind === "job" ? jobStartedAt : run?.startedAt}
			stale={paused || tone !== "live"}
		/>
	);
}

/** The feed's own status follows the connection: cached events are never labelled live. */
function feedStatus(paused: boolean, tone: ConnectionTone): string {
	if (tone === "error") return "Disconnected · showing cached feed";
	if (tone === "connecting") return "Reconnecting · showing cached feed";
	return paused ? "Paused" : "Live";
}

function Overview({ ongoing }: { ongoing: number }) {
	const { working, pending } = useStore(
		useLive().workspace,
		useShallow((state) => ({
			working: state.snapshot?.agents.filter((agent) => agent.status === "working").length ?? 0,
			pending: state.snapshot?.receipts.filter((receipt) => receipt.status === "pending").length ?? 0,
		})),
	);
	return (
		<section className="overview" aria-label="Session overview">
			<a href="#profiler?panel=overview" className="metric">
				<strong>{working}</strong>
				<span>Agents working</span>
			</a>
			<div className="metric">
				<strong>{pending}</strong>
				<span>Requests pending</span>
			</div>
			<a href="#board" className="metric">
				<strong>{ongoing}</strong>
				<span>Items in progress</span>
			</a>
		</section>
	);
}

/** Two or more consecutive tool calls read as one step; a group with a failure opens so the error is visible. */
const ToolGroup = memo(function ToolGroup({
	entry,
	live,
}: {
	entry: Extract<FeedEntry, { kind: "tools" }>;
	live: boolean;
}) {
	const [toggled, setToggled] = useState<boolean>();
	const { total, running, failed, done, notRun, batchKind } = entry.summary;
	if (batchKind === "explore") return <ExploreGroup entry={entry} live={live} />;
	const open = toggled ?? failed > 0;
	const mark: UiState = running ? "running" : failed ? "failed" : notRun === total ? "stopped" : "done";
	return (
		<details
			className={cx("tool-group", failed > 0 && "has-failure")}
			open={open}
			onToggle={(event) => {
				const now = event.currentTarget.open;
				if (now !== open) setToggled(now);
			}}
		>
			<summary>
				<StateMark state={!live && mark === "running" ? "pending" : mark} />
				<span className="tool-group-title">{plural(total, "tool call")}</span>
				<span className="muted">
					{running
						? `${live ? "Running" : "Last reported"} · ${done}/${total} done${failed ? ` · ${failed} failed` : ""}`
						: failed || notRun
							? [
									failed ? `${failed} failed` : "",
									`${done - failed - notRun} succeeded`,
									notRun ? `${notRun} not run` : "",
								]
									.filter(Boolean)
									.join(" · ")
							: `${done} done`}
				</span>
			</summary>
			<ol className="tool-group-list">
				{entry.events.map((event) => (
					<li key={event.id}>
						<ResultCard event={event} compact live={live} />
					</li>
				))}
			</ol>
		</details>
	);
});

const exploreDuration = (ms: number) => (ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`);

/** Parallel reads, searches and fetches as one line; open while any call runs, compact rows once they settle. */
export function ExploreGroup({ entry, live }: { entry: Extract<FeedEntry, { kind: "tools" }>; live: boolean }) {
	const [toggled, setToggled] = useState<boolean>();
	const { total, running, durationMs } = entry.summary;
	const open = toggled ?? running > 0;
	const durationText = durationMs === undefined ? "" : exploreDuration(durationMs);
	return (
		<details
			className="tool-group explore-group"
			open={open}
			onToggle={(event) => {
				const now = event.currentTarget.open;
				if (now !== open) setToggled(now);
			}}
		>
			<summary>
				<StateMark state={running ? (live ? "running" : "pending") : "done"} />
				<span className="tool-group-title">{`Explored ${total} calls${durationText ? ` · ${durationText}` : ""}`}</span>
			</summary>
			<ol className="tool-group-list explore-list">
				{entry.events.map((event) => (
					<li key={event.id}>
						<ResultCard event={event} compact live={live} />
					</li>
				))}
			</ol>
		</details>
	);
}
