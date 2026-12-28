export type Kind = "untrusted" | "private";

/** One piece of text a tool result brought in, as the provenance index remembers where it came from. */
export interface Source {
	kind: Kind;
	/** The tool and where its output came from: `web https://…`, `read ~/…`, `bash curl https://…`. */
	label: string;
	secret: boolean;
	at: number;
	/** The subagent whose report this is, for a source that is one. */
	agent?: string;
}
