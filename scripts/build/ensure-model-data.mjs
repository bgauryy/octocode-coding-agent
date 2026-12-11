#!/usr/bin/env node
// Ensures `packages/ai/src/providers/data/` is present and matches the committed model catalog before `build:offline`.
// When already valid, finishes locally without network calls or rewriting tracked `.ts` catalog files.
// Only hydrates (`hydrate:model-data`) on fresh checkouts or after catalog shard changes; run `yarn run generate:models`
// explicitly when intentionally refreshing upstream catalogs.
import { spawnSync } from "node:child_process";

const check = spawnSync(process.execPath, ["--conditions=source", "packages/ai/scripts/check-model-data.ts"], {
	stdio: "pipe",
	encoding: "utf8",
});

if (check.status === 0) {
	process.exit(0);
}

console.log("Model data missing or stale — hydrating from upstream catalogs...");
const hydrate = spawnSync("yarn", ["run", "hydrate:model-data"], { stdio: "inherit" });
process.exit(hydrate.status ?? 1);
