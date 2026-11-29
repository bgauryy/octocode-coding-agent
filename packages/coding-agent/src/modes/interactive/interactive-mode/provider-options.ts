import type { ProviderSourceEnvironment } from "../../../core/provider-sources/types.ts";

/** The parts of `/providers` beyond one provider: the commands `/model`, `/models`, `/effort` and `/modelsettings` open them. */
export type ProviderPart = "model" | "models" | "shortcuts" | "effort" | "catalog" | "check";

export interface ProviderPartOptions {
	/** Runs a native command (`modelsettings`, with `check` as its argument); set only when the native `modelsettings` command exists: its presence is what shows the catalog and credential-check rows. */
	runNative?: (name: string, args: string) => Promise<boolean>;
	/** The part to open before the home page shows, as the command that opened `/providers` asked. */
	part?: ProviderPart;
}

export interface ProviderManagerOptions extends ProviderPartOptions {
	/** Where to look for sources and detected tools; tests point it at a temporary home. */
	sourceEnvironment?: ProviderSourceEnvironment;
	/** Close after the named provider's page instead of continuing to the list; the caller shows its own list. */
	detailOnly?: boolean;
	/** Why the page opened by itself (no usable model at start): shown in the title, with `+ Provider` focused. */
	intro?: string;
	/** Keys that close the page that opened by itself, each handed on (a `/` typed at start goes to the editor); `note` says so on the page. */
	introClosesOn?: { test(data: string): boolean; onClosed(data: string): void; note: string };
}
