import type { ApplicationAsset, ContentAnnotation } from "@octocodeai/octocode-contracts";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { useEffect, useState } from "react";
import { safeWebLink } from "../../link.ts";
import type { AssetLoader } from "./asset-expansion.tsx";

const citationKey = (a: ContentAnnotation): string =>
	`${a.url ?? ""}\0${a.fileId ?? ""}\0${a.title ?? ""}\0${a.startPage ?? ""}\0${a.text ?? ""}`;

export function Citations({ annotations }: { annotations?: readonly ContentAnnotation[] }) {
	if (!annotations?.length) return null;
	return (
		<ol className="content-citations" aria-label="Sources">
			{[...new Map(annotations.map((annotation) => [citationKey(annotation), annotation])).entries()].map(
				([key, annotation], index) => {
					const label =
						annotation.title ?? annotation.text ?? annotation.url ?? annotation.fileId ?? `Source ${index + 1}`;
					const href = annotation.url && safeWebLink(annotation.url);
					return (
						<li key={key}>
							{href ? (
								<a href={href} target="_blank" rel="noopener noreferrer">
									{label}
								</a>
							) : (
								label
							)}
							{annotation.startPage !== undefined && <span> · page {annotation.startPage}</span>}
						</li>
					);
				},
			)}
		</ol>
	);
}

export function Resource({ uri, name }: { uri?: string; name: string }) {
	const href = uri && safeWebLink(uri);
	return (
		<p className="resource-reference">
			{href ? (
				<a href={href} target="_blank" rel="noopener noreferrer">
					{name}
				</a>
			) : (
				<span>
					{name}
					{uri && uri !== name ? ` (${uri})` : ""}
				</span>
			)}
		</p>
	);
}

const PREVIEW_IMAGE = /^image\/(png|jpeg|gif|webp|avif)$/;
/** Types the page previews; a browser shows them as media, never as a document. */
const previewable = (mimeType: string) =>
	PREVIEW_IMAGE.test(mimeType) || mimeType.startsWith("audio/") || mimeType.startsWith("video/");

/**
 * Never embed provider URLs; authenticated session bytes become short-lived local object URLs. An object URL has the
 * page's origin, so any other type (HTML, SVG, XML) is downloaded as opaque bytes: a download link opened in a tab
 * must not run the asset's script with the page's origin and storage.
 */
export function AssetPreview({
	asset,
	loadAsset,
	image,
}: {
	asset: ApplicationAsset;
	loadAsset: AssetLoader;
	image?: boolean;
}) {
	const assetKey = `${asset.id}:${asset.revision ?? ""}`;
	const [state, setState] = useState<{ id: string; url?: string; error?: string }>();
	const [failedPreview, setFailedPreview] = useState<string>();
	const previewFailed = failedPreview === assetKey;
	useEffect(() => {
		const controller = new AbortController();
		let url: string | undefined;
		void loadAsset(asset.id, controller.signal)
			.then(
				(blob) => {
					if (controller.signal.aborted) return;
					url = URL.createObjectURL(
						previewable(asset.mimeType) ? blob : new Blob([blob], { type: "application/octet-stream" }),
					);
					setState({ id: assetKey, url });
				},
				(cause: unknown) => {
					if (!controller.signal.aborted) setState({ id: assetKey, error: errorMessage(cause) });
				},
			)
			.catch((cause: unknown) => {
				if (!controller.signal.aborted) setState({ id: assetKey, error: errorMessage(cause) });
			});
		return () => {
			controller.abort();
			if (url) URL.revokeObjectURL(url);
		};
	}, [asset.id, asset.mimeType, assetKey, loadAsset]);
	const current = state?.id === assetKey ? state : undefined;
	const url = current?.url;
	const label = asset.name ?? (image ? "Image attachment" : asset.mimeType);
	const imageMime = PREVIEW_IMAGE.test(asset.mimeType);
	return (
		<figure className="content-asset">
			{!current && <p className="muted">Loading {label}…</p>}
			{current?.error && (
				<p role="alert">
					{label}: {current.error}
				</p>
			)}
			{url &&
				!previewFailed &&
				(imageMime ? (
					<img src={url} alt={label} loading="lazy" onError={() => setFailedPreview(assetKey)} />
				) : asset.mimeType.startsWith("audio/") ? (
					// oxlint-disable-next-line jsx-a11y/media-has-caption -- Provider audio assets may have no caption track; the original remains downloadable.
					<audio src={url} controls preload="metadata" onError={() => setFailedPreview(assetKey)} />
				) : asset.mimeType.startsWith("video/") ? (
					// oxlint-disable-next-line jsx-a11y/media-has-caption -- Provider video assets may have no caption track; the original remains downloadable.
					<video src={url} controls preload="metadata" onError={() => setFailedPreview(assetKey)} />
				) : null)}
			{previewFailed && <p className="muted">Preview unavailable. Download the attachment to view it.</p>}
			<figcaption>
				{url ? (
					<a href={url} download={asset.name ?? "attachment"}>
						Download {label}
					</a>
				) : (
					label
				)}{" "}
				· {asset.mimeType} · {asset.size.toLocaleString()} bytes
			</figcaption>
		</figure>
	);
}
