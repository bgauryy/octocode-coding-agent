import { isReadOnlyToolDisplayKind, parseApplicationTool, resultPurposeData } from "@octocodeai/octocode-contracts";
import type { ApplicationAsset, ApplicationContentBlock, ApplicationTool } from "@octocodeai/octocode-contracts";
import { memo, useState } from "react";
import { toolState } from "@octocodeai/octocode-projections";
import { TextFold } from "../ui/LongText.tsx";
import { StateMark } from "../ui/StateMark.tsx";
import { type AssetLoader, AssetExpansionButton, useAssetExpansion, useAssetRead } from "./asset-expansion.tsx";
import { AssetPreview, Citations, Resource } from "./ContentAssets.tsx";
import { Markdown } from "./Markdown.tsx";
import { ToolDisplayView } from "./ToolDisplayView.tsx";
import { RawToolData, ToolReason } from "./ToolRawData.tsx";
import { ToolProgress } from "./ToolProgress.tsx";
import { ToolPurposes } from "./ToolPurposes.tsx";

interface ContentProps {
	content: readonly ApplicationContentBlock[];
	tools?: readonly ApplicationTool[];
	loadAsset: AssetLoader;
	plain?: boolean;
	streaming?: boolean;
	/** Rewrites a text block's Markdown for display (backlog IDs with titles); the content itself is unchanged. */
	decorate?: (markdown: string) => string;
	ancestors?: readonly string[];
	/** How long the run thought; labels a settled reasoning block. */
	thoughtMs?: number;
}

/** Ordered shared blocks, with a visible fallback for every supported content kind. */
export const ContentBlocks = memo(function ContentBlocks({
	content,
	tools = [],
	loadAsset,
	plain,
	streaming,
	decorate,
	ancestors = [],
	thoughtMs,
}: ContentProps) {
	const active = streaming ? content.at(-1) : undefined;
	const thinkingCount = content.filter((block) => block.type === "thinking").length;
	const singleThoughtMs = thinkingCount === 1 ? thoughtMs : undefined;
	return (
		<div className="content-blocks">
			{content.map((block) => {
				switch (block.type) {
					case "text":
						return (
							<div key={block.id} className={block === active ? "streaming-text" : undefined}>
								<ExpandedText
									text={block.text}
									full={block.full}
									loadAsset={loadAsset}
									plain={plain}
									streaming={block === active}
									decorate={decorate}
								/>
								<Citations annotations={block.annotations} />
							</div>
						);
					case "thinking":
						if (block.redacted || !block.text.trim()) return null;
						return (
							<ReasoningBlock
								key={block.id}
								block={block}
								streaming={block === active}
								thoughtMs={singleThoughtMs}
								loadAsset={loadAsset}
							/>
						);
					case "image":
						return <AssetPreview key={block.id} asset={block.asset} loadAsset={loadAsset} image />;
					case "media":
						return block.asset ? (
							<AssetPreview key={block.id} asset={block.asset} loadAsset={loadAsset} />
						) : (
							<Resource key={block.id} uri={block.uri} name={block.name ?? block.mimeType} />
						);
					case "resource":
						return (
							<div key={block.id} className="resource-block">
								<Resource uri={block.uri} name={block.name ?? block.uri} />
								{(block.text || block.full) && (
									<ExpandedText text={block.text ?? ""} full={block.full} loadAsset={loadAsset} plain />
								)}
							</div>
						);
					case "toolCall":
						return (
							<ToolContent
								key={block.id}
								tool={tools.find((tool) => tool.toolCallId === block.toolCallId)}
								name={block.name}
								args={block.arguments}
								toolCallId={block.toolCallId}
								tools={tools}
								loadAsset={loadAsset}
								ancestors={ancestors}
							/>
						);
					case "unsupported":
						return (
							<div key={block.id} className="unsupported-block">
								<p className="muted">Content type: {block.providerType}</p>
								<ExpandedText
									text={block.text || "This content has no preview."}
									full={block.full}
									loadAsset={loadAsset}
									plain
								/>
							</div>
						);
				}
			})}
		</div>
	);
});

/** Keep the last visible lines without splitting a surrogate pair. */
function summaryTail(text: string) {
	const tail = text.trimEnd().slice(-600);
	return tail.charCodeAt(0) >= 0xdc00 && tail.charCodeAt(0) <= 0xdfff ? tail.slice(1) : tail;
}

/**
 * Open with a capped tail preview while the model thinks; folded once it settles, unless the reader opened it.
 * The reader's own toggle wins over both.
 */
function ReasoningBlock({
	block,
	streaming,
	thoughtMs,
	loadAsset,
}: {
	block: Extract<ApplicationContentBlock, { type: "thinking" }>;
	streaming: boolean;
	thoughtMs?: number;
	loadAsset: AssetLoader;
}) {
	const [toggled, setToggled] = useState<boolean>();
	const open = toggled ?? streaming;
	const label = streaming
		? "Thinking…"
		: thoughtMs !== undefined && thoughtMs >= 1000
			? `Thought for ${Math.round(thoughtMs / 1000)}s`
			: "Thought";
	return (
		<details
			className={streaming ? "reasoning-block is-streaming" : "reasoning-block"}
			open={open}
			onToggle={(event) => {
				const now = event.currentTarget.open;
				if (now !== open) setToggled(now);
			}}
		>
			<summary>{label}</summary>
			{streaming && toggled === undefined ? (
				<pre className="reasoning-preview">
					<span>{summaryTail(block.text)}</span>
				</pre>
			) : open || !streaming ? (
				<ExpandedText text={block.text} full={block.full} loadAsset={loadAsset} streaming={streaming} />
			) : null}
		</details>
	);
}

export function ExpandedText({
	text,
	full,
	loadAsset,
	plain,
	streaming,
	decorate,
}: {
	text: string;
	full?: ApplicationAsset;
	loadAsset: AssetLoader;
	plain?: boolean;
	streaming?: boolean;
	decorate?: (markdown: string) => string;
}) {
	const read = useAssetRead<string>(full, loadAsset);
	const value = read.loaded?.value ?? text;
	const body = plain ? <pre className="text output">{value}</pre> : <Markdown text={value} decorate={decorate} />;
	return (
		<>
			{value &&
				(streaming ? (
					body
				) : (
					<TextFold
						key={read.loaded?.key ?? "preview"}
						text={value}
						label={plain ? "Output" : "Message"}
						initiallyOpen={!!read.loaded}
					>
						{body}
					</TextFold>
				))}
			<AssetExpansionButton
				label="Load full content"
				expansion={{
					available: !!full,
					value: read.loaded?.value,
					loading: read.loading,
					error: read.error,
					load: () => read.run(async (asset, signal) => (await loadAsset(asset.id, signal)).text()),
				}}
			/>
		</>
	);
}

/** A finished read, search or fetch with nothing to act on: its headline says it all, the plumbing folds. */
function isCompactRead(tool: ApplicationTool | undefined): boolean {
	const display = tool?.display;
	if (!tool || !isReadOnlyToolDisplayKind(display?.kind)) return false;
	if (tool.status !== "completed" || tool.notRun) return false;
	if (display.state && display.state !== "done") return false;
	return !display.blocks.some((block) => block.type === "diff" || block.type === "render");
}

export function ToolContent({
	tool: source,
	name,
	args,
	toolCallId,
	tools = [],
	loadAsset,
	ancestors = [],
}: {
	tool?: ApplicationTool;
	name: string;
	args?: unknown;
	toolCallId: string;
	tools?: readonly ApplicationTool[];
	loadAsset: AssetLoader;
	ancestors?: readonly string[];
}) {
	const expansion = useAssetExpansion<ApplicationTool>(source?.full, loadAsset, (value, previous) => {
		if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid full tool content");
		if ("toolCallId" in value && value.toolCallId !== toolCallId) throw new Error("Invalid full tool content");
		const result = parseApplicationTool({
			...(previous ?? source),
			...value,
			toolCallId,
			toolName: source?.toolName ?? name,
			status: source?.status,
			...(source?.arguments === undefined ? {} : { arguments: source.arguments }),
			full: "full" in value ? value.full : undefined,
		});
		if (!result) throw new Error("Invalid full tool content");
		return result;
	});
	const tool = expansion.value ?? source;
	if (ancestors.includes(toolCallId)) return <p className="muted">Nested tool reference: {name}</p>;
	const path = [...ancestors, toolCallId];
	const nested = tools.filter((item) => item.parentToolCallId === toolCallId);
	// The host decides the reason line and how the call reads, the same for every surface.
	const display = tool?.display;
	const compactRead = isCompactRead(tool);
	const reason = display?.reason ?? "";
	const media = tool?.content?.filter((block) => block.type !== "text" && block.type !== "thinking");
	return (
		<section
			className={`content-tool${tool?.status === "failed" && !tool.notRun ? " is-failed" : ""}`}
			aria-label={`Tool ${name}`}
		>
			<header>
				<strong>
					{display?.title ?? name}
					{display?.summary && <span className="tool-summary">({display.summary})</span>}
				</strong>
				<span>
					<StateMark state={toolState(tool)} size={12} /> {tool?.notRun ? "not run" : (tool?.status ?? "Preparing")}
					{display?.meta?.length ? ` · ${display.meta.join(" · ")}` : ""}
					{tool?.durationMs === undefined ? "" : ` · ${Math.round(tool.durationMs)} ms`}
				</span>
			</header>
			<ToolReason reason={reason} />
			{tool?.status === "running" && tool.progress && <ToolProgress progress={tool.progress} />}
			{display ? (
				<>
					<ToolDisplayView display={display} collapseBlocks={compactRead} />
					{media?.length ? (
						<ContentBlocks content={media} tools={tools} loadAsset={loadAsset} ancestors={path} />
					) : null}
				</>
			) : tool?.content ? (
				<ContentBlocks
					content={tool.content}
					tools={tools}
					loadAsset={loadAsset}
					plain={name !== "agent"}
					ancestors={path}
				/>
			) : (
				tool?.text && <ExpandedText text={tool.text} loadAsset={loadAsset} plain />
			)}
			<ToolPurposes structuredContent={resultPurposeData(tool)} shown={reason} />
			{compactRead ? (
				<details className="result-details raw-collapsed">
					<summary>Details</summary>
					<RawToolData tool={tool} args={args} />
				</details>
			) : (
				<RawToolData tool={tool} args={args} />
			)}
			<AssetExpansionButton expansion={expansion} label="Load full tool result" />
			{nested.map((child) => (
				<ToolContent
					key={child.toolCallId}
					tool={child}
					name={child.toolName}
					toolCallId={child.toolCallId}
					tools={tools}
					loadAsset={loadAsset}
					ancestors={path}
				/>
			))}
		</section>
	);
}
