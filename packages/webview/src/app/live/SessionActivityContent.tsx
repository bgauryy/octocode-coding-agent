import { formatTurnFilesSummary, type ApplicationActivity } from "@octocodeai/octocode-contracts";
import { asRecord } from "@octocodeai/octocode-contracts/guards";
import { Button } from "../ui/primitives.tsx";
import { type AssetLoader, useAssetRead } from "./asset-expansion.tsx";
import { ExpandedText } from "./ContentBlocks.tsx";
import { JsonDetails } from "./ToolRawData.tsx";
import { windowTokens } from "./usage-text.ts";

/** Saved compactions carry the outcome directly. A live completion carries it under result. */
function CompactionDetail({ kind, data }: { kind: string; data: unknown }) {
	if (kind !== "compaction" && kind !== "compaction_end") return null;
	const result = asRecord(kind === "compaction_end" ? asRecord(data).result : data);
	const counts = [
		["Context before", result.tokensBefore],
		["Estimated after", result.estimatedTokensAfter],
	] as const;
	const entries = counts.flatMap(([label, tokens]) =>
		typeof tokens === "number" && Number.isFinite(tokens) && tokens >= 0
			? [
					<div key={label}>
						<dt>{label}</dt>
						<dd>{windowTokens(tokens)} tokens</dd>
					</div>,
				]
			: [],
	);
	return entries.length ? <dl className="session-activity-detail">{entries}</dl> : null;
}

/** A turn's file-touch rollup (`octocode-turn` `files`): one file by path, several by count; absent when none changed. */
export function turnFilesLabel(data: unknown): string | undefined {
	const root = asRecord(data);
	if (root.customType !== "octocode-turn") return undefined;
	return formatTurnFilesSummary(root.files);
}

/** Session notices share the same authenticated content reads as messages and tool results. */
export function SessionActivityContent({
	activity,
	text,
	loadAsset,
}: {
	activity: ApplicationActivity;
	text: string;
	loadAsset: AssetLoader;
}) {
	const { full } = activity;
	const json = full?.mimeType === "application/json";
	const read = useAssetRead<unknown>(json ? full : undefined, loadAsset);
	const current = read.loaded;
	const data = current ? current.value : activity.data;
	const touched = turnFilesLabel(data);
	return (
		<>
			<ExpandedText text={text} full={activity.fullText ?? (json ? undefined : full)} loadAsset={loadAsset} plain />
			{touched && (
				<p className="turn-files">
					<span>{touched}</span> · <span className="muted">/rewind</span>
				</p>
			)}
			<CompactionDetail kind={activity.kind} data={data} />
			{data !== undefined && <JsonDetails label="Details" value={data} />}
			{json && full && !current && (
				<Button
					size="sm"
					loading={read.loading}
					onClick={() =>
						read.run(async (asset, signal) => JSON.parse(await (await loadAsset(asset.id, signal)).text()))
					}
				>
					Load full details
				</Button>
			)}
			{read.error && <p role="alert">{read.error}</p>}
		</>
	);
}
