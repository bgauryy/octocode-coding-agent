/**
 * Surface-agnostic provider login flow (OAuth, API key, keychain storage, pasted-key checks) used by the Rust TUI
 * without dragging in legacy JS-TUI dialog components.
 */

import * as path from "node:path";
import type { AuthEvent, AuthPrompt } from "@octocodeai/octocode-ai";
import { APP_NAME, getAgentDir } from "../../../config.ts";
import { detectKeychain } from "../../../core/auth-storage/keychain.ts";
import {
	confirmPlaintextHost,
	KeychainLoginSession,
	plaintextStorageNotice,
} from "../../../core/auth-storage/keychain-login.ts";
import type { InteractiveModeHost } from "./host.ts";
import { checkPastedKey } from "./pasted-key.ts";

/** What a provider login needs of the screen it runs in: its prompts, its progress notices and its cancellation. */
export interface LoginSurface {
	/** Aborted when the person cancels the login. */
	signal: AbortSignal;
	/** Asks one question; rejects with `Login cancelled` when it is dismissed. */
	prompt(request: AuthPrompt): Promise<string>;
	notify(event: AuthEvent): void;
	showInfo(message: string): void;
}

export async function completeProviderAuthentication(
	connected: Pick<
		InteractiveModeHost,
		| "session"
		| "showModelSelector"
		| "showStatus"
		| "showWarning"
		| "updateAvailableProviderCount"
		| "updateEditorBorderColor"
	>,
	providerId: string,
	providerName: string,
	authType: "oauth" | "api_key",
): Promise<void> {
	const actionLabel = authType === "oauth" ? `Logged in to ${providerName}` : `Saved API key for ${providerName}`;
	connected.updateAvailableProviderCount();
	connected.updateEditorBorderColor();
	connected.showStatus(`${actionLabel}. Choose a model; Esc keeps the current model.`);
	if (connected.session.modelRuntime.getProviderAuthStatus(providerId).source === "runtime") {
		connected.showWarning(
			"The session API key override still takes priority. Clear it in /providers to use the saved credential.",
		);
	}
	// The picker owns its bounded catalog refresh and cancellation. Connecting never silently changes the default.
	void connected.showModelSelector(`${providerId}/`);
}

/** Throws for a key that is never saved, and asks before saving one whose prefix belongs to another provider. */
async function confirmPastedKey(
	host: Pick<InteractiveModeHost, "session">,
	surface: LoginSurface,
	providerId: string,
	providerName: string,
	key: string,
): Promise<void> {
	const check = checkPastedKey(providerId, key);
	if (check.kind === "refuse") throw new Error(check.message);
	if (check.kind === "ok") return;
	const owner = host.session.modelRuntime.getProvider(check.owner)?.name ?? check.owner;
	const choice = await surface.prompt({
		type: "select",
		message: `This looks like a key for ${owner}, not ${providerName}. Save it for ${providerName} anyway?`,
		signal: surface.signal,
		options: [
			{ id: "save", label: `Save it for ${providerName}` },
			{ id: "cancel", label: "Cancel" },
		],
	});
	if (choice !== "save") throw new Error("Login cancelled");
}

/** Runs a provider login on `surface`: the keychain choice, the pasted-key checks, then the runtime's login. */
export async function loginProvider(
	host: Pick<InteractiveModeHost, "programStatus" | "session" | "settingsManager">,
	surface: LoginSurface,
	providerId: string,
	providerName: string,
	method: "api_key" | "oauth",
): Promise<void> {
	host.programStatus.setBlocked("login", { kind: "auth", message: `Log in to ${providerName}` });
	try {
		// API keys and account sign-ins alike go to the system keychain when the user picks it (OAuth as one blob).
		const keychain = detectKeychain(process.platform);
		// A pasted key is checked before anything is saved: refused, or confirmed when it belongs to another provider.
		const prompt = async (request: AuthPrompt) => {
			const answer = await surface.prompt(request);
			if (method === "api_key" && request.type === "secret")
				await confirmPastedKey(host, surface, providerId, providerName, answer);
			return answer;
		};
		const storage = keychain
			? new KeychainLoginSession(keychain, providerId, async () => {
					const choice = await surface.prompt({
						type: "select",
						message:
							method === "oauth" ? "Where should this sign-in be stored?" : "Where should this API key be stored?",
						signal: surface.signal,
						options: [
							{ id: "keychain", label: `${keychain.name} (recommended)` },
							{ id: "file", label: "Local auth.json file (plaintext; created with owner-only permissions)" },
						],
					});
					return choice === "keychain" ? "keychain" : "file";
				})
			: undefined;
		if (!keychain) surface.showInfo(plaintextStorageNotice(method, path.join(getAgentDir(), "auth.json")));
		if (method === "oauth") await storage?.chooseForSignIn();
		await host.session.modelRuntime.login(
			providerId,
			method,
			{
				signal: surface.signal,
				prompt: storage
					? storage.wrapPrompt(prompt)
					: confirmPlaintextHost(prompt, () => confirmPlaintextHostStorage(surface)),
				notify: (event) => surface.notify(event),
			},
			{ getDeviceId: () => host.settingsManager.getOrCreateDeviceId(), agentName: APP_NAME },
			storage ? { transformCredential: storage.transformCredential } : undefined,
		);
	} finally {
		host.programStatus.setBlocked("login", undefined);
	}
}

/** Asks before a custom host is saved in auth.json, because no system keychain can hold it. */
async function confirmPlaintextHostStorage(surface: LoginSurface): Promise<boolean> {
	const choice = await surface.prompt({
		type: "select",
		message: `No system keychain is available. Save the key and host as plain text in ${path.join(getAgentDir(), "auth.json")} (owner-only permissions)?`,
		signal: surface.signal,
		options: [
			{ id: "save", label: "Save in auth.json" },
			{ id: "cancel", label: "Cancel" },
		],
	});
	return choice === "save";
}
