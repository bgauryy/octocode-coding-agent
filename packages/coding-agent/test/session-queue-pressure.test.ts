import { it } from "vitest";
import {
	verifyBashRecovery,
	verifyDeferredMail,
	verifyRuntimeEcho,
	verifyCarriedLines,
	verifyFailedSelection,
	verifyMailIndex,
	verifySessionDelivery,
	verifyToolCommitReads,
	verifyUnreadRestore,
} from "./session-queue-pressure-cases.ts";

it(
	"publishes one queue selection and retries only unsettled inputs under their original client",
	verifySessionDelivery,
);
it("restores failed selection, interrupted hooks and unexpanded input", verifyFailedSelection);
it("matches queued mail by details identity across selection and restore", verifyMailIndex);
it("reads history once per gated batch and keeps live tool declarations", verifyToolCommitReads);
it("restores large ordered runtime echoes with host identities", verifyUnreadRestore);
it("retains only the unwritten suffix of a failed shell flush", verifyBashRecovery);

it("refreshes once per delivered prefix and keeps concurrent arrivals behind failed records", verifyDeferredMail);
it("consumes ordered, out of order and identical runtime echoes once", verifyRuntimeEcho);
it("retains failed terminal lines, edited entries and compaction input", verifyCarriedLines);
