import { CommandsView } from "./CommandsView.tsx";
import type { LiveExtension } from "../extension.ts";
import { takeAccess } from "../../access.ts";
import { AlertIcon, DocIcon, HistoryIcon, PulseIcon, SparkIcon, TerminalIcon } from "../ui/icons.tsx";
import { ActivityView } from "./ActivityView.tsx";
import { AuditView } from "./AuditView.tsx";
import { DocsView } from "./DocsView.tsx";
import { Editor } from "./Editor.tsx";
import { hierarchyControls } from "./hierarchy.tsx";
import { ItemQuickAction } from "./ItemImplementation.tsx";
import { ItemActions, ItemActivity } from "./ItemPanels.tsx";
import { Markdown } from "./Markdown.tsx";
import { NeedsYouAnswer, useNeedsYou } from "./NeedsYou.tsx";
import { Notifications } from "./Notifications.tsx";
import { ProfilerView } from "./ProfilerView.tsx";
import { ConnectionStatus, LiveProvider } from "./session.tsx";
import { SessionNotices } from "./SessionNotices.tsx";
import { SessionUnavailable } from "./SessionUnavailable.tsx";
import { SettingsView } from "./SettingsView.tsx";
import { WarningsView } from "./WarningsView.tsx";
import { themePrefs } from "./web-prefs.ts";

export const live: LiveExtension | null = {
	takeAccess,
	views: [
		{ name: "docs", label: "Docs", Icon: DocIcon, Component: DocsView },
		{ name: "activity", label: "Activity", Icon: PulseIcon, Component: ActivityView },
		{ name: "profiler", label: "Profiler", Icon: SparkIcon, Component: ProfilerView },
		{ name: "audit", label: "Audit", Icon: HistoryIcon, Component: AuditView },
		// The run dialog for terminal slash commands: opened from ⌘K, with no tab of its own.
		{ name: "commands", label: "Terminal commands", Icon: TerminalIcon, Component: CommandsView, hidden: true },
		{ name: "settings", label: "Settings", Icon: SparkIcon, Component: SettingsView },
		{ name: "warnings", label: "Warnings", Icon: AlertIcon, Component: WarningsView },
	],
	Provider: LiveProvider,
	ConnectionStatus,
	Unavailable: SessionUnavailable,
	themePrefs,
	Notifications,
	SessionNotices,
	useNeedsYou,
	NeedsYouAnswer,
	ItemActions,
	controls: hierarchyControls,
	ItemQuickAction,
	ItemActivity,
	Editor,
	RichText: Markdown,
};
