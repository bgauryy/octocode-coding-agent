/**
 * The one key builder for the shared rate state: request pacing (`request-rate.ts`) and provider cool-downs
 * (`provider-cooldown.ts`). A key holds the provider and, for pacing, the model (or rate group) and a stable account
 * id. The account id never carries credential material that rotates or could be replayed: an OAuth account is named
 * `oauth` (Octocode holds one sign-in per provider id, and a token refresh must not lose the learned throttle), and an
 * API key is a short fingerprint of itself.
 */

import { createHash } from "node:crypto";

/** The `source` label the auth resolver gives an OAuth sign-in (`AuthResult.source`). */
const OAUTH_SOURCE = "OAuth";

/** The account a request is sent for: stable across OAuth token refreshes; `anon` before a credential is known. */
export function accountId(credential: string | undefined, source: string | undefined): string {
	if (source === OAUTH_SOURCE) return "oauth";
	return credential ? createHash("sha256").update(credential).digest("hex").slice(0, 12) : "anon";
}

/** `provider`, extended by the scope and account for a pacing key. */
export function rateKey(provider: string, scope?: string, account?: string): string {
	return scope === undefined ? provider : `${provider}/${scope}/${account ?? "anon"}`;
}
