import { expect, it } from "vitest";
import { clearConfigValueCache } from "@octocodeai/octocode-ai/utils/resolve-config-value";
import type { KeychainBackend } from "../src/core/auth-storage/keychain.ts";
import { KeychainWrite } from "../src/core/auth-storage/keychain-login.ts";

/** The longest gap between two ticks of a 1 ms timer while `work` runs. */
async function longestStall(work: () => Promise<unknown>): Promise<number> {
	let last = performance.now();
	let worst = 0;
	const timer = setInterval(() => {
		const now = performance.now();
		worst = Math.max(worst, now - last);
		last = now;
	}, 1);
	try {
		await work();
		// Work that held the loop to its end never let a tick run: the gap to now counts too.
		worst = Math.max(worst, performance.now() - last);
	} finally {
		clearInterval(timer);
	}
	return worst;
}

it("saving a key over an earlier keychain entry reads the earlier one without holding the event loop", async () => {
	clearConfigValueCache();
	// The command that reads the earlier entry back is slow, as a locked keychain is.
	const reference = "!sleep 0.6; echo earlier-secret";
	const keychain: KeychainBackend = {
		name: "fake keychain",
		store: async () => {},
		remove: async () => {},
		referenceFor: () => reference,
		isOwnReference: (key) => key === reference,
	};
	const write = new KeychainWrite(keychain, "opencode");
	const stall = await longestStall(() =>
		write.save({ type: "api_key", key: "new-key" }, { type: "api_key", key: reference }),
	);
	expect(stall).toBeLessThan(150);
}, 20_000);
