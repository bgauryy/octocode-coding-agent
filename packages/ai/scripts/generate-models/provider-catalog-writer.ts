import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { generatorOptions, packageRoot } from "./options.ts";
import { buildProviderCatalog, serializeProviderCatalog } from "./provider-catalog.ts";
import type { ModelsDevCatalog } from "./types.ts";

const PROVIDER_CATALOG_MODULE = "src/catalog/models-dev-providers.generated.ts";

/** Writes the classified models.dev provider list and prints what it found. JSON-only exports leave the source alone. */
export function writeProviderCatalog(upstream: ModelsDevCatalog): void {
	if (generatorOptions.jsonOnly) return;
	const entries = buildProviderCatalog(upstream);
	writeFileSync(join(packageRoot, PROVIDER_CATALOG_MODULE), serializeProviderCatalog(entries));
	const unsupported = entries.filter((entry) => entry.unsupported);
	console.log(
		`models.dev providers: ${entries.length - unsupported.length} supported, ${unsupported.length} unsupported (${PROVIDER_CATALOG_MODULE})`,
	);
}
