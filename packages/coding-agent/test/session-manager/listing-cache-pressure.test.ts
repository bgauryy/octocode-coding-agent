import { it } from "vitest";
import { verifyListingCache } from "./listing-cache-cases.ts";

it("keeps hot sessions within its budget and refuses stale in-flight admissions", async () => {
	await verifyListingCache();
});
