import type { PageSection } from "../../../theme/manage-page.ts";
import { showModelsPage } from "./models-page.ts";
import type { ProviderManagerHost } from "./provider-manager-host.ts";
import type { ProviderPart, ProviderPartOptions } from "./provider-options.ts";

const ROWS: { part: ProviderPart; name: string; detail: string; native: boolean }[] = [
	{
		part: "model",
		name: "Switch model",
		detail: "this chat's model; Ctrl+S in the picker saves it as the default",
		native: false,
	},
	{
		part: "models",
		name: "Models",
		detail: "turn models on or off; d makes one the default for new chats",
		native: false,
	},
	{ part: "shortcuts", name: "Model shortcuts", detail: "which models Ctrl+P cycles", native: false },
	{
		part: "effort",
		name: "Default effort",
		detail: "this chat's effort; the save key stores it as the default",
		native: false,
	},
	{ part: "catalog", name: "Model catalog", detail: "prices, capabilities and agent routing", native: true },
	{ part: "check", name: "Credential check", detail: "one tiny request per provider, then the catalog", native: true },
];

/** Said when a catalog part is asked for without the native command behind it. */
export const CATALOG_NEEDS_NATIVE = "The model catalog requires native features.";

const PREFIX = "part:";

/** The home page's models-and-defaults section; the native parts show only when their command exists. */
export function partsSection(hasNative: boolean): PageSection {
	return {
		heading: "Models and defaults",
		rows: ROWS.filter((row) => hasNative || !row.native).map((row) => ({
			id: `${PREFIX}${row.part}`,
			name: row.name,
			detail: row.detail,
		})),
	};
}

/** The part a home-page row id names, or undefined for any other row. */
export function partOfRow(id: string): ProviderPart | undefined {
	return ROWS.find((row) => `${PREFIX}${row.part}` === id)?.part;
}

/** Opens one part. A native part without its command says so instead of doing nothing. */
export async function runProviderPart(
	host: ProviderManagerHost,
	part: ProviderPart,
	options: ProviderPartOptions,
): Promise<void> {
	if (part === "model") return host.showModelSelector();
	if (part === "effort") return host.handleThinkingCommand();
	if (part === "models") return showModelsPage(host);
	if (part === "shortcuts") return host.showModelsSelector();
	const ran = (await options.runNative?.("modelsettings", part === "check" ? "check" : "")) ?? false;
	if (!ran) host.showWarning(CATALOG_NEEDS_NATIVE);
}
