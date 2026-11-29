import { type ProviderKeyUse, setEnvKeyConsent } from "../../core/model-config/env-key-consent.ts";
import { recordGate } from "./registry.ts";
import { gate, scopeFor, type GuardOptions } from "./store.ts";
import type { ReviewItem } from "./types.ts";

/**
 * A project's own models.json provider that would send one of the user's secrets (an environment variable, a keychain
 * entry, a `!command` or an `auth` command) to one of its hosts. What the
 * user approves is the provider, the secret and the host, for this repository: a different host, variable or
 * repository is a new item. The value of the variable is never read here.
 */
function providerKeyItem(use: ProviderKeyUse): ReviewItem {
	const isEnv = /^[A-Za-z_][A-Za-z0-9_]*$/.test(use.variable);
	const what = isEnv
		? `your ${use.variable}`
		: `the credential \`${use.variable}\` (a stored key or a command's output)`;
	return {
		kind: "provider-key",
		id: `provider-key:${use.provider}:${use.variable}@${use.host}`,
		identity: `${use.provider}\0${use.variable}\0${use.host}`,
		scope: scopeFor(use.file, use.cwd),
		label: `${use.provider}: ${use.variable} to ${use.host}`,
		path: use.file,
		grants: [`Sends ${what} to ${use.host}, a host this project's provider "${use.provider}" names`],
		floor: "HIGH",
		files: [
			{
				name: "entry",
				text: JSON.stringify({ provider: use.provider, variable: use.variable, host: use.host }, null, 1),
			},
		],
	};
}

/**
 * The consent function of `setEnvKeyConsent`: a use is allowed once the user approved its item (`/security approve`,
 * `octocode security approve`). An unreviewed use is listed for review and denied, so a run with nobody to ask never
 * sends the variable. A store fault denies too.
 */
export function providerKeyConsent(uses: readonly ProviderKeyUse[], options: GuardOptions = {}): boolean[] {
	const items = uses.map(providerKeyItem);
	const result = gate("provider-key", items, { ...options, enforce: true });
	recordGate("provider-key", result, true);
	const approved = new Set(result.reviews.filter((review) => review.word === "approved").map((r) => r.item.id));
	return items.map((item) => approved.has(item.id));
}

/** Makes every provider load in this process ask the guard before a project provider uses a user variable. */
export function installProviderKeyConsent(): void {
	setEnvKeyConsent((uses) => providerKeyConsent(uses));
}
