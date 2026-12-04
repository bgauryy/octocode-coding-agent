import { ELLIPSIS } from "@octocodeai/octocode-tui";
import { getApplicationPort } from "../../core/application/index.ts";
import * as path from "node:path";
import type { Container, TUI } from "@octocodeai/octocode-tui";
import type { AgentSession } from "../../core/agent-session.ts";
import {
	BUG_REPORT_CUSTOM_ENTRY_TYPE,
	type BugReportBundle,
	type BugReportSessionEntryData,
	bugReportArchiveFileName,
	collectBugReportDiagnostics,
	collectBugReportMetadata,
	writeBugReportArchive,
} from "../../core/bug-report.ts";
import { bugReportUploadTarget, uploadBugReport } from "../../core/bug-report-upload.ts";
import { clearCrashLog, readCrashLog } from "../../core/crash-log.ts";
import { readProblems } from "../../core/diagnostics-log.ts";
import type { KeybindingsManager } from "../../core/keybindings.ts";
import { serializeSessionBranch } from "../../core/session-export.ts";
import { isOfflineModeEnabled } from "../../utils/env-flag.ts";
import { BorderedLoader } from "./components/bordered-loader.ts";
import { DialogEditorComponent } from "./components/dialog-editor.ts";
import { DialogSelectorComponent } from "./components/dialog-selector.ts";
import type { EditorSlot, SlotLease } from "./interactive-mode/dialog-slot.ts";
import { createShareTrailingEntries } from "./session-share.ts";
import { theme } from "../../theme/theme.ts";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";

/** The questions and the progress row of the `/bug` flow, drawn by the screen it runs in. */
export interface BugReportScreen {
	choose(title: string, options: string[], description?: string): Promise<string | undefined>;
	/** A text the person edits; null when they cancel. */
	input(title: string, description: string, initialValue?: string): Promise<string | null>;
	loader(message: string): LoaderHandle;
	/** Renderer stalls to attach to the diagnostics, when the screen measures them. */
	stalls?(): ReturnType<NonNullable<TUI["terminal"]["getOutputTelemetry"]>>["stalls"] | undefined;
}

export interface BugReportContext {
	session: AgentSession;
	screen: BugReportScreen;
	showStatus: (message: string) => void;
	showError: (message: string) => void;
}

interface BugReportOptions {
	hint?: string;
	includeSession: boolean;
	includeSummary: boolean;
	delivery: "upload" | "zip";
}

type Overlay = Container & { dispose?: () => void };

const DISCLAIMER =
	"This report can be exported locally or sent to your configured report service. It includes your Octocode version, operating system, the current model and provider configuration (without API keys), loaded features, settings, and provider error diagnostics from this session.";
const TRANSCRIPT_NOTE =
	"The transcript contains your messages, model output, tool calls and their results, including file contents and command output read during this session.";

/** Run the `/bug` flow: consent, optional summary, then upload or export. */
export async function reportBug(context: BugReportContext, initialHint?: string): Promise<void> {
	const options = await promptForOptions(context, initialHint);
	if (!options) {
		context.showStatus("Bug report cancelled");
		return;
	}
	if (options.delivery === "upload" && isOfflineModeEnabled()) {
		context.showError("Uploading bug reports requires online mode. Use Export as Zip instead.");
		return;
	}

	let summary: string | undefined;
	if (options.includeSummary) {
		const loader = context.screen.loader(
			`Writing summary with ${context.session.model?.name ?? "the current model"}...`,
		);
		try {
			summary = await getApplicationPort(context.session).invoke("summarizeForBugReport", {
				hint: options.hint,
				signal: loader.signal,
			});
		} catch (error: unknown) {
			loader.release();
			if (loader.signal.aborted) context.showStatus("Bug report cancelled");
			else context.showError(`Failed to write bug report summary: ${errorMessage(error)}`);
			return;
		}
		loader.release();
		if (loader.signal.aborted) {
			context.showStatus("Bug report cancelled");
			return;
		}
	}

	let bundle: BugReportBundle;
	try {
		bundle = buildBundle(context.session, context.screen.stalls?.(), options, summary);
	} catch (error: unknown) {
		context.showError(`Failed to build bug report: ${errorMessage(error)}`);
		return;
	}

	if (options.delivery === "upload") {
		const failure = await upload(context, bundle);
		if (failure === undefined) return;
		const fallback = await context.screen.choose(
			"Upload failed",
			["Export as Zip", "Cancel"],
			`${failure}\n\nExport the report as a zip archive instead?`,
		);
		if (fallback !== "Export as Zip") {
			context.showStatus("Bug report cancelled");
			return;
		}
	}
	await exportZip(context, bundle);
}

async function promptForOptions(
	context: BugReportContext,
	initialHint: string | undefined,
): Promise<BugReportOptions | undefined> {
	const hint = await context.screen.input("Report a bug", `${DISCLAIMER}\n\nWhat went wrong? (optional)`, initialHint);
	if (hint === null) return undefined;
	const transcript = await context.screen.choose(
		"Include the session transcript?",
		["Yes, include the transcript", "No"],
		TRANSCRIPT_NOTE,
	);
	if (!transcript) return undefined;
	const includeSession = transcript !== "No";
	let includeSummary = false;
	if (!includeSession) {
		const model = context.session.model;
		const summary = await context.screen.choose(
			`Attach a summary written by ${model?.name ?? "the current model"} instead?`,
			["Yes, generate a summary", "No"],
			`The transcript is sent to ${model?.provider ?? "your provider"} with your credentials and tokens. Only the generated summary is attached; the transcript stays on your machine.`,
		);
		if (!summary) return undefined;
		includeSummary = summary !== "No";
	}
	const description = hint.trim();
	// A malformed upload URL only costs the upload choice; local export stays available.
	const target = bugReportUploadTarget();
	const uploadTo = target && "url" in target ? target.url.host : undefined;
	const deliveryNote = uploadTo
		? `Upload sends the report to ${uploadTo}. Export writes a zip archive to the current directory instead.`
		: `${target && "error" in target ? `${target.error} ` : ""}Export writes a zip archive to the current directory.`;
	const delivery = await context.screen.choose(
		"Bug report",
		uploadTo ? ["Upload Report", "Export as Zip", "Cancel"] : ["Export as Zip", "Cancel"],
		`Description: ${description || "none"}\nTranscript: ${includeSession ? "included" : "not included"}\nSummary: ${includeSummary ? `written by ${context.session.model?.name ?? "the current model"}` : "none"}\n\n${deliveryNote}`,
	);
	if (!delivery || delivery === "Cancel") return undefined;
	return {
		hint: description || undefined,
		includeSession,
		includeSummary,
		delivery: delivery === "Upload Report" ? "upload" : "zip",
	};
}

function buildBundle(
	session: AgentSession,
	stalls: ReturnType<NonNullable<BugReportScreen["stalls"]>>,
	options: BugReportOptions,
	summary: string | undefined,
): BugReportBundle {
	const features = session.resourceLoader.getFeatures();
	return {
		metadata: collectBugReportMetadata({
			hint: options.hint,
			sessionId: session.sessionId,
			cwd: session.sessionManager.getCwd(),
			includeSession: options.includeSession,
			includeSummary: summary !== undefined,
			messageCount: session.messages.length,
			model: session.model,
			modelRuntime: session.modelRuntime,
			thinkingLevel: session.thinkingLevel,
			features: features.features,
			featureErrors: features.errors,
			globalSettings: session.settingsManager.getGlobalSettings(),
			projectSettings: session.settingsManager.getProjectSettings(),
		}),
		diagnostics: collectBugReportDiagnostics(session.sessionManager, readCrashLog(), readProblems(), stalls),
		summary,
		sessionJsonl: options.includeSession
			? serializeSessionBranch(session.sessionManager, (parentId, timestamp) =>
					createShareTrailingEntries(session, parentId, timestamp),
				)
			: undefined,
	};
}

async function upload(context: BugReportContext, bundle: BugReportBundle): Promise<string | undefined> {
	const loader = context.screen.loader(`Uploading bug report${ELLIPSIS}`);
	try {
		const result = await uploadBugReport(bundle, { signal: loader.signal });
		loader.release();
		recordInSession(context.session, bundle, { delivery: "upload" });
		context.showStatus(`Bug report uploaded. Report ID: ${result.id}`);
		return undefined;
	} catch (error: unknown) {
		loader.release();
		if (loader.signal.aborted) {
			context.showStatus("Bug report cancelled");
			return undefined;
		}
		return errorMessage(error);
	}
}

async function exportZip(context: BugReportContext, bundle: BugReportBundle): Promise<void> {
	const archivePath = path.join(process.cwd(), bugReportArchiveFileName(bundle.metadata.id));
	try {
		await writeBugReportArchive(bundle, archivePath);
	} catch (error: unknown) {
		context.showError(`Failed to write bug report: ${errorMessage(error)}`);
		return;
	}
	recordInSession(context.session, bundle, { delivery: "zip", path: archivePath });
	context.showStatus(`Bug report exported to: ${archivePath}\nReport ID: ${bundle.metadata.id}`);
}

function recordInSession(
	session: AgentSession,
	bundle: BugReportBundle,
	delivery: Pick<BugReportSessionEntryData, "delivery" | "path">,
): void {
	session.sessionManager.appendCustomEntry(BUG_REPORT_CUSTOM_ENTRY_TYPE, {
		id: bundle.metadata.id,
		createdAt: bundle.metadata.createdAt,
		hint: bundle.metadata.hint,
		sessionIncluded: bundle.metadata.session.included,
		summaryIncluded: bundle.metadata.session.summaryIncluded,
		...delivery,
	} satisfies BugReportSessionEntryData);
	if (bundle.diagnostics.crashes.length > 0) clearCrashLog();
}

/** The Node UI's screen: dialogs in the editor slot. */
export function nodeBugReportScreen(
	ui: TUI,
	editorSlot: Pick<EditorSlot, "acquire">,
	keybindings: KeybindingsManager,
	session: AgentSession,
): BugReportScreen {
	return {
		input: (title, description, initialValue) =>
			new Promise((resolve) => {
				const finish = (value: string | null) => {
					lease.release();
					resolve(value);
				};
				const component = new DialogEditorComponent(
					ui,
					keybindings,
					title,
					initialValue,
					(value) => finish(value),
					() => finish(null),
					{ description },
					session.settingsManager.getExternalEditorCommand(),
				);
				const lease = showOverlay(editorSlot, component, () => finish(null));
			}),
		choose: (title, options, description) =>
			new Promise((resolve) => {
				const finish = (value?: string) => {
					lease.release();
					resolve(value);
				};
				const component = new DialogSelectorComponent(title, options, finish, () => finish(), {
					tui: ui,
					description,
				});
				const lease = showOverlay(editorSlot, component, () => finish());
			}),
		loader: (message) => {
			const loader = new BorderedLoader(ui, theme, message);
			const displaced = new AbortController();
			const lease = showOverlay(editorSlot, loader, () => displaced.abort());
			return { signal: AbortSignal.any([loader.signal, displaced.signal]), release: () => lease.release() };
		},
		stalls: () => ui.terminal.getOutputTelemetry?.().stalls,
	};
}

export interface LoaderHandle {
	/** Aborts on Esc or when another dialog takes the slot. */
	signal: AbortSignal;
	release: () => void;
}

/** Mounts `component` in the editor slot; a dialog that opens meanwhile displaces it through `cancel`. */
function showOverlay(slot: Pick<EditorSlot, "acquire">, component: Overlay, cancel: () => void): SlotLease {
	const lease = slot.acquire({ cancel });
	lease.mount(component, component, () => component.dispose?.());
	return lease;
}
