---
name: research
description: "Conduct primary-source research, multi-angle surveys, technical comparisons, external documentation or API investigations, and cited research notes using parallel read-only researcher subagents. Use when asked to research a topic, compare tools or standards, verify external docs or release behavior, or gather cited evidence."
---

# Research

Lead a bounded, primary-source investigation using read-only `researcher` subagents, then synthesize a grounded answer with inline citations.

## 1. Orient and size the job

Clarify scope before searching only when the goal or constraints are genuinely ambiguous. Ask 1 to 3 concise questions and then proceed. When the goal is already clear, start immediately.

If the topic is unfamiliar, run one quick orientation search to identify the right terminology, version window, and primary sources. Match research effort to the question:

- **Narrow or single-source lookup.** Answer directly or spawn 1 to 2 `researcher` subagents.
- **Broad comparison, survey, or multi-source investigation.** Decompose the question into 3 to 5 non-overlapping sub-questions. Cap concurrency at 2 to 3 parallel workers when running on slower or high-thinking models.

## 2. Fan out in parallel

Spawn concurrent `researcher` subagents through the `subagent` tool with `agent: "researcher"`. Give each subagent a self-contained brief containing:

- One distinct sub-question with clear boundaries so tracks do not duplicate searches.
- The target time or version window.
- Preferred primary sources such as official docs, specifications, source code, release notes, changelogs, or issue trackers.
- A tool budget of 8 to 12 search or read steps, with instructions to stop and return partial verified findings plus `## Gaps` if the budget runs out or sources hit dead ends.

When a required source needs full-page JavaScript rendering or authenticated access beyond static fetch, use browser tooling if available. If subagent spawning is unavailable, run the same decomposed tracks directly in the current session.

## 3. Manage evidence, stragglers, and follow-up

Read subagent results as they arrive and synthesize incrementally instead of waiting blindly for every track.

- **Stragglers.** If most tracks finish and one worker stalls long after the others, stop or drop the straggler and record the missing coverage under `Unresolved` instead of blocking the entire report.
- **Targeted follow-up.** Run at most one focused follow-up pass to resolve specific contradictions or high-impact gaps found in the first pass.
- **Verification pass.** For high-stakes or data-heavy reports, optionally spawn a fresh `researcher` subagent to cross-check key numbers, versions, and factual claims against their primary sources.

## 4. Synthesize and deliver

Ground every claim in primary sources. Prefer exact figures, version strings, dates, and short verbatim quotes over loose paraphrases. Distinguish directly verified facts from inference, and never fabricate citations.

Structure the final output:

- Open with a 2-sentence top-line answer.
- Keep prose tight and attach inline clickable citations (`[label](url)` or `path:line`) to non-trivial claims.
- End with a brief `Unresolved` section whenever sources conflict, data is stale, or gaps remain unverified.

Follow the user's language for the final output. Default to Simplified Chinese while keeping English technical terms, paths, commands, and symbols when the user writes in Chinese. Use English only when the user writes in English, explicitly requests English, or asks for an English-only repository artifact.

Reply concisely in chat by default. Write a cited Markdown research note into the repository when the user or a caller workflow such as `wayfinder` or `find-standards` requests a saved artifact.
