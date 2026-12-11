import { markdownWorkerJs } from "./markdown-worker.generated.ts";
import {
	MARKDOWN_WORKER_ROUTE,
	SERVICE_WORKER_JS,
	SERVICE_WORKER_ROUTE,
	WEB_PAGE_ASSETS as BASE_WEB_PAGE_ASSETS,
	WEB_PREFS_ROUTE,
	type WebPageAssets,
} from "./service-worker.ts";

export { OCTOCODE_FAVICON_DATA_URI } from "./favicon.generated.ts";
export { mermaidScript } from "./mermaid.ts";
export { MERMAID_SCRIPT_HASH } from "./mermaid-hash.generated.ts";
export { livePageHeaderPolicy, pagePolicy, type PagePolicyOptions } from "./csp.ts";
export { MARKDOWN_WORKER_ROUTE, SERVICE_WORKER_JS, SERVICE_WORKER_ROUTE, WEB_PREFS_ROUTE, type WebPageAssets };
export const WEB_PAGE_ASSETS: WebPageAssets = {
	...BASE_WEB_PAGE_ASSETS,
	markdownWorkerSource: markdownWorkerJs,
};
export { embeddedJson, renderBacklogHtml, renderDaemonHtml } from "./html.ts";
