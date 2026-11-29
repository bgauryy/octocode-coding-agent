import type { SessionUI } from "../../../core/features/index.ts";
import { notify } from "../../shared/commands.ts";
import { guardedForTests } from "./embedder.ts";
import { vectorSettings } from "./settings.ts";
import { lastFailure, UNSUPPORTED } from "./status.ts";

let announced = false;

/** Lets the next fallback notice show again (a new session starts). */
export function resetAnnouncement(): void {
	announced = false;
}

/** The notice for a reason recall fell back to words. */
const fallbackText = (reason: string): string =>
	reason.startsWith(UNSUPPORTED)
		? `Semantic recall is off: ${reason}. Recall uses word search only; /memory embeddings shows the status.`
		: `Semantic recall is off for now: ${reason}. Recall uses word search and retries later; /memory embeddings shows the status.`;

/**
 * Says once per session that recall fell back to word search because the model could not run (offline, a failed
 * download, a platform without the runtime). Says nothing when the user turned embeddings off or nothing failed.
 */
export function announceFallback(ui: Pick<SessionUI, "notify"> | undefined): void {
	const reason = lastFailure();
	if (!ui || announced || reason === undefined || guardedForTests() || !vectorSettings().enabled) return;
	announced = true;
	notify(ui, fallbackText(reason), "warning");
}
