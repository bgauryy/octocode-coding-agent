import type { MarkdownTransformContext, MarkdownTransformer } from "../../../core/features/types.ts";
import { sanitizeTerminalText } from "@octocodeai/octocode-common/sanitize";
import type { ResumableTransform } from "@octocodeai/octocode-tui";

/** Built-in transformers marked by `trustedMarkdownTransformer`. */
const trustedTransformers = new WeakSet<MarkdownTransformer>();

/**
 * Marks a built-in transformer as trusted: it runs after every other transformer and after the final sanitize, so the
 * terminal styling it adds reaches the screen. Its output must be built only from the Markdown it is given (already
 * sanitized) and its own styling. Feature transformers are never marked: their output is sanitized.
 */
export function trustedMarkdownTransformer(transformer: MarkdownTransformer): MarkdownTransformer {
	trustedTransformers.add(transformer);
	return transformer;
}

/**
 * A transformer's form for a reply that is still streaming: `commit` is given the reply's finished lines in order
 * (each chunk ends at a line break) and keeps what they set (an open code fence, the IDs already titled); `peek` maps
 * the unfinished last line with that and keeps nothing. Together they return what the transformer returns for the
 * whole text, line break for line break.
 */
export interface StreamingMarkdownTransform {
	commit(lines: string, context: MarkdownTransformContext): string;
	peek(line: string, context: MarkdownTransformContext): string;
}

/** The streaming forms registered by `streamingMarkdownTransformer`. */
const streamingForms = new WeakMap<MarkdownTransformer, () => StreamingMarkdownTransform>();

/**
 * Gives `transformer` a streaming form (`start` makes one for a reply read from its first line), so a streaming reply
 * maps only the lines added since the last frame. A transformer without one is run on the whole reply every frame.
 */
export function streamingMarkdownTransformer(
	transformer: MarkdownTransformer,
	start: () => StreamingMarkdownTransform,
): MarkdownTransformer {
	streamingForms.set(transformer, start);
	return transformer;
}

/** The streaming form of a transformer that returns its input while a reply streams (it waits for the final reply). */
export const unchangedWhileStreaming = (): StreamingMarkdownTransform => ({
	commit: (lines) => lines,
	peek: (line) => line,
});

/**
 * The transform of a streaming reply that maps only what was added since the last frame, as `createMarkdownTransform`
 * maps the whole reply; undefined when a transformer has no streaming form (`streamingMarkdownTransformer`).
 */
export function createStreamingMarkdownTransform(
	messageType: MarkdownTransformContext["messageType"],
	transformers: readonly MarkdownTransformer[],
): ResumableTransform | undefined {
	const starts = transformers.map((transformer) => streamingForms.get(transformer));
	if (starts.some((start) => start === undefined)) return undefined;
	return {
		start() {
			const forms = new Map(transformers.map((transformer, index) => [transformer, starts[index]!()]));
			const map = (text: string, availableWidth: number, part: "commit" | "peek") =>
				applyMarkdownTransformers(
					text,
					{ messageType, isStreaming: true, availableWidth },
					transformers,
					(transformer, markdown, context) => forms.get(transformer)![part](markdown, context),
				);
			return {
				commit: (lines, availableWidth) => map(lines, availableWidth, "commit"),
				peek: (line, availableWidth) => map(line, availableWidth, "peek"),
			};
		},
	};
}

export function createMarkdownTransform(
	messageType: MarkdownTransformContext["messageType"],
	isStreaming: boolean,
	transformers: readonly MarkdownTransformer[],
): (markdown: string, availableWidth: number) => string {
	return (markdown, availableWidth) =>
		applyMarkdownTransformers(markdown, { messageType, isStreaming, availableWidth }, transformers);
}

/** Runs one transformer on Markdown: the transformer itself, or its streaming form. */
type RunTransformer = (transformer: MarkdownTransformer, markdown: string, context: MarkdownTransformContext) => string;

const runWhole: RunTransformer = (transformer, markdown, context) => transformer(markdown, context);

function runTransformers(
	markdown: string,
	context: MarkdownTransformContext,
	transformers: readonly MarkdownTransformer[],
	trusted: boolean,
	run: RunTransformer,
): string {
	let transformedMarkdown = markdown;
	for (const transformer of transformers) {
		if (trustedTransformers.has(transformer) !== trusted) continue;
		try {
			const transformed = run(transformer, transformedMarkdown, context);
			if (typeof transformed === "string") {
				transformedMarkdown = transformed;
			}
		} catch {
			// Keep the current Markdown and continue with the next transformer.
		}
	}
	return transformedMarkdown;
}

/**
 * Sanitizes the Markdown, runs the untrusted (feature) transformers and sanitizes what they return, then runs the
 * trusted built-ins over that clean text, keeping their styling.
 */
function applyMarkdownTransformers(
	markdown: string,
	context: MarkdownTransformContext,
	transformers: readonly MarkdownTransformer[],
	run: RunTransformer = runWhole,
): string {
	const sanitized = sanitizeTerminalText(markdown);
	const transformed = runTransformers(sanitized, context, transformers, false, run);
	// Sanitizing is idempotent: text no transformer changed is already clean, so only new text is scanned again.
	const clean = transformed === sanitized ? sanitized : sanitizeTerminalText(transformed);
	return runTransformers(clean, context, transformers, true, run);
}
