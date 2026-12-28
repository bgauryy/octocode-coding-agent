/** Where a database and its companion files live, and how an open treats the split into workspace files. */
export interface DatabaseLocations {
	file: string;
	/** The transcript mirror's file: the host's path helper puts it beside the machine file. */
	mirrorFile: string;
	archiveDir: string;
	privateParent: boolean;
	/** Opens `file` as the workspace file of this key (`WORKSPACE_FILE`); a file stamped with another key is refused. */
	workspace?: string;
	/** `AgentDb.historySource`; `file` when unset. */
	historySource?: string;
	/**
	 * The machine file's folder of workspace files, named by a host with workspace files on: with it a split machine file
	 * (`schema-split.ts`) opens; without it one is refused, since this host would write workspace rows into it.
	 */
	workspaceDir?: string;
	/**
	 * Given with `workspaceDir`: an open that finds the split pending runs it first, refused while a session row names
	 * another process `running` says still runs (its pid and recorded start time). Without it a pending split is left
	 * for another opener (a writer thread). Not passed to a writer thread: it cannot be cloned.
	 */
	split?: {
		running(pid: number, started: string | null): boolean;
		/**
		 * Given: a split refused because another session's process runs is put off instead. The open keeps the un-split
		 * layout (its `workspaceDir` is unset) and this hears why; without it the refusal is thrown.
		 */
		deferred?(reason: string): void;
	};
}
