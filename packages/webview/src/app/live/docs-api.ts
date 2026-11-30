import { DOC_KINDS, DOCS_ROUTES, type DocFile, type DocsIndex } from "@octocodeai/octocode-contracts/docs";
import { isRecord } from "@octocodeai/octocode-contracts/guards";
import { bearer } from "../../access.ts";
import { requestJson, requestJsonIfChanged } from "../../request.ts";
import { scopedRoute } from "../../scope.ts";

function isDocSummary(value: unknown): boolean {
	return (
		isRecord(value) &&
		typeof value.path === "string" &&
		typeof value.kind === "string" &&
		(DOC_KINDS as readonly string[]).includes(value.kind) &&
		typeof value.topic === "string" &&
		typeof value.title === "string" &&
		typeof value.updated === "string" &&
		typeof value.bytes === "number"
	);
}

/** Lists kept for revalidation, one per workspace scope and scratch choice; the oldest goes past the bound. */
const MAX_KEPT_LISTS = 16;
const keptLists = new Map<string, { etag: string; list: DocsIndex }>();

function docsUrl(includeTmp: boolean): string {
	return `${scopedRoute(DOCS_ROUTES.index)}${includeTmp ? "?tmp=1" : ""}`;
}

function keep(url: string, etag: string | undefined, list: DocsIndex): void {
	keptLists.delete(url);
	if (!etag) return;
	keptLists.set(url, { etag, list });
	if (keptLists.size > MAX_KEPT_LISTS) keptLists.delete(keptLists.keys().next().value!);
}

/** The docs library's authenticated reads; the host decides what exists and what may be served. */
export function createDocsApi(access: string) {
	const authorization = bearer(access);
	return {
		/** The last list this page loaded for the current workspace, to show while `docs` revalidates it. */
		cachedDocs: (includeTmp: boolean): DocsIndex | undefined => keptLists.get(docsUrl(includeTmp))?.list,
		/** The current list: the kept one when the host answers 304 to its ETag, else the new one, which is kept. */
		docs: async (includeTmp: boolean, signal?: AbortSignal): Promise<DocsIndex> => {
			const url = docsUrl(includeTmp);
			const kept = keptLists.get(url);
			const answer = await requestJsonIfChanged(
				url,
				kept?.etag,
				{ headers: authorization, signal },
				"Could not load documents",
			);
			if (!answer) return kept!.list;
			const { value, etag } = answer;
			if (!isRecord(value) || !Array.isArray(value.docs) || !value.docs.every(isDocSummary))
				throw new Error("Invalid documents response");
			const list = value as unknown as DocsIndex;
			keep(url, etag, list);
			return list;
		},
		docFile: async (path: string, includeTmp: boolean, signal?: AbortSignal): Promise<DocFile> => {
			const value = await requestJson(
				`${scopedRoute(DOCS_ROUTES.file)}?${new URLSearchParams({ path, ...(includeTmp ? { tmp: "1" } : {}) })}`,
				{ headers: authorization, signal },
				"Could not load the document",
			);
			if (!isRecord(value) || value.path !== path || typeof value.markdown !== "string")
				throw new Error("Invalid document response");
			return value as unknown as DocFile;
		},
		/** The bundled Mermaid script as text; fetched once, when the first diagram needs it. */
		mermaidScript: async (signal?: AbortSignal): Promise<string> => {
			const value = await requestJson(
				scopedRoute(DOCS_ROUTES.mermaid),
				{ headers: authorization, signal },
				"Could not load the diagram renderer",
			);
			if (!isRecord(value) || typeof value.script !== "string") throw new Error("Invalid diagram renderer response");
			return value.script;
		},
	};
}
