import type { Fused } from "./fuse.ts";

/** Hits a page of a fused ranking shows. */
export const FUSED_PAGE = 20;

const PENDING =
	"Older transcript entries are still being indexed in the background; search again later for their hits.";

/**
 * One page of a fused ranking: its intro (on the first page), then the hits from `(page - 1) * FUSED_PAGE` on, each
 * headed `## <rank>. score <fused score> · <where it is from, why it matched>`, with the stores that also found it and
 * the near-duplicates it absorbed. Ranks continue across pages, so page 2 starts at 11.
 */
export function renderFused(
	hits: readonly Fused[],
	page: number,
	options: { intro?: readonly string[]; pending?: boolean; notes?: readonly string[] } = {},
): { text: string; page: number; pages: number } {
	const pages = Math.max(1, Math.ceil(hits.length / FUSED_PAGE));
	const shown = Math.min(Math.max(1, Math.floor(page)), pages);
	const start = (shown - 1) * FUSED_PAGE;
	const blocks = hits.slice(start, start + FUSED_PAGE).map((hit, at) => {
		const also = hit.stores.length > 1 ? ` · also in ${hit.stores.slice(1).join(", ")}` : "";
		const similar = hit.similar > 0 ? ` · +${hit.similar} similar` : "";
		const why = hit.candidate.why ? ` · ${hit.candidate.why}` : "";
		const id = hit.candidate.id && !hit.candidate.title.includes(hit.candidate.id) ? ` · ${hit.candidate.id}` : "";
		return [
			`## ${start + at + 1}. score ${hit.score.toFixed(4)} · ${hit.candidate.title}${id}${why}${also}${similar}`,
			...hit.candidate.lines,
		];
	});
	const head =
		shown === 1 ? [...(options.notes ?? []), ...(options.intro ?? []), ...(options.pending ? [PENDING] : [])] : [];
	return { text: [...head, ...blocks.flat()].join("\n"), page: shown, pages: hits.length === 0 ? 0 : pages };
}
