import type { ApplicationSnapshot } from "@octocodeai/octocode-contracts";
import { cx } from "../ui/primitives.tsx";
import { contextText, quotaWarnings, sigmaText, sigmaTitle, windowTokens } from "./usage-text.ts";

/**
 * Under the composer, in the terminal footer's words: how full the context is, the session's spend with money apart
 * from the plan estimate (`Σ`, left out until something was spent), and a warning for each plan quota window at 70 %
 * or more. Absent until the host publishes spend or quota (an older host never does).
 */
export function SessionUsageStrip({
	usage,
	quota,
	provider,
}: Pick<ApplicationSnapshot, "usage" | "quota"> & {
	/** The selected model's provider, whose quota the footer names without the provider. */
	provider?: string;
}) {
	const warnings = quotaWarnings(quota, provider);
	const context = contextText(usage);
	const sigma = usage && sigmaText(usage);
	const threshold = usage?.compactAt;
	if (!context && !threshold && !sigma && !warnings.length) return null;
	return (
		<section className="usage-strip" aria-label="Session usage">
			{context && (
				<span className={cx("usage-context", context.tone && `tone-${context.tone}`)}>
					{usage?.contextPercent !== undefined && (
						<meter
							className="usage-context-meter"
							min={0}
							max={100}
							value={Math.min(100, usage.contextPercent)}
							aria-label="Context window usage"
							aria-valuetext={context.text}
						/>
					)}
					<span className="usage-context-label">{context.text}</span>
				</span>
			)}
			{threshold ? <span className="usage-threshold">Compacts at {windowTokens(threshold)} tokens</span> : null}
			{usage && sigma && (
				<span className="usage-spend" title={sigmaTitle(usage)}>
					{sigma}
				</span>
			)}
			{warnings.map((warning) => (
				<output key={warning.key} className={cx("usage-quota", `tone-${warning.tone}`)}>
					{warning.text}
				</output>
			))}
		</section>
	);
}
