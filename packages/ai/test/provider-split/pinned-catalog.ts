/**
 * Pinned model snapshots for the plan fixtures. `src/providers/data/` is gitignored and refreshed from the providers,
 * so a fixture that reads it moves whenever a model is added. Each snapshot is a JSON file committed next to the
 * cases; `OCTOCODE_TEST_UPDATE_PLAN_CATALOG=1` rewrites them from the current catalog (then regenerate the fixtures with
 * `OCTOCODE_TEST_UPDATE_WIRE_FIXTURES=1`). A missing snapshot is created from the catalog on first use.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { getBuiltinModels, getBuiltinProviders } from "../../src/providers/all.ts";
import type { Api, Model } from "../../src/types.ts";

export const liveCatalog = (): Model<Api>[] =>
	getBuiltinProviders().flatMap((provider) => getBuiltinModels(provider) as Model<Api>[]);

export interface Pinned {
	models(): Model<Api>[];
	model(provider: string, id: string): Model<Api>;
}

/** `select` picks, in catalog order, the models the snapshot holds; it only runs when the snapshot is (re)written. */
export function pinnedCatalog(file: string, select: (all: Model<Api>[]) => Model<Api>[]): Pinned {
	const path = fileURLToPath(new URL(`./${file}`, import.meta.url));
	let cache: Model<Api>[] | undefined;
	const models = (): Model<Api>[] => {
		if (cache) return cache;
		if (process.env.OCTOCODE_TEST_UPDATE_PLAN_CATALOG === "1" || !existsSync(path))
			writeFileSync(path, `${JSON.stringify(select(liveCatalog()))}\n`);
		cache = JSON.parse(readFileSync(path, "utf8")) as Model<Api>[];
		return cache;
	};
	return {
		models,
		model(provider, id) {
			const found = models().find((m) => m.provider === provider && m.id === id);
			if (!found) throw new Error(`${provider}/${id} is not in ${file}`);
			return found;
		},
	};
}
