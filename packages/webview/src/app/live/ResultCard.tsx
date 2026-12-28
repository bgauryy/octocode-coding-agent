import { parseApplicationMessage, type ApplicationMessage } from "@octocodeai/octocode-contracts";
import { memo, useCallback } from "react";
import { clock, stamp } from "../model/format.ts";
import { ErrorBoundary } from "../ui/ErrorBoundary.tsx";
import { LongText } from "../ui/LongText.tsx";
import { Badge, type BadgeTone, cx } from "../ui/primitives.tsx";
import { StateMark } from "../ui/StateMark.tsx";
import { AssetExpansionButton, useAssetExpansion } from "./asset-expansion.tsx";
import { ContentBlocks, ToolContent } from "./ContentBlocks.tsx";
import { MAIL_MESSAGE_TYPE, mailViews } from "@octocodeai/octocode-contracts/team";
import { MailMessages } from "./MailMessages.tsx";
import { useItemTitles } from "./item-titles.ts";
import { JsonDetails } from "./ToolRawData.tsx";
import { activityCard, type FeedEvent, modelLabel, type Tone } from "./model.ts";
import { Elapsed, ThoughtFor } from "./RunIndicator.tsx";
import { useLive } from "./session.tsx";
import { SessionActivityContent } from "./SessionActivityContent.tsx";
import { replyUsageText } from "./usage-text.ts";
import { hashFor } from "../model/route.ts";

const BADGE_TONES: Record<Tone, BadgeTone> = {
	success: "success",
	danger: "danger",
	accent: "accent",
	warning: "warning",
	agent: "agent",
	neutral: "neutral",
};

/** Memoized on the event object; the interner keeps unchanged events identical, so only changed rows render. */
const ResultCardContent = memo(function ResultCardContent({
	event,
	compact,
	live,
	showModel = true,
}: {
	event: FeedEvent;
	compact?: boolean;
	live: boolean;
	showModel?: boolean;
}) {
	const { api } = useLive();
	const withTitles = useItemTitles();
	const loadAsset = useCallback(
		(id: string, signal?: AbortSignal) => {
			if (!event.sessionId) return Promise.reject(new Error("This content has no session reference."));
			return api.asset(event.sessionId, id, signal);
		},
		[api, event.sessionId],
	);
	const expansion = useAssetExpansion<ApplicationMessage>(event.message?.full, loadAsset, (value, previous) => {
		if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid full message content");
		if ("id" in value && value.id !== event.message?.id) throw new Error("Invalid full message content");
		const result = parseApplicationMessage({
			...(previous ?? event.message),
			...value,
			id: event.message?.id,
			role: event.message?.role,
			complete: event.message?.complete,
			...(event.message?.status === undefined ? {} : { status: event.message.status }),
			...(event.message?.display === undefined ? {} : { display: event.message.display }),
			full: "full" in value ? value.full : undefined,
		});
		if (!result) throw new Error("Invalid full message content");
		return result;
	});
	const message = expansion.value ?? event.message;
	const card = activityCard({ ...event, message });
	const streaming = live && card.status === "streaming" && !message?.complete;
	const hasThought = message?.content?.some((block) => block.type === "thinking");
	const recorded = !live && card.ui === "running";
	const mail = message?.customType === MAIL_MESSAGE_TYPE ? mailViews(message.details) : undefined;
	const usage = message?.usage && replyUsageText(message.usage);
	return (
		<article
			className={cx(
				"result-card",
				`tone-${card.tone}`,
				compact && "is-compact",
				streaming && "is-streaming",
				!live && "is-recorded",
			)}
		>
			<div className="result-meta">
				<Badge
					tone={BADGE_TONES[card.tone]}
					icon={!streaming && card.ui && <StateMark state={recorded ? "pending" : card.ui} size={12} />}
				>
					{card.label}
				</Badge>
				{recorded ? (
					<span className="muted">{card.status ? `Last reported: ${card.status}` : "Recorded progress"}</span>
				) : card.status === "running" && event.type.startsWith("tool.") ? (
					<span className="muted">
						<Elapsed since={event.at} prefix="running · " />
					</span>
				) : (
					!streaming && card.status && <span className="muted">{card.status}</span>
				)}
				{!hasThought && card.thoughtMs !== undefined && <ThoughtFor ms={card.thoughtMs} />}
				<time dateTime={new Date(event.at).toISOString()} title={stamp(event.at)}>
					{clock(event.at)}
				</time>
			</div>
			<h3>{card.title}</h3>
			{card.goal && <p className="muted">{card.goal}</p>}
			{event.type === "application.error" ? (
				<div role="alert">
					<LongText text={card.body} label="Error" plain />
				</div>
			) : event.activity ? (
				<SessionActivityContent activity={event.activity} text={card.body} loadAsset={loadAsset} />
			) : mail ? (
				<MailMessages mail={mail} />
			) : message?.content ? (
				<ContentBlocks
					content={message.content}
					streaming={streaming}
					tools={event.tools}
					loadAsset={loadAsset}
					decorate={message.role === "assistant" ? withTitles : undefined}
				/>
			) : event.tool ? (
				<ToolContent
					tool={event.tool}
					name={event.tool.toolName}
					toolCallId={event.tool.toolCallId}
					tools={event.tools}
					loadAsset={loadAsset}
				/>
			) : (
				card.body && <LongText text={card.body} label="output" plain={!card.markdown} />
			)}
			<AssetExpansionButton expansion={expansion} label="Load full message" />
			{message?.errorMessage && (
				<div role="alert">
					<LongText text={message.errorMessage} label="Error" plain />
					{message.errorKind === "credential" && (
						<a href={hashFor("settings", { section: "providers" })}>Fix the sign-in in Settings → Providers</a>
					)}
				</div>
			)}
			{message && (
				<div className="message-metadata">
					{showModel && message.model && <span>{modelLabel(message)}</span>}
					{message.durationMs !== undefined && <span>{Math.round(message.durationMs)} ms</span>}
					{message.stopReason && message.stopReason !== "stop" && <span>Finish: {message.stopReason}</span>}
					{usage && <span>Usage: {usage}</span>}
				</div>
			)}
			{message?.details !== undefined && <JsonDetails label="Details" value={message.details} />}
			{card.files.length > 0 && (
				<div className="result-files">
					<strong>Related files</strong>
					<ul>
						{card.files.map((file) => (
							<li key={file}>
								<code>{file}</code>
							</li>
						))}
					</ul>
				</div>
			)}
			{event.details !== undefined && !message && !event.tool && !event.activity && (
				<details className="result-details">
					<summary>Structured details</summary>
					<pre>{JSON.stringify(event.details, null, 2)}</pre>
				</details>
			)}
		</article>
	);
});

/** Each card renders inside its own error boundary, so one row that cannot render does not take down the feed. */
export const ResultCard = memo(function ResultCard({
	event,
	compact,
	live = false,
	showModel,
}: {
	event: FeedEvent;
	compact?: boolean;
	/** A fresh, updating feed can animate ongoing work. A history page only has the recorded event. */
	live?: boolean;
	/** False when the previous message in the feed came from the same model. Defaults to true. */
	showModel?: boolean;
}) {
	return (
		<ErrorBoundary label="This result">
			<ResultCardContent event={event} compact={compact} live={live} showModel={showModel} />
		</ErrorBoundary>
	);
});
