/**
 * The full-text indexes of the transcript mirror: `transcript_fts` over the entries of `session_entries`
 * (`queries/transcript-search.ts` files each entry as it is stored), and `compaction_fts` over the summaries of
 * `compaction_summaries` (triggers keep it level, `queries/compaction-search.ts`). Both use the unicode61 tokenizer,
 * which splits paths and identifiers at `/ . - _`, so a file name, a folder or a whole path is a phrase of tokens.
 * A file made before them gets this DDL at its next write and its older rows from the background `repair`; a search
 * never creates or fills them.
 */

const TOKENIZER = "tokenize='porter unicode61 remove_diacritics 2'";

/** `body` is the entry's text, `tool` the tool names and error flag, `paths` the files its calls and text name. */
export const TRANSCRIPT_FTS_COLUMNS = ["body", "tool", "paths"] as const;

/**
 * The entry index. `transcript_fts_keys` maps each index row (`fid`) to its entry by session and position, which a
 * file rewrite or `VACUUM` cannot renumber as it can an implicit rowid; a trigger removes both rows with the entry. An
 * entry with no text still has a key row, so a backfill sees it as done. `transcript_fts_meta` `complete` is `0` while
 * entries stored before the index may be unfiled (a search then says so instead of scanning for them) and `1` once
 * `repair` has filed them all; an index made in an empty file starts complete.
 */
export const TRANSCRIPT_FTS_SCHEMA = `
CREATE VIRTUAL TABLE IF NOT EXISTS transcript_fts USING fts5(${TRANSCRIPT_FTS_COLUMNS.join(", ")}, ${TOKENIZER});
CREATE TABLE IF NOT EXISTS transcript_fts_keys (
  fid INTEGER PRIMARY KEY, session_id TEXT NOT NULL, position INTEGER NOT NULL, UNIQUE(session_id, position));
CREATE TABLE IF NOT EXISTS transcript_fts_meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
INSERT OR IGNORE INTO transcript_fts_meta(key, value)
  SELECT 'complete', CASE WHEN EXISTS(SELECT 1 FROM session_entries) THEN '0' ELSE '1' END;
CREATE TRIGGER IF NOT EXISTS transcript_fts_delete AFTER DELETE ON session_entries BEGIN
  DELETE FROM transcript_fts WHERE rowid IN (SELECT fid FROM transcript_fts_keys WHERE session_id = old.session_id AND position = old.position);
  DELETE FROM transcript_fts_keys WHERE session_id = old.session_id AND position = old.position;
END;
`;

/** The summary index (one row per summary, `rowid` = `seq`), its triggers, and the fill of an older file. */
export const COMPACTION_FTS_SCHEMA = `
CREATE VIRTUAL TABLE IF NOT EXISTS compaction_fts USING fts5(summary, ${TOKENIZER});
CREATE TRIGGER IF NOT EXISTS compaction_fts_insert AFTER INSERT ON compaction_summaries BEGIN
  INSERT INTO compaction_fts(rowid, summary) VALUES (new.seq, new.summary);
END;
CREATE TRIGGER IF NOT EXISTS compaction_fts_update AFTER UPDATE OF summary ON compaction_summaries BEGIN
  DELETE FROM compaction_fts WHERE rowid = old.seq;
  INSERT INTO compaction_fts(rowid, summary) VALUES (new.seq, new.summary);
END;
CREATE TRIGGER IF NOT EXISTS compaction_fts_delete AFTER DELETE ON compaction_summaries BEGIN
  DELETE FROM compaction_fts WHERE rowid = old.seq;
END;
`;

export const COMPACTION_FTS_FILL =
	"INSERT INTO compaction_fts(rowid, summary) SELECT seq, summary FROM compaction_summaries;";
