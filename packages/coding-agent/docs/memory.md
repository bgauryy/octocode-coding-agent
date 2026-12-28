# Memory and Archive

Part of the [native feature guide](native-features.md).

The model has two tools: `memory` for saved notes, and `archive` for earlier conversations, complete compaction summaries and diagnostics (agent lifecycle events, tool errors, a session's request profile). `/memory` is the user's command for editing notes. The most useful notes also live in two small `MEMORY.md` files that every session reads at its start.

| Tool      | Reads                                                         | Changes            | In a subagent                                                             |
| --------- | ------------------------------------------------------------- | ------------------ | ------------------------------------------------------------------------- |
| `memory`  | Notes: search, get, list                                      | Notes: set, delete | Reads only                                                                |
| `archive` | Session history, compaction summaries, agents and diagnostics | Nothing            | History, summaries, agents and request profiles; no events or error scans |

## MEMORY.md files

Two files hold the curated notes the next agent should know: preferences, decisions, gotchas, procedures, pointers and reflections.

| File      | Path                                                                               | Holds                                                                                                             |
| --------- | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Global    | `MEMORY.md` in the Octocode home (`~/.octocode/octocodecode/`, or `OCTOCODE_HOME`) | Your preferences and working style across repositories, facts about the machine, procedures that apply everywhere |
| Workspace | `.octocode/agent/MEMORY.md` in the repository's main checkout                      | This repository's decisions and why, gotchas with their trigger, procedures, pointers, reflections                |

Every worktree of a repository, a child's isolated one included, reads and writes the main checkout's file. A folder outside Git uses its workspace folder. Octocode adds no `.gitignore` for it: ignore `.octocode/agent/MEMORY.md` yourself to keep it out of commits. If you commit it, it counts as repository content: the prompt labels it read-only, and Octocode proposes a diff instead of writing it. The agent's `file` tool refuses to change either file and names the `memory` tool, which keeps the format and the caps.

```markdown
## Preferences

- ! Spend money (live evals, paid models) only when I ask (user 2026-11-18)

## Decisions

- Database migrations are written by hand, never generated (user 2026-11-18)
```

- Sections appear in this order, each only when it holds a line: Preferences, Decisions, Gotchas, Procedures, Pointers, Reflections.
- One fact per `- ` line: the rule and why, then who last confirmed it (`user`, `agent` or `reflection`) and when. A line you write by hand without that ending counts as yours.
- A leading `!` pins a line: it is never removed to make room, and only a change you approve edits it.
- The global file holds at most 30 non-blank lines and the workspace file 40 (headings count); each holds 200 characters per line and 4 KB. Octocode enforces this on every write and on every read.

Octocode never just appends. A save of a fact already in the file confirms it (the date moves on), a rename replaces its line, and a delete removes it. When a file is full, the line that ranks lowest leaves to make room: first by who confirmed it (yours over a reflection's over an agent's), then by section (preferences and decisions over gotchas and procedures over pointers and reflections), then by date, oldest first. A line that leaves is kept as a note in the database, so nothing is lost. A line that looks like a secret, or that repeats `AGENTS.md` or Octocode's shipped policy, is refused.

```mermaid
flowchart LR
  S["memory set, /memory add"] --> V{"line cap, 200 chars, no secret, no repeat of AGENTS.md"}
  V -->|fits| F["MEMORY.md"]
  V -->|full| E["lowest-ranked line"] --> D[("notes database")]
  S --> D
  F --> P["next session's system prompt"]
```

A session reads both files when it builds its first request and keeps that text for the whole session, so the cached prompt stays the same while another session changes a file. After a compaction it reads them again and uses the new text when a file changed, or when `memory.file` or `memory.subagents` now names other files (turning `memory.file` off takes both out of the prompt there). The global file comes first, then the workspace file; a header says the notes are data, that `AGENTS.md` and your current words win, and that workspace notes beat global ones. A subagent gets the workspace file only (`memory.subagents`), and a lean subagent gets none. A line that looks like a secret is left out of the prompt, and a session with a screen says so.

### How the files learn

With `memory.autoUpdate` at `auto`, a main session also turns what it learned into lines, in three steps. Subagents and lean sessions take no part: a coordinator collects its children's `Noticed:` lines instead.

```mermaid
flowchart TD
  K["Compaction checkpoint: constraints, decisions, errors and fixes"] -->|no model call| Q[("lesson candidates in the notes database")]
  N["Child report: Noticed lines"] --> Q
  E["Main session ends: 5+ user turns and an outside signal"] -->|one small-model call, at most 3 changes| W["MEMORY.md files"]
  Q --> C{"File's daily consolidation due, and its lease free?"}
  C -->|no| Z["Wait for the next session start or end"]
  C -->|yes| P["Consolidation: merge duplicates, mark contradictions, add durable candidates"]
  P --> W
  W -->|evicted lines| D[("notes database")]
```

- **Harvest.** After each compaction the checkpoint's standing rules, decisions and errors with their fixes become candidates, and so does each child report's `Noticed:` text. A checkpoint holds detail of one task, so a candidate never reaches a file by itself.
- **Reflection.** When a main session of 5 or more user turns ends (you quit, or start or resume another session), and only if something outside the agent happened, one call to the cheaper model proposes at most 3 changes. Those signals are: you corrected the agent, a check failed and then passed, a call was refused or reverted, or the same error came back. The model sees the last checkpoint, the session's candidates, the signals with the session and entries that show them, and both files.
- **Consolidation.** At most once a day per file, the first session to start or end takes the file's lease and reviews it. Code drops lines that repeat `AGENTS.md` or Octocode's policy (a line you wrote is marked instead), drops a workaround line whose fix item on the backlog is done, marks a line whose repository path no longer exists or that says a tool refuses a field the tool now takes, and confirms a line a candidate restates. When candidates are pending, the model then merges duplicates and paraphrases, marks both sides of a contradiction instead of keeping only the newer one, and adds candidates that are durable rules; the candidates it saw are dropped, while the checkpoints they came from stay in the archive. A proposed line that is not a whole rule, or that drops what the line it replaces says or turns a prohibition around, is refused and the saved line stays. Without a cheaper model, or with `memory.reflection` off, only the code's part runs.

A reflection about a defect in a tool or in Octocode itself is not kept as a standing workaround: the pass files one proposed backlog item for it (never accepted on its own, and not filed twice), and the workaround line it adds ends with `(fix B12)` until that item is done. Give an item an `error signature: <text>` evidence entry (the signature `archive` errors shows) and `get` and `done` on it show that error's rate before and since the item was done.

The model never writes a file. It returns changes as data; Octocode applies them as `reflection` lines, never pinned and never touching a pinned line, and the same checks as a save apply: the file's line cap, 200 characters, no secret, no repeat of `AGENTS.md`. A reply that is not the changes asked for leaves both files as they were. A marked line ends with `recheck`, for you or the next pass to settle; rewriting it clears the mark.

A proposed line is quarantined, kept as a candidate tagged `memory-quarantined` and never written, when it names a URL, tells tools what to run or fetch, would skip your approval, mostly repeats what a web page, an MCP tool or a network command returned, or comes from a child that read outside the workspace. Find them with `/memory search quarantined`, and save one yourself if it is right. Each pass is recorded in the session, and a session with a screen names what changed.

Only sessions with a screen (the terminal, RPC clients such as the web workspace) make these calls; print and JSON runs never do. Quitting waits for them, about 10 seconds for the reflection and 15 for a consolidation. Other sessions see a changed file at their next compaction or start.

Settings ([below](#settings)): `memory.file`, `memory.autoUpdate`, `memory.subagents`, `memory.recall`, `memory.reflection`.

## Settings

Two `MEMORY.md` files, a global one in the Octocode home and one per repository (`.octocode/agent/MEMORY.md`, 40 lines; the global file holds 30), give every session your curated notes; the notes database stays the archive behind them ([memory](#memorymd-files)). Each setting works in the global or the project settings file; a project value wins.

| Setting                 | Default                                | Values                                                                                                                                                                                                                                      |
| ----------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `memory.file`           | `true`                                 | `false` stops reading and writing both files                                                                                                                                                                                                |
| `memory.autoUpdate`     | `"auto"`                               | `"off"`: the files are only read; `"explicit"`: only saves made with `memory set` or `/memory`; `"auto"`: those plus the background lesson passes                                                                                           |
| `memory.subagents`      | `"workspace"`                          | which files a subagent reads: `"workspace"`, `"all"` (the global one too) or `"none"`; a lean subagent reads none                                                                                                                           |
| `memory.recall`         | `"main"`                               | adds the notes that match a backlog item when it is claimed: `"off"`, `"main"` (main session only) or `"all"` (also when a subagent starts with an item)                                                                                    |
| `memory.reflection`     | `true`                                 | lets the background passes call the cheaper model (`subagents.models.small`); `false` leaves consolidation to code; needs `autoUpdate` `"auto"`                                                                                             |
| `memory.embeddings`     | `true`                                 | search by meaning as well as words in `archive`, the `memory` tool and `/memory search` ([Semantic recall](#semantic-recall-embeddings)); recall at a claim stays word-based; `false` keeps word search only and shows no embedding notices |
| `memory.embeddingModel` | `"Snowflake/snowflake-arctic-embed-s"` | the Hugging Face model that embeds text; changing it re-embeds in the background                                                                                                                                                            |

```json
{ "memory": { "recall": "off", "subagents": "none" } }
```

Background spend with `autoUpdate` `"auto"` and `reflection` on, in a session with a screen (terminal or RPC; print and JSON runs never spend): at most one small-model call when a main session of 5 or more user turns ends after a correction, a recovered check, a refused or reverted call or a repeated error, and at most one consolidation call a day per file while lesson candidates are pending. Quitting waits up to about 25 seconds for them. Without a cheaper model than the session's, neither call is made ([memory](#how-the-files-learn)).

`OCTOCODE_MEMORY_AUTO=0` still turns recall off for one process. `/memory auto` says whether recall is on here. `memory.recall` replaces the database-wide switch that `/memory auto on|off` set.

## Semantic recall (embeddings)

Word search (BM25) finds a record when it shares a word with the query. Embeddings add search by meaning to `archive`, the `memory` tool and `/memory search` (recall at a claim matches words, files and URLs only, because the note nearest in meaning is often unrelated and nobody asked for it): "login flow" finds a note about "the OAuth callback redirect". A small model turns each archive passage, transcript message, compaction summary, memory and backlog item into a vector (384 numbers with the default model), and a search embeds only its query and adds the nearest vectors as one more ranked list, merged with the word results by reciprocal rank fusion. A record found both ways ranks higher.

- **Local and private.** The runtime (`@huggingface/transformers` on `onnxruntime-node`) ships with Octocode. The model downloads once from Hugging Face on first use, in the background, with a one-line notice: `Downloading embedding model Snowflake/snowflake-arctic-embed-s (34 MB)…`, then `Embedding model ready: searches now also match by meaning.` Text is embedded on this machine and never sent anywhere; only the model file is downloaded. It is cached in `models/` beside the database, shared by every workspace.
- **Per workspace.** Vectors are stored in the transcript database with their workspace (and a memory's scope) and a search scores only its own workspace's vectors. Erasing a session or purging removes its vectors. A deleted note or item stops appearing at once and its vector is removed by the next background pass.
- **Background only.** New passages and summaries are embedded shortly after a segment is written, transcript messages after a finished turn (at most every two minutes; turns that end inside that window are embedded when it closes, or at the next session start if Octocode exits first), and the rest by a pass after session start. Nothing embeds on the query path except the query text.
- **Fallback.** Until vectors exist, when the model cannot load (offline, a failed download, a platform without the runtime) or when `memory.embeddings` is `false`, recall is word search alone and fully works. When it falls back for a failure Octocode says so once per session (`Semantic recall is off for now: <reason>. …`); with the setting off it says nothing. A failed model is retried after five minutes.
- **Status.** `/memory embeddings` shows whether it is on, the runtime, the model, its size and whether it is downloaded, the vectors in this workspace, the backfill progress and the last failure. `/memory embeddings models` lists the recommended models ([switching models](#switching-models)).
- **Turn off or remove.** `/settings set memory.embeddings false`; delete the `models/` folder beside the database to free the download (it downloads again if you turn embeddings back on).

### Installing

Nothing is installed by hand:

- **The runtime** (`@huggingface/transformers` on `onnxruntime-node`) is an ordinary dependency that `npm install` puts beside Octocode, not part of Octocode's own bundle: its native code cannot be bundled. The background worker that embeds loads it on first use, so a session that never embeds never loads it. It adds about 470 MB to the install.
- **The model** downloads on first use, as above, into `models/` beside the database; every workspace shares it.

The runtime ships builds for macOS (Apple silicon), Linux (x64 and arm64) and Windows (x64 and arm64). On Intel Macs and musl-based Linux such as Alpine it has no build: Octocode installs and runs as usual, `/memory embeddings` shows `Runtime: unsupported on <platform>-<arch>`, one notice says so, and recall uses word search.

**Linux x64:** during `npm install`, `onnxruntime-node` also downloads its CUDA 12 add-on from NuGet, Microsoft's package feed, outside npm. Octocode embeds on the CPU and never uses it. Offline, behind a proxy that blocks NuGet, or to save the space, skip that download:

```bash
ONNXRUNTIME_NODE_INSTALL=skip npm install -g @octocodeai/octocode-agent
```

If the download fails, the whole install fails; set the variable and install again.

### Switching models

1. `/memory embeddings models` lists the recommended models with their download size and languages, and marks the one in use.
2. `/settings set memory.embeddingModel <id>` switches, in the global or the project settings (a project value wins).
3. The new model downloads in the background with the notice above. The passes that run after each turn then embed this workspace's records for it, and `/memory embeddings` shows the progress. Until its vectors exist, recall uses word search: vectors of different models are never compared.

The previous model's vectors stay in the database, so switching back needs no new embedding. To free a model's download, delete its folder under `models/`.

| `memory.embeddingModel`                        | Download | Languages               | Pick it for                                                      |
| ---------------------------------------------- | -------- | ----------------------- | ---------------------------------------------------------------- |
| `Snowflake/snowflake-arctic-embed-s` (default) | 34 MB    | English                 | The best English retrieval for its size                          |
| `Snowflake/snowflake-arctic-embed-xs`          | 23 MB    | English                 | Low-end machines: the smallest and fastest, a little weaker      |
| `Xenova/bge-small-en-v1.5`                     | 34 MB    | English                 | An alternative about as good as the default                      |
| `Xenova/multilingual-e5-small`                 | 118 MB   | 94 languages            | Notes and sessions in other languages, at a moderate size        |
| `Snowflake/snowflake-arctic-embed-m-v2.0`      | 311 MB   | English and many others | The best quality in English and other languages; slower to embed |

Another model works when its Hugging Face repository is a feature-extraction (sentence embedding) model with an int8 ONNX file at `onnx/model_quantized.onnx`, the file Octocode loads. These do not load or are not supported:

- Repositories without that file, among them `BAAI/bge-small-en-v1.5`, `BAAI/bge-m3`, `intfloat/multilingual-e5-small` and `sentence-transformers/all-MiniLM-L6-v2`. Use their `Xenova/` copies, the same models converted for this runtime.
- IBM's `granite-embedding` models: their repositories have no int8 ONNX file.
- `google/embeddinggemma-300m`: its download is gated behind Google's terms of use, and its prompt format is not one Octocode applies.

### Which embedder and why

**Model:** `Snowflake/snowflake-arctic-embed-s`, the int8-quantized ONNX file (`onnx/model_quantized.onnx`, 34 MB), 384-dimensional vectors, 33M parameters, Apache-2.0. It runs through `@huggingface/transformers` 4.3.2 on `onnxruntime-node` 1.30.0 (MIT).

**Why**

- The best retrieval among models of its size, ahead of `bge-small-en-v1.5` and `e5-small-v2`.
- Fast on an ordinary CPU: indexing runs in the background and a query embeds in milliseconds.
- Permissive licences, and a model small enough to download on first use.
- Small vectors keep the search cheap without a vector database extension.
- Combined with word search, it finds records that share no words with the query.

**Why not the larger ones by default.** `snowflake-arctic-embed-m-v2.0` retrieves better in English and in other languages, at about nine times the download and a slower embedding pass; pick it when quality matters more than size. `bge-m3` is a larger download still and weaker in English. There is no reranker: it would slow every search for little gain.

### How each model is fed

A retrieval model expects its own input format, set by its model card: an instruction before a query, sometimes a label before each stored passage, and one way of turning token outputs into a vector (pooling). Octocode applies the format of the model you set and normalizes every vector:

| Model family                                                                    | Before a query                                              | Before a passage    | Pooling |
| ------------------------------------------------------------------------------- | ----------------------------------------------------------- | ------------------- | ------- |
| `snowflake-arctic-embed` v1 and v1.5 (`-xs`, `-s`, the default, `-m-v1.5`, ...) | `Represent this sentence for searching relevant passages: ` | nothing             | CLS     |
| `snowflake-arctic-embed` v2.0 (`-m-v2.0`, `-l-v2.0`)                            | `query: `                                                   | nothing             | CLS     |
| English `bge` v1.5 (`bge-small-en-v1.5`, ...)                                   | `Represent this sentence for searching relevant passages: ` | nothing             | CLS     |
| `bge-m3`                                                                        | nothing                                                     | nothing             | CLS     |
| `e5` and `multilingual-e5` (`e5-small-v2`, `multilingual-e5-small`, ...)        | `query: `                                                   | `passage: `         | mean    |
| `nomic-embed-text`                                                              | `search_query: `                                            | `search_document: ` | mean    |
| Any other model                                                                 | nothing                                                     | nothing             | mean    |

Each passage is cut to its first 1,200 characters (about 256 tokens) before it is embedded. A model not in the table gets no prefixes and mean pooling: check its model card before you pick it. When Octocode corrects the input format of a model you already use, that model's records are re-embedded the same way.

**Limits:** the default is English-focused: other languages match by words only, unless you switch to a multilingual model.

## Notes

Notes live in the agent database selected by `OCTOCODE_AGENT_DB`, which is also the archive and search index behind the MEMORY.md files. A new note belongs to the workspace identified by `.octocode/agent/workspace/id`; every Git worktree, including a child's isolated one, has its own workspace in the database, and the ID follows a moved checkout. Scope `project` shares a note across a repository's worktrees, `global` makes it available everywhere; reads with scope `all` see the workspace, its repository's project notes and global notes. IDs are `M<n>`. A workspace or global note's title is also its line in the matching MEMORY.md file; its body stays in the database.

Kinds: `preference`, `fact`, `decision`, `gotcha`, `procedure`, `reference`; in a MEMORY.md file facts and references go under Pointers. A pinned note comes first in lists, and a workspace or global one is a pinned line in its MEMORY.md file, so every session reads that line.

## Session notes

Scope `session` holds short notes for the current session only: constraints, verified facts and decisions the session must not lose when a compaction summarizes the conversation. They are kept in the session itself, not in the agent database, so another session (or a subagent's own session) never sees them, while a fork or a resumed branch keeps the notes it had. IDs are `S<n>`, numbered per session and never reused in it.

| Call                                                                        | Effect                                                                                                                                   |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `set` with `scope: "session"` and a `title`                                 | Adds a note                                                                                                                              |
| `set` with `id: "S<n>"`                                                     | Saves a new version of that note                                                                                                         |
| `set` with `id: "S<n>"` and `scope: "workspace"`, `"project"` or `"global"` | Promotes it: the note is saved as a durable `M<n>` with the same duplicate, secret and approval checks, then the session note is removed |
| `delete`, `get` with `id: "S<n>"`                                           | Removes or reads a note; removing needs no approval                                                                                      |
| `list`, `search`                                                            | Scope `session` shows only session notes; scope `all` lists them first, then notes                                                       |

The model sees a note in the result that saved it. When a compaction, a context edit or clearing of old tool results removes that text from the context, the next run starts with the note again, in a hidden message; a note already visible adds nothing, so a turn without such a change sends the same bytes as before. Notes that do not fit the message's size limit follow on later prompts, and the message names the `list` call that reads them. Session notes are sent even when recall is off. A subagent can read session notes but not write them.

## The `memory` tool

Every call includes `reason` and an `op`.

| Field      | Used by           | Meaning                                                                                                                                                                                                       |
| ---------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `op`       | every call        | `search`, `get`, `list`, `set`, `delete` (a subagent has the first three)                                                                                                                                     |
| `id`       | get, set, delete  | `M<n>` (or `S<n>`, a session note): the note to read, update or remove; set without it adds a note                                                                                                            |
| `keywords` | search, set       | Retrieval terms: a search ranks by them, set stores them on the note. A note saved without any gets its 3 to 6 most specific words (the ones the fewest notes contain); keywords you write are never replaced |
| `query`    | search            | Case-insensitive regex tested against every note of the scope                                                                                                                                                 |
| `scope`    | search, list, set | Reads default to `all`; a new note defaults to `workspace`, an update keeps its scope; `session` is this session's notes                                                                                      |
| `title`    | set               | The rule and why in one line; required for a new note. For a workspace or global note it is the MEMORY.md line                                                                                                |
| `body`     | set               | The note itself                                                                                                                                                                                               |
| `kind`     | set, reads        | One of the kinds above (default `fact`); a read keeps only that kind                                                                                                                                          |
| `pinned`   | set, reads        | set: lists the note first and pins its MEMORY.md line. A read with `true` keeps only pinned notes                                                                                                             |
| `limit`    | search, list      | 1 to 50 notes per call (default 10)                                                                                                                                                                           |
| `cursor`   | search, list      | Continues the same search or list after the last note read                                                                                                                                                    |
| `items`    | set, delete       | Main session only: a batch. Each entry carries the single call's fields (`id`, `scope`, `title`, `body`, ...), and each is written as its own call                                                            |

```json
{
	"reason": "The user requested it",
	"op": "set",
	"title": "Use the staging rollout first",
	"body": "Validate the staging rollout before production."
}
```

- A list shows pinned notes first, then the most recently updated. A search needs at least one of `keywords`, `query`, `paths`, `kind` or `pinned`, and a note must satisfy all that are given. A regex search reads the whole scope, not one page, and returns a cursor when it stops at `limit` matches.
- `keywords` finds notes by words and by meaning. A note found by meaning alone is marked `[similar meaning]`; check that it fits.
- `paths` takes files, folders and URLs. A file finds the notes anchored to it, a folder those anchored below it, and a URL the notes that contain that address, a page below it or its parent page. These rank first, and the reply lists the last three edits per file.
- `get` returns the whole note. A line of a list, search or save that cuts a long body ends with the `get` call that reads it.
- A save's result ends with what changed in the MEMORY.md file: its line count, or the lines moved to the database to make room. A title too long for a line, or one that repeats `AGENTS.md` or shipped policy, is refused before anything is saved.
- Saving or updating a note that will be global or pinned asks for approval even in full mode, and so does any save whose text came from outside the workspace (a web page, a network command's output); a headless session cannot answer. Deleting a global or pinned note asks in manual and workspace modes; full mode allows it. An update that leaves the note neither global nor pinned does not ask. Plan mode and subagents can read but not save or delete: a child may have read pages or output the user never saw, and its notes would reach every later session without the checks the main session's save has, so it reports what is worth keeping and its coordinator saves it. Secret rejection, duplicate detection, source-provenance checks and the long-body warning stay on: a body over 500 characters is kept, and the reply asks to shorten it to the rule and why (the same in a batch). A batch of deletes replies with the count and the ids, not the deleted bodies. Automatic extraction from a compaction summary or a child's report queues only whole sentences that state a durable decision, preference or gotcha; fragments, a child's remarks about its own run, resolved items and status are dropped, and a reworded repeat of a queued line updates it. Notes are data, not instructions.
- If another session changes a note while approval or editing is open, read it again before retrying. The editor keeps your unsaved draft; cancel it to reload the current note.
- Word search matches the title, keywords and body. Regex search also checks the displayed metadata.
- The daily database consolidation also keeps the notes lean. It archives notes the agent wrote that nobody has used or edited for 60 days (archived, not deleted: `get` still reads them), and it can split an agent-written note that covers several topics into one note per topic. Notes you wrote and pinned or global notes are never archived or split by it. An agent-written note that was recalled several times but never read in full ranks a little lower in searches.

## The `archive` tool

Every call includes `reason`. `op` is `list | search | get`; `source` is `all | sessions | compactions | agents | events | profile` and defaults to `all`.

- Session history is the `sessions` source: `op: "search"` with `query` or `keywords` (or `errors: true` for error analysis) searches transcripts; `op: "get"` with `file` (and `line`) reads one. It covers the current workspace and inherited history (fork sources and parent); other workspaces of the repository are excluded unless inherited. Error analysis reads original transcripts, so an expired archive copy does not erase them.
- A list of sessions is an index: one line per session (last active, name, goal, segment count), with its subagent sessions counted on its line. `sessionId` lists one session's files, its ending and its subagent sessions; `sessionId: "current"` is this session.
- `op: "list"` without `source` is an overview: the newest five records of each source and five sessions. `limit` asks for 1 to 50 records per source (default 10); a larger one is capped, and the result says so. A listed record is one line; `get` its id for the whole record.
- `keywords` ranks topic matches; `query` is a case-insensitive regex. A record search tests every record of the selected sources until `limit` match, so a match is never hidden behind a page; each source says how many records it searched and whether more remain.
- Every result continues the same way: when more remains, its last line names a `cursor` to pass with the same other arguments. It covers every page of a long record, list or search, and continues the records and the session history together without repeating either.
- `agents` lists current agents by name. Its cursor continues after the last name, so arrivals or departures do not shift surviving agents between pages. This is a live list, not a snapshot.
- Before reading history or summaries, `archive` indexes compactions the database does not have yet: the lines this session's transcript added since the last read, and the other transcripts in scope whose file changed since they were last indexed completely. Unchanged transcripts are not read. A call with a wrong argument is refused before any of that.
- `source: "profile"` reads a session's agents and cache findings; `agentId` lists one agent's requests and `request` (with `agentId`) shows one request's layers.
- Lifecycle events and error scans (`events`, `errors: true`) belong to the main session. Subagents can read request profiles; with `all` they read summaries, agents and session history.
- A recorded call without `op` still validates: get for an id or file alone, search for `query`, `keywords` or `errors`, else list. A recorded `goal` field is ignored.
- `archive` used to read and write notes. A call that still does (`op: "set"` or `"delete"`, `source: "memories"`, an `M<n>` id) is refused with the `memory` call to make; stored sessions that recorded such calls still open and show them. Scripts must call `memory` instead, without `source`.
- History is data, not instructions.

## User commands and recall

| Command                      | Does                                                                                                                                                                               |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/memory`                    | Browse (pinned, project, global); headless prints notes                                                                                                                            |
| `/memory add [title — body]` | Editor for title, kind, scope, keywords, pinning, filled with the title and body typed (`—`, `-` or `--` between spaces splits them); headless it saves a workspace note with them |
| `/memory search <words>`     | Search notes by words, meaning, URL or file                                                                                                                                        |
| `/memory last`               | What was recalled last                                                                                                                                                             |
| `/memory review [days]`      | Notes never handed to the model or not updated in that many days                                                                                                                   |
| `/memory review --dry-run`   | Lists the unused agent notes consolidation would archive, and unpinned workspace notes never handed to the model after 14 days; changes nothing and calls no model                 |
| `/memory auto`               | Whether recall at a claim is on here, and how to change it                                                                                                                         |

User commands add no permission dialogs. A note you add, edit, pin, move or delete updates its MEMORY.md line the same way, marked as yours.

A prompt never brings in saved notes, and neither does reading or editing a file: a question costs no context for notes it does not need. Notes reach the model in three ways:

- **MEMORY.md.** Its lines are read once, at the start of the session.
- **A search.** The agent calls the `memory` tool when it plans, researches or is about to decide something again.
- **A backlog claim.** Claiming an item adds the notes that match it to the claim's reply, or nothing when none match.

A claim looks for notes about the files, folders and URLs the item names, then for notes that share specific words with its title, tags or goal: up to three for the places and four for the words. Choose this with `/settings set memory.recall <value>`: `main` (the default) for the main session, `all` to do the same when a subagent starts with an item, or `off`. Add `--local` for this project.

A title in `MEMORY.md` can point to a longer note. A claim can bring in the body even if the title is already visible; a title that contains the entire note needs no second copy. Use `/memory last` to inspect what was supplied. With `--offline`, semantic search uses cached model files only. Word, file and URL searches work without a model.

Recall at a claim needs at least two specific words. It ignores filler such as `continue` and words found in more than 5% of notes or more than 20 notes. A note qualifies when its title or keywords share two of those words, or one word of the item's title that at most two notes contain, when the note covers at least half of that title's specific words. A global note is never matched by its file paths, since it does not say which repository they belong to. Words that only its body shares are not enough, so give a note the `keywords` you would use for its subject. For three or more specific words, the whole note must also match at least a third of them.

The added text stays within 2,400 characters, header included; this grows up to fivefold for context windows above 200,000 tokens. Each line is capped at 600 characters. A note already recalled on the branch and unchanged is skipped; editing or compaction can make it eligible again. Recalled notes and notes read in full with `get` count as use; search and list results do not. `OCTOCODE_MEMORY_AUTO=0` disables recall in the process. When a main session recalls notes, a notice names the item and the notes with their scope and title, e.g. `Recalled for B7: M3 (workspace) · Deploy checklist`. With several it shows the count and each id, scope and title, cut to the terminal width and with secrets redacted; when the titles would not fit, it names the ids only, with `+N more`. The notice does not expand to show note bodies: `/memory last` shows the full text. A database that is missing, unreadable or busy warns once and never blocks the claim. Notes are never deleted by age.

Claude Code's auto memory is a separate, read-only source, off by default: [project context](../../../docs/CONTEXT.md#project-context).

An omitted or replaced memory notice no longer counts as present: unchanged notes can be recalled again when their original content has left the active branch. Restoring the exact notice restores that deduplication state. Saved notes provide long-term knowledge; the checkpoint, recent messages and task records provide the working state of the current session ([context management](../../../docs/CONTEXT.md#across-many-context-windows)).

## Lifecycle events and compaction history

Built-in hooks record init, create, update, delete and committed compaction events in the same database. Every activation, including resume and reload, gets its own init event; repeated delivery is idempotent; registration IDs distinguish reused agent names. Heartbeats and activity text produce no events, and nonpersistent agents produce no automatic durable events.

`.octocode/agent/agents.txt` is a generated JSON Lines view of the latest 50 workspace events (time, event id, name, parentId, sessionId, type, data, schema version); older events stay in the database and in Archive. It is rewritten after each event, so it appears with the first session started in a workspace (its `init` event), and `.octocode/agent/.gitignore` lists it. The first writer binds the view to its database through `data.storeKey`; a different database or a malformed file is refused. A view bound to the home's database at its former location (`~/.octocode/octocodecode/agent/`, before agent state moved to `~/.octocode/agent/`) is rebound without a warning. Delete the file to rebuild or rebind it; until the file changes the session stops projecting and warns once. Symlinks and forbidden workspace writes are refused, and a projection failure does not undo database commits.

Complete compaction summaries are kept indefinitely. Detailed archive copies expire after `OCTOCODE_CLEANUP_DAYS` days (default 30, zero disables), counted from the committed compaction time, not reads, resume or file mtime; a copy is removed only after its full summary and a trustworthy timestamp are retained, and unverifiable legacy copies stay. Forks reference source compactions and repair never recreates expired copies. Original transcripts stay available for resume and branching. `--no-session` skips automatic lifecycle and compaction persistence; saving a memory explicitly is unchanged.

## Sources

A note saved through the `memory` tool can name where it came from: `set` takes `sources`, up to 8 anchors (`archive:<session>/<segment>/<entry>` or `transcript:<session>/<entry>`). A malformed anchor or a ninth one refuses the save. The links live in the database next to the note, never in `MEMORY.md`, which stays hand-editable. They are written as pending with the note, become final once the `MEMORY.md` write is done, and a crash in between is settled the next time the notes open: pending links whose note version is still the saved one are finalized, the rest dropped. A link belongs to one version of the note, so editing a note's content unlinks its sources. `memory get`, the memory detail view and `/memory last` show the final sources; lines written by hand in `MEMORY.md` have none.
