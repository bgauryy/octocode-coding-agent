/**
 * Sign-in, provider and model pages for the terminal client: the provider manager, `/models`, `/logout` and
 * the OAuth and API-key logins run unchanged in the host (`interactive-mode/provider-*.ts`, `login-dialogs.ts`); the
 * client draws what they ask as its pages, selects and inputs (`crates/octocode-tui/WIRE.md` §4.7). A key typed in
 * the client goes out as an `input` with `secret` and stays out of every notice.
 */

import type { AuthEvent, AuthPrompt } from "@octocodeai/octocode-ai";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { CredentialSynchronizationError } from "../../core/model-runtime.ts";
import { APP_NAME } from "../../config.ts";
import type { AuthSelectorProvider } from "./host/components/oauth-selector.ts";
import { getLoginProviderOptions, showOAuthSelector } from "./host/login-flow.ts";
import { completeProviderAuthentication, type LoginSurface, loginProvider } from "./host/login-core.ts";
import { showModelsPage } from "./host/models-page.ts";
import { saveModelsDefault } from "./host/models-quick.ts";
import { noModelPageOptions } from "./host/no-model-start.ts";
import type { ProviderManagerHost } from "./host/provider-manager-host.ts";
import { showProviderManager } from "./host/provider-manager.ts";
import type { ProviderManagerOptions } from "./host/provider-options.ts";
import type { StatusText } from "./host/types.ts";
import { openTarget } from "@octocodeai/octocode-common/open-target";
import type { Bridge } from "./bridge.ts";
import { askDialog } from "./dialog.ts";
import { showPage } from "./page.ts";
import { uiRequest } from "./session-ui.ts";

const CANCELLED = "Login cancelled";

/** A status built from text and links, as the client's one line of text. */
const statusText = (message: StatusText): string =>
	typeof message === "string" ? message : message.map((part) => (typeof part === "string" ? part : part.url)).join("");

/** One text the person types: hidden for a secret, undefined when they cancel. */
function askText(bridge: Bridge, title: string, secret: boolean, placeholder?: string): Promise<string | undefined> {
	return askDialog<string | undefined>(
		bridge.dialogs,
		{ method: "input", title, ...(placeholder ? { placeholder } : {}), ...(secret ? { secret: true } : {}) },
		(answer) => ("value" in answer && typeof answer.value === "string" ? answer.value : undefined),
		undefined,
	);
}

/** The labels of `providers` the chooser lists, with the id each stands for. */
function providerChoices(providers: readonly AuthSelectorProvider[]): Map<string, string> {
	const labels = new Map<string, string>();
	for (const provider of providers) {
		const label = provider.detail ? `${provider.name} — ${provider.detail}` : provider.name;
		labels.set(label, provider.id);
	}
	return labels;
}

/**
 * Opens the client's model picker (the one `/model` opens: search, the current model marked, the same rows), searching
 * for `query` (a connected provider's `provider/` prefix narrows the list). The client's pick takes the same path as a
 * typed `/model`.
 */
function chooseModel(bridge: Bridge, query: string | undefined): Promise<void> {
	bridge.send(uiRequest({ method: "open_view", view: "model", ...(query ? { query } : {}) }));
	return Promise.resolve();
}

/** A login inside the client's dialogs; `end` closes the waiting dialog a browser or device sign-in leaves open. */
function loginSurface(bridge: Bridge, providerName: string): { surface: LoginSurface; cancel(): void; end(): void } {
	const cancelled = new AbortController();
	const signal = AbortSignal.any([cancelled.signal, bridge.uiAbort.signal]);
	let waiting: AbortController | undefined;
	const end = () => waiting?.abort();
	const prompt = async (request: AuthPrompt): Promise<string> => {
		end();
		if (request.type === "select") {
			const labels = request.options.map((option) => option.label);
			const picked = await bridge.ui.ui.select(request.message, labels, { signal });
			const id = request.options.find((option) => option.label === picked)?.id;
			if (id === undefined) throw new Error(CANCELLED);
			return id;
		}
		const answer = await askText(
			bridge,
			`${providerName}: ${request.message}`,
			request.type === "secret",
			request.type === "manual_code" ? undefined : request.placeholder,
		);
		if (answer === undefined) {
			cancelled.abort();
			throw new Error(CANCELLED);
		}
		return answer;
	};
	/** A dialog with one row, `Cancel`, shown while the browser or the device sign-in runs. */
	const wait = (message: string) => {
		end();
		const own = new AbortController();
		waiting = own;
		void bridge.ui.ui
			.select(message, ["Cancel"], { signal: AbortSignal.any([signal, own.signal]) })
			.then((picked) => {
				if (picked === "Cancel") cancelled.abort();
			})
			.catch((error: unknown) => bridge.fault(error));
	};
	const notify = (event: AuthEvent) => {
		if (event.type === "auth_url") {
			wait([`Sign in to ${providerName}`, event.instructions, `Open: ${event.url}`].filter(Boolean).join("\n"));
			bridge.send(
				uiRequest({
					method: "notify",
					message: `Sign in to ${providerName}: open the link if no browser starts.`,
					notifyType: "info",
					link: { url: event.url, label: event.url },
				}),
			);
			// Best effort: the URL is shown to open by hand when no browser starts.
			void openTarget(event.url).catch(() => undefined);
		} else if (event.type === "device_code") {
			wait(`Sign in to ${providerName}\nOpen ${event.verificationUri}\nEnter code: ${event.userCode}`);
		} else if (event.type === "info") {
			bridge.notice([event.message, ...(event.links ?? []).map((link) => link.url)].join("\n"));
		} else {
			bridge.status(event.message);
		}
	};
	return {
		surface: { signal, prompt, notify, showInfo: (message) => bridge.notice(message) },
		cancel: () => cancelled.abort(),
		end,
	};
}

/** Signs in to `providerId` with the account (`oauth`) or key (`api_key`) flow. */
async function signIn(
	bridge: Bridge,
	host: ProviderManagerHost,
	providerId: string,
	providerName: string,
	method: "oauth" | "api_key",
	onBack?: () => void,
): Promise<void> {
	const login = loginSurface(bridge, providerName);
	const settingsManager = bridge.session.settingsManager;
	try {
		await loginProvider({ session: bridge.session, settingsManager }, login.surface, providerId, providerName, method);
		login.end();
		await completeProviderAuthentication(host, providerId, providerName, method);
	} catch (error) {
		login.end();
		const message = errorMessage(error);
		if (error instanceof CredentialSynchronizationError) {
			const done = method === "oauth" ? `Logged in to ${providerName}` : `Saved API key for ${providerName}`;
			host.showError(`${done}, but local model state could not be synchronized: ${message}`);
		} else if (login.surface.signal.aborted || message === CANCELLED) onBack?.();
		else
			host.showError(`Failed to ${method === "oauth" ? "login to" : "save API key for"} ${providerName}: ${message}`);
	}
}

/**
 * The provider manager's host for the client: its dialogs are the client's, its notices go to the transcript, and the
 * pages it builds are shown as `page` requests.
 */
function providerHost(bridge: Bridge): ProviderManagerHost {
	const unavailable = () => {
		throw new Error("This screen is not available in the terminal client.");
	};
	const host: ProviderManagerHost = {
		get session() {
			return bridge.session;
		},
		getLoginProviderOptions: (authType) => getLoginProviderOptions(host, authType),
		showManagePage: (view, closesOn) => showPage(bridge.dialogs, view, undefined, closesOn),
		chooseProvider: async (_mode, providers) => {
			const labels = providerChoices(providers);
			const picked = await bridge.ui.ui.select(
				_mode === "logout" ? "Sign out of a provider" : "Sign in to a provider",
				[...labels.keys()],
			);
			return picked ? labels.get(picked) : undefined;
		},
		showSelectorDialog: (title, options) => bridge.ui.ui.select(title, [...options]),
		showInputDialog: (title, placeholder) => bridge.ui.ui.input(title, placeholder),
		showSecretDialog: async (title, message) =>
			(await askText(bridge, `${title}: ${message}`, true))?.trim() || undefined,
		showLoginDialog: (id, name, back) => signIn(bridge, host, id, name, "oauth", back),
		showApiKeyLoginDialog: (id, name, back) => signIn(bridge, host, id, name, "api_key", back),
		showAmbientAuthDialog: (option, back) => {
			bridge.notice(
				`${option.name} setup: ${option.method?.name ?? "authentication"} is configured outside ${APP_NAME}.`,
			);
			back?.();
		},
		showModelSelector: (query) => chooseModel(bridge, query),
		showModelsSelector: () => showModelsPage(host),
		handleThinkingCommand: () => {
			bridge.send(uiRequest({ method: "open_view", view: "thinking" }));
			return Promise.resolve();
		},
		showStatus: (message) => bridge.status(statusText(message)),
		showError: (message) => bridge.notice(message, "error"),
		showWarning: (message) => bridge.notice(message, "warning"),
		updateAvailableProviderCount: () => {
			bridge.footer.countProviders(bridge.session);
			bridge.commands.refresh(bridge.session);
			bridge.settingsChanged();
		},
		// The components the shared pages fall back to; every screen that would use them is served above.
		showSelector: unavailable,
		ui: { terminal: { rows: 24 }, requestRender: () => {} } as never,
	};
	return host;
}

/** What the client's `request` for sign-in options leaves out: `/providers` with the provider page's options. */
export function openProviders(bridge: Bridge, query?: string, options: ProviderManagerOptions = {}): Promise<void> {
	return showProviderManager(providerHost(bridge), query, options).catch((error: unknown) =>
		bridge.notice(errorMessage(error), "error"),
	);
}

/** `/providers` opened by itself at a start with no usable model, on `+ Provider` under one line saying why. */
export const openProvidersWithoutModel = (bridge: Bridge): Promise<void> =>
	// The client types the `/` into its own prompt as it closes the page, so the draft stays.
	openProviders(
		bridge,
		"",
		noModelPageOptions(() => undefined),
	);

/** `/logout [provider]`. */
export const openLogout = (bridge: Bridge, query?: string): Promise<void> =>
	showOAuthSelector(providerHost(bridge), "logout", query);

/** `/models`, or with arguments (`/models opus --local`) save that model as a default and use it. */
export const openModels = (bridge: Bridge, args = ""): Promise<void> =>
	args.trim()
		? saveModelsDefault(providerHost(bridge), args).then(
				() => bridge.settingsChanged(),
				(error: unknown) => bridge.notice(errorMessage(error), "error"),
			)
		: showModelsPage(providerHost(bridge));
