import { semanticStateToken, type SemanticStateToken, type SemanticUiState } from "@octocodeai/octocode-contracts";
import { cx } from "../ui/primitives.tsx";

export interface StatusBadgeProps {
	readonly state: SemanticUiState;
	readonly token: SemanticStateToken;
	readonly className: string;
	readonly glyph: string;
	readonly label: string;
	readonly "data-status": SemanticUiState;
}

/** Canonical badge metadata (class slug, glyph, accessible label, and state) for any raw or canonical status string. */
export function statusBadgeProps(
	status: string,
	options?: { readonly ascii?: boolean; readonly className?: string },
): StatusBadgeProps {
	const token = semanticStateToken(status);
	return {
		state: token.state,
		token,
		className: cx("status-badge", token.className, options?.className),
		glyph: options?.ascii ? token.asciiGlyph : token.glyph,
		label: token.label,
		"data-status": token.state,
	};
}

/** Renders the canonical semantic state glyph matching the TUI visual grammar. */
export function StatusGlyph({
	status,
	ascii = false,
	className,
	decorative = true,
}: {
	status: string;
	ascii?: boolean;
	className?: string;
	/** True when rendered beside visible status text (default); false exposes an accessible label. */
	decorative?: boolean;
}) {
	const token = semanticStateToken(status);
	const glyph = ascii ? token.asciiGlyph : token.glyph;
	return (
		<span
			className={cx("status-glyph", token.className, className)}
			data-status={token.state}
			aria-hidden={decorative ? "true" : undefined}
			aria-label={decorative ? undefined : token.label}
			role={decorative ? undefined : "img"}
		>
			{glyph}
		</span>
	);
}
