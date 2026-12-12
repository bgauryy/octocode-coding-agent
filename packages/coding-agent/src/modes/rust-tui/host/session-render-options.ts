export interface SessionRenderOptions {
	updateFooter?: boolean;
	populateHistory?: boolean;
	/** Entry ids of the failed attempts the session retried (`retriedAttemptIds`), found once for all ranges of one rebuild. */
	retriedIds?: ReadonlySet<string>;
	/** The messages of those attempts among the items rendered: they read as retried, not as the turn's failure. */
	retriedMessages?: WeakSet<object>;
}
