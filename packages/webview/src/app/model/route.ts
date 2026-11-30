export type Params = Record<string, string>;
export interface Route {
	name: string;
	params: Params;
}
type Destination =
	| {
			kind: "view";
			view: string;
			params: Params;
			/** The hash named a view that moved: rewrite it to this view's. */ moved?: true;
	  }
	| { kind: "item"; ref: string; mode: "view" | "edit" | "correct" }
	| { kind: "new" };

const ITEM_ROUTE = /^([Bb][0-9]+)(?:\/(edit|correct))?$/;

function decode(text: string): string {
	try {
		return decodeURIComponent(text);
	} catch {
		return text;
	}
}

/** The hash holds the view, its filters and the open item: `#table?state=todo`, `#B12`, `#B12/edit`. */
export function parseHash(hash: string): Route {
	const raw = hash.replace(/^#/, "");
	const q = raw.indexOf("?");
	const params: Params = {};
	if (q >= 0) {
		for (const pair of raw.slice(q + 1).split("&")) {
			if (!pair) continue;
			const i = pair.indexOf("=");
			params[decode(i < 0 ? pair : pair.slice(0, i))] = i < 0 ? "" : decode(pair.slice(i + 1));
		}
	}
	return { name: q < 0 ? raw : raw.slice(0, q), params };
}

export function hashFor(name: string, params: Params = {}): string {
	const parts = Object.entries(params)
		.filter(([, value]) => value)
		.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
	return `#${name}${parts.length ? `?${parts.join("&")}` : ""}`;
}

/** The folder under `.octocode/agent/` that held each kind of the retired RFC and Research views' reports. */
const REPORT_FOLDERS: Record<string, string> = {
	rfc: "octocode-rfc-generator",
	research: "octocode-research",
	brainstorm: "octocode-brainstorming",
};

/**
 * Docs filters for an old RFC or Research link: a named report file opens in Docs, a whole report lists its folder,
 * else the tab's kind.
 */
function reportDocsParams(tab: "rfc" | "research", { id, kind, file, ...rest }: Params): Params {
	const docKind = kind && REPORT_FOLDERS[kind] ? kind : tab;
	if (!id) return { kind: docKind, ...rest };
	const folder = `${REPORT_FOLDERS[docKind]}/${id}/`;
	return file ? { path: `${folder}${file}` } : { kind: docKind, q: folder };
}

/** Views that moved into another: an old link or bookmark lands on the view and filters that replaced it. */
const MOVED: Record<string, { view: string; params: (params: Params) => Params }> = {
	agents: { view: "profiler", params: (params) => ({ panel: "overview", ...params }) },
	rfc: { view: "docs", params: (params) => reportDocsParams("rfc", params) },
	research: { view: "docs", params: (params) => reportDocsParams("research", params) },
	attention: { view: "board", params: (params) => ({ attention: "1", ...params }) },
	// The machine home's sections, carried over by a switch from the home to a workspace.
	sessions: { view: "board", params: () => ({}) },
	repos: { view: "board", params: () => ({}) },
};

/** Profiler panels that merged into another: a link to the old one opens the panel that replaced it. */
const PROFILER_PANELS: Record<string, string> = {
	agents: "overview",
	events: "overview",
	requests: "trace",
	timeline: "trace",
};

/** The panel a retired profiler panel name stands for; absent for a current or unknown name. */
export function movedProfilerPanel(panel: string | undefined): string | undefined {
	return PROFILER_PANELS[panel ?? ""];
}

export function resolveRoute(route: Route, views: readonly string[]): Destination {
	const item = ITEM_ROUTE.exec(route.name);
	if (item) return { kind: "item", ref: item[1].toUpperCase(), mode: (item[2] as "edit" | "correct") ?? "view" };
	if (route.name === "new") return { kind: "new" };
	const moved = MOVED[route.name];
	if (moved && !views.includes(route.name) && views.includes(moved.view))
		return { kind: "view", view: moved.view, params: moved.params(route.params), moved: true };
	if (views.includes(route.name)) {
		const panel = route.name === "profiler" ? movedProfilerPanel(route.params.panel) : undefined;
		return panel
			? { kind: "view", view: route.name, params: { ...route.params, panel }, moved: true }
			: { kind: "view", view: route.name, params: route.params };
	}
	return { kind: "view", view: "board", params: {} };
}
