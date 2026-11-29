import type { Api } from "../types/ids.ts";

/**
 * One provider models.dev lists, as the generator classified it: the API an Octocode adapter speaks to it with, its
 * base URL and key variable names, or the reason no adapter does. Generated from the pinned models.dev snapshot.
 */
export interface ModelsDevProviderEntry {
	/** The models.dev provider id. */
	id: string;
	name: string;
	/** The vendor's documentation page. */
	doc?: string;
	/** Environment variables the provider's SDK reads for credentials, API key first. */
	env: readonly string[];
	/** The models.dev SDK package that talks to it. */
	npm?: string;
	/** API base URL when models.dev lists one. Absent for a vendor SDK that knows its own endpoint. */
	baseUrl?: string;
	/** The Octocode API that speaks to it. Absent when `unsupported`. */
	api?: Api;
	/** The built-in Octocode provider this models.dev provider is, when Octocode already ships it. */
	builtin?: string;
	/** Why no adapter speaks to it. Set exactly when `api` is absent. */
	unsupported?: string;
}
