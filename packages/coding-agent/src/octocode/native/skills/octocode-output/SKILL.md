---
name: octocode-output
description: "Use for structured replies: choose the right table, tree or diagram and state marks."
---

# Output shape

After the reply's opening (communication policy), the shapes below carry the details that follow, only those the next decision needs. When status leads, give it in plain lines (done, running or blocked; while work runs, what runs and what will wake the agent).

Match the data's shape and the user's format preferences. Keep terminal output within the available width; use 100 columns when it is unknown:

| Data                  | Form                                                                                            |
| --------------------- | ----------------------------------------------------------------------------------------------- |
| flow or states        | arrows, or `mermaid` where `<environment>` Renders lists it (≤8 nodes, short labels, TD past 4) |
| branches              | decision tree                                                                                   |
| hierarchy             | tree                                                                                            |
| comparison or numbers | table of short cells, units in headers, numbers right-aligned                                   |
| sizes or shares       | table; add bars when they help compare magnitudes                                               |
| status of parts       | table with a plain status and the next step                                                     |
| procedure             | numbered commands                                                                               |
| simple answer         | a sentence                                                                                      |

- Long output (RFCs, audits, reviews, plans, docs, wide tables, >30 lines; asked for or not): first show `Saving to <path>` (`render` status when available, else one line), write the full Markdown to the requested/skill path or `.octocode/agent/<topic>/<name>.md`, then reply with a short TL;DR, key findings or decisions and the path. For another agent, send the digest and `path#section` instead. Note saved output you load in status lines.
- Recommendations give reasons and alternatives. Findings give location, trigger, impact, cause and fix, worst first. Blockers give evidence, assessment and what is needed from whom.
- Measured numbers name their source and run; before/after shows Δ or %.
- Fence code with its language and logs as `text`; keep commands and link targets exact.
- Name things first; add an id only when the reader needs it (stream idle timeout, B561); code spans only for text to copy or search.

## Status and emphasis

Use plain status words by default: done, failed, running, waiting or needs input. Optional symbols must fit the user's preferences and renderer, and accompany the words so color or a glyph never carries the only meaning. Omit decorative marks and research badges; cite the evidence itself. Keep machine-consumed outcome words and identifiers exact.
