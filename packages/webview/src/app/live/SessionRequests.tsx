import type { ApplicationReceipt } from "@octocodeai/octocode-contracts";
import { memo } from "react";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { Badge, Button } from "../ui/primitives.tsx";
import { StateMark } from "../ui/StateMark.tsx";
import { useLive } from "./session.tsx";

/**
 * Recent requests of this session. It reads only the sent messages of these receipts and whether a draft exists, so
 * typing in the composer (a draft change on every key) does not redraw it.
 */
export const SessionRequests = memo(function SessionRequests({
	sessionId,
	receipts,
}: {
	sessionId: string;
	receipts: ApplicationReceipt[];
}) {
	const { workspace } = useLive();
	const draftKey = `session-command:${sessionId}`;
	const hasDraft = useStore(workspace, (state) =>
		Boolean(state.drafts[draftKey]?.text.trim() || state.drafts[draftKey]?.attachments?.length),
	);
	const sentDrafts = useStore(
		workspace,
		useShallow((state) => receipts.map((receipt) => state.drafts[`session-sent:${sessionId}:${receipt.id}`])),
	);
	// A wordless receipt of a request this tab did not send (another tab, a model command, whose chip shows its state)
	// would be a bare "Handled": only messages this tab sent and receipts with the host's words are listed.
	const shown = receipts.flatMap((receipt, index) =>
		receipt.message || sentDrafts[index] ? [{ receipt, sent: sentDrafts[index] }] : [],
	);
	if (!shown.length) return null;
	return (
		<ul className="receipts" aria-label="Recent session requests" aria-live="polite">
			{shown
				.slice(-3)
				.reverse()
				.map(({ receipt, sent }) => {
					const label =
						receipt.status === "accepted"
							? "Received"
							: receipt.status === "failed"
								? "Failed"
								: sent?.to === "steer"
									? "Guidance queued"
									: sent?.to === "followUp"
										? "Follow-up queued"
										: "Handled";
					return (
						<li key={receipt.id}>
							<Badge
								tone={receipt.status === "failed" ? "danger" : "neutral"}
								icon={
									receipt.status === "failed" ? (
										<StateMark state="failed" size={12} />
									) : receipt.status === "accepted" ? (
										<StateMark state="pending" size={12} />
									) : undefined
								}
							>
								{label}
							</Badge>
							{sent?.text && (
								<span title={sent.text}>
									{sent.text.slice(0, 160)}
									{sent.text.length > 160 ? "…" : ""}
								</span>
							)}
							{receipt.message && <span>{receipt.message}</span>}
							{receipt.status === "failed" && sent && (
								<Button
									size="sm"
									disabled={hasDraft}
									title={hasDraft ? "Send or clear your current draft first." : undefined}
									onClick={() => {
										if (workspace.getState().snapshot?.sessionId !== sessionId) return;
										workspace.getState().setDraft(draftKey, { ...sent, id: crypto.randomUUID() });
									}}
								>
									Restore message
								</Button>
							)}
						</li>
					);
				})}
		</ul>
	);
});
