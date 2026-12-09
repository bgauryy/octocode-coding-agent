/** A model row's provider badge: the provider and, when known, its kind, as in `[openai · subscription]`. */
export const providerBadge = (provider: string, kind?: string): string =>
	`[${kind ? `${provider} · ${kind}` : provider}]`;
