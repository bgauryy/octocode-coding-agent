import { useMemo, useState } from "react";
import type { FileDiff } from "./model.ts";

/** Initial row budget per file diff so multi-thousand-line patches never freeze the DOM. */
export const DIFF_MAX_ROWS = 2_000;

function diffLines(diff: string) {
	let inHunk = false;
	let added = 0;
	let removed = 0;
	const lines = diff
		.replace(/\n$/, "")
		.split("\n")
		.map((line) => {
			let className = "diff-context";
			if (line.startsWith("@@")) {
				inHunk = true;
				className = "diff-hunk";
			} else if (line.startsWith("diff --git ")) {
				inHunk = false;
				className = "diff-meta";
			} else if (!inHunk && (line.startsWith("+++") || line.startsWith("---"))) className = "diff-meta";
			else if (line.startsWith("+")) {
				className = "diff-add";
				added += 1;
			} else if (line.startsWith("-")) {
				className = "diff-del";
				removed += 1;
			}
			return { line, className };
		});
	return { lines, added, removed };
}

function DiffFileCard({ file }: { file: FileDiff }) {
	const [expanded, setExpanded] = useState(false);
	const { lines, added, removed } = useMemo(() => diffLines(file.diff), [file.diff]);
	const capped = lines.length > DIFF_MAX_ROWS;
	const shown = !capped || expanded ? lines : lines.slice(0, DIFF_MAX_ROWS);
	return (
		<figure className="diff-file" aria-label={`${file.path}: ${added} added, ${removed} removed`}>
			<figcaption className="diff-header">
				<code>{file.path}</code>
				<span className="muted">{file.type}</span>
				<span className="diff-stat">
					<span className="diff-add-count">+{added}</span> <span className="diff-del-count">−{removed}</span>
				</span>
			</figcaption>
			<pre className="diff-body">
				{shown.map(({ line, className }, index) => (
					// oxlint-disable-next-line react/no-array-index-key -- diff lines are positional and never reorder.
					<span key={index} className={className}>
						{line}
					</span>
				))}
			</pre>
			{capped && (
				<button type="button" className="link-button" onClick={() => setExpanded((value) => !value)}>
					{expanded ? `Show first ${DIFF_MAX_ROWS} lines` : `Show all ${lines.length} lines`}
				</button>
			)}
		</figure>
	);
}

/** Unified diffs from file edits, one block per file, with added and removed line counts in the header. */
export function DiffView({ diffs }: { diffs: readonly FileDiff[] }) {
	return (
		<div className="diff-view">
			{diffs.map((file, fileIndex) => (
				// oxlint-disable-next-line react/no-array-index-key -- ordered tool outcomes may edit the same path more than once.
				<DiffFileCard key={`${file.path}:${fileIndex}`} file={file} />
			))}
		</div>
	);
}
