/** Whether `baseUrl` points at exactly `host`; a lookalike path or subdomain (`proxy.example/openrouter.ai/v1`) does not match. */
export function matchesHost(baseUrl: string, host: string): boolean {
	try {
		return new URL(baseUrl).hostname === host;
	} catch {
		return false;
	}
}

/**
 * Whether `baseUrl`'s host is one of `domains` or a subdomain of one (`api.cerebras.ai` for `cerebras.ai`). Like
 * matchesHost, a domain named only in the path or inside a longer label (`notcerebras.ai`) does not match.
 */
export function matchesDomain(baseUrl: string, ...domains: string[]): boolean {
	let hostname: string;
	try {
		hostname = new URL(baseUrl).hostname;
	} catch {
		return false;
	}
	return domains.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`));
}

/** Bedrock Runtime's public endpoints, whose model-specific token burndown does not apply to Mantle. */
export function isBedrockRuntimeHost(baseUrl: string): boolean {
	if (!URL.canParse(baseUrl)) return false;
	return /^bedrock-runtime(?:-fips)?\.[a-z0-9-]+\.(?:amazonaws\.com(?:\.cn)?|api\.aws)$/.test(
		new URL(baseUrl).hostname,
	);
}

/** Amazon Bedrock's public inference endpoints, including FIPS, dual-stack and China partitions. */
export function isBedrockInferenceHost(baseUrl: string): boolean {
	if (!URL.canParse(baseUrl)) return false;
	return /^bedrock-(?:runtime|mantle)(?:-fips)?\.[a-z0-9-]+\.(?:amazonaws\.com(?:\.cn)?|api\.aws)$/.test(
		new URL(baseUrl).hostname,
	);
}

/** Whether a model is served by Amazon Bedrock: the Converse API, or any API on a Bedrock inference host. */
export function isBedrockModel(model: { api?: string; baseUrl?: string }): boolean {
	return (
		model.api === "bedrock-converse-stream" || (model.baseUrl !== undefined && isBedrockInferenceHost(model.baseUrl))
	);
}

/** Whether an API id is one of the Responses family, which places no separate workspace breakpoint. */
export function isResponsesApi(api: string | undefined): boolean {
	return api === "openai-responses" || api === "openresponses" || api === "azure-openai-responses";
}
