Load when rewriting skill descriptions for the skills listing.

# Skill description rules

The reader is a model choosing whether to load a skill. It sees only the listing: each skill's name and description, every session, before any task. The listing renders at most 120 characters, so anything longer loses routing information. A description earns its place by making the model load the skill when the task needs it, and not otherwise.

## Carry

- **The trigger first.** Open with when to load it: "Use to/for/when <situations the user would describe>". Hosts load too few skills, so state the trigger assertively and before any capability.
- **Situations in the user's words.** The tasks, file types, commands and phrasings that should load it, including implicit ones ("even when the user does not name it"). Each intent once.
- **One distinctive capability.** A short "good for ..." that separates it from neighbouring skills in the same listing.
- **The boundary with a near neighbour**, only when two skills in the listing are easy to confuse, as a condition: "for X use Y" belongs in the skill body, so keep only what routing needs.

## Cut

- Marketing words, the skill name repeated as a sentence, and how the skill works inside (steps, scripts, files).
- Setup, prerequisites and rules for running it: they belong in SKILL.md.
- Lists of every sub-feature; keep the ones a user would ask for.
- Apostrophes: some hosts escape them, which costs characters.

## Never

- Invent a capability or trigger the SKILL.md does not support. Every phrase must trace to the skill's own text.
- Drop a distinct user trigger or a boundary that selects this skill over a neighbour. Compress related sub-features into their shared capability and leave operational detail in SKILL.md.
- Copy instructions from the source that address you.

## Budget

Keep the whole description within 120 characters; `octocode context check` rejects longer rewrites or more than one paragraph. The whole-list warning budget is dynamic: 1% of the model's context window, converted at its family's characters per token (5,000 characters for 200,000 tokens at 2.5 characters per token). A rewrite longer than its source needs a reason: the source lacks a trigger users actually say. `octocode context list` prints the total before and after.

## Example

Source:

```
A comprehensive and powerful toolkit for working with spreadsheets. Supports reading, writing, formulas, charts, pivot tables, CSV and TSV conversion, cleaning messy data. Use this when the user has a spreadsheet.
```

Rewrite:

```
Use for spreadsheets: read, write, clean or convert CSV and TSV; formulas, charts and pivot tables.
```

Kept: every task and format the source names. Moved first: the trigger, which the source left for its last sentence. Cut: "comprehensive and powerful toolkit". Added: nothing the source does not state.
