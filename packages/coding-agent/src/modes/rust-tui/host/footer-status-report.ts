import { Spacer, ThemedText } from "@octocodeai/octocode-tui";
import { theme } from "../../../theme/theme.ts";
import type { InteractiveModeHost } from "./host.ts";
import { statusReportLine } from "./status-report-line.ts";
export { statusReportLine } from "./status-report-line.ts";

type FooterStatusHost = Pick<InteractiveModeHost, "chatContainer" | "footerDataProvider" | "ui" | "uiStore">;

/** Keep complete status details in the transcript when the compact footer cannot show them. */
export function showFooterStatusReport(host: FooterStatusHost): void {
	const statuses = [...(host.footerDataProvider?.getState().statuses ?? [])];
	if (statuses.length === 0) return;
	host.chatContainer.addChild(new Spacer(1));
	host.chatContainer.addChild(
		new ThemedText(
			() =>
				[
					theme.bold("Live status"),
					...statuses.map(([key, entry]) => theme.fg(entry.tone ?? "muted", statusReportLine(key, entry))),
				].join("\n"),
			host.uiStore.getState().view.outputPad,
			0,
		),
	);
	host.ui.requestRender();
}
