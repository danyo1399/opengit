---
status: implemented
tags: ["#bots", "#knowledge", "#memory", "#markdown", "#tools", "#ux"]
created: 2026-12-29
updated: 2026-12-29
related: [docs/specs/bots/bots.md, docs/specs/app/sqlite-migrations.md]
---

# Bot Tagged Memory Documents with Wikilinks

## Context

Bots need durable, long-form Markdown notes that remain distinct from short standing rules (which are injected into `AGENTS.md`) and reusable skills (whose catalog is listed in `AGENTS.md`). The per-bot knowledge store previously supported only `rule` and `skill` entries, with no document-oriented memory kind, normalized tag model, or internal document linking.

This spec defines a per-bot memory document system backed by the bot knowledge store (`kind = 'memory'`), normalized per-bot tags, and code-aware internal `[[Wikilink]]` resolution and navigation across Desktop and Remote Web, retrieved strictly on demand through dedicated tools (issue #208).

## Goals and non-goals

### Goals

- Support per-bot durable Markdown memory documents with titles, optional summaries, Markdown content, tags, and internal wikilinks.
- Provide explicit per-bot tag creation, listing with counts, assignment, removal, renaming, and deletion.
- Provide short internal wikilinks (`[[Document Title]]` and `[[Document Title|Display Label]]`) between a bot's own memory documents, with atomic link updates on rename.
- Provide full Memory/Tag CRUD, search, tag filtering, and wikilink navigation in both Desktop and Remote Web with synchronized live updates.
- Preserve per-bot owner-scoped privacy and self/owned-direct-sub-bot authorization matching existing rules and skills.

### Non-goals

- Do not restore the removed `remember` / `recall_memories` tools or automatic `## Long-term memory` prompt injection.
- Do not automatically inject memory content or a memory catalog into `AGENTS.md` or the system/persona prompt.
- Do not add shared/profile-wide memories, backlinks, or implicit document creation on link click or read in v1.
- Do not add generic knowledge tools that blur the distinct rule, skill, and memory contracts.

## Functional requirements

- **FR-1** — The bot knowledge store must support a third kind, `memory`, storing each document's title in `name`, optional summary in `description`, and Markdown body in `content`, reusing per-bot ownership, full-text search, timestamps, source-message provenance, and cascade-delete behavior.
- **FR-2** — Every memory document must have a non-empty single-line title, and titles must be unique per bot after NFKC normalization, trimming, internal whitespace collapse, and lowercasing. Existing rule and skill entries must be preserved without lossy backfills.
- **FR-3** — Memory tags must be stored per bot in normalized tag and tag-link tables with cascade deletion on bot, memory, and tag removal. Tag links in v1 must be restricted strictly to `memory` documents owned by the same bot as the tag; cross-bot and non-memory (`rule`, `skill`) links must be rejected.
- **FR-4** — Tag names must strip an optional leading `#`, trim and collapse internal whitespace, preserve display casing in the display name, compute an NFKC/lowercased normalized key for uniqueness and lookup, enforce a 48-character maximum length, and reject newlines, commas, and control characters. Tag strings must not be indexed in the knowledge FTS table; tag filtering must join against the tag-link table.
- **FR-5** — Wikilinks must be stored as raw Markdown (`[[Target]]` and `[[Target|Display Label]]`) and resolved dynamically against the owning bot's memory documents by normalized title. Reading or saving a memory must return structured outgoing-link metadata containing the target, optional display label, resolved document id/title (when matched), and `resolved` / `unresolved` status. Reading or rendering must never auto-create missing target documents.
- **FR-6** — Backend link extraction, rename rewriting, Desktop rendering, and Remote Web rendering must share one code-aware wikilink scanner that skips fenced code blocks and inline code spans, rejects empty or multiline targets, and avoids treating Bash `[[ ... ]]` conditional expressions or JavaScript nested array literals as wikilinks. Rendered wikilinks must perform internal memory navigation only and must never invoke external-link openers or emit raw HTML.
- **FR-7** — Renaming a memory document must atomically update matching `[[Old Title]]` and `[[Old Title|Label]]` wikilinks across all memory documents belonging to that bot using the code-aware scanner, preserving display aliases and leaving code spans and fenced blocks untouched. Unresolved links must remain visibly unresolved.
- **FR-8** — Bots (both Pi-backed and CLI-backed via the MCP bridge) must have six dedicated retrieval tools: `save_memory`, `list_memories`, `get_memory`, `remove_memory`, `list_memory_tags`, and `manage_memory_tags` (`create | add | remove | rename | delete`). Creating tags is explicit and idempotent for duplicates; assigning an unknown tag must return a clear error rather than silently creating it. `get_memory` must accept id, title, or wikilink target and touch `last_used_at`. All six tools must enforce self or owned-direct-sub-bot authorization, mark reads `readOnlySafe` and writes `mutating` with auditing, and render concise transcript summaries.
- **FR-9** — Memory content and memory catalogs must never appear in `AGENTS.md` or automatic persona prompt injection. `AGENTS.md` must include concise static guidance (within the existing guidance word cap) distinguishing short injected Rules from on-demand Memory documents retrieved via `list_memories` / `get_memory`. Memory and memory-tag mutations must never rewrite `AGENTS.md`.
- **FR-10** — Both Desktop and Remote Web Knowledge views must include a **Memories** kind filter alongside All, Rules, and Skills with accurate counts and no binary rule/skill fallback; support memory search, tag filtering, memory create/edit/delete, tag list/create/rename/delete/assign/remove, unresolved-link indicators, and internal wikilink navigation; and stay synchronized via knowledge broadcasts carrying memory and tag state.

## Technical requirements

- **TR-1** — An additive schema v29 → v30 migration must create normalized per-bot tag and tag-link tables, a tag lookup index, foreign keys with cascading deletes, and relational integrity enforcement rejecting cross-bot and non-memory links while preserving all existing v29 rows and FTS integrity.
- **TR-2** — Memory title uniqueness, tag assignment validation, atomic tag-set replacement on `save_memory`, and cross-document wikilink rename rewriting with FTS updates must execute inside single SQLite transactions so failed validations leave zero partial mutations.
- **TR-3** — Memory rows must never be misclassified as rules or skills across DB row mapping, knowledge queries, `AGENTS.md` generation, LRU pruning (which remains scoped strictly to rules), dialogs, IPC/HTTP validation, or UI state.
- **TR-4** — Memory tools must be exposed identically to Pi-backed bots and CLI-backed bots via the shared retrieval tool registry and MCP bridge, enforcing the shared owned-target-bot authorization boundary and redacting mutating tool activity entries.
- **TR-5** — Remote Web HTTP routes and SSE broadcasts must validate knowledge kinds, memory fields, and tag inputs, expose Memory/Tag CRUD and tag filtering, and broadcast synchronized knowledge and tag updates without leaking local paths or unsafe HTML.
- **TR-6** — Verification must include unit tests (normalization, tag validation, shared code-aware wikilink scanner/rewriter, v29→v30 migration, DB invariants, retrieval tool platform, authorization matrix, CLI MCP bridge parity, prompt safety, Remote Web HTTP/SSE routes, and Knowledge navigation state) plus Desktop Electron and Remote Web Playwright E2E tests.

## Constraints

### Functional constraints

- **C-1** — All memory documents, tags, and links stay strictly local to the active profile and scoped to their owning bot (no external service dependency or cross-profile sync).
- **C-2** — Memory documents stay in tool-result role when retrieved by models and are never promoted into high-privilege system or `AGENTS.md` instructions.

### Technical constraints

- **C-3** — Additive SQLite schema v30 migration must preserve backward compatibility with existing v1–v29 databases and pass full migration replay and FTS integrity verification.
- **C-4** — Generated `AGENTS.md` guidance sections must remain within the existing 275-word cap.
- **C-5** — Remote Web remains browser-only and CSP-safe with zero Electron dependencies and no raw HTML injection.

## Acceptance criteria

| Requirement | Verification |
| --- | --- |
| FR-1, FR-2, TR-1, TR-3 | Unit and migration tests verifying v29→v30 upgrade preserving existing rules/skills, fresh v30 schema creation, FTS integrity, non-misclassification of memories, non-pruning of memories, and normalized title uniqueness per bot |
| FR-3, FR-4, TR-1, TR-2 | Unit tests verifying tag normalization/48-char cap/comma+newline rejection, tag CRUD with counts, explicit-join tag filtering separate from FTS, and rejection of cross-bot and non-memory tag links at both transaction and database levels |
| FR-5, FR-6, FR-7, TR-2 | Unit tests verifying the shared code-aware wikilink scanner (aliases, fenced/inline code skipping, Bash `[[ ... ]]` and JS array rejection, multiline/empty rejection), dynamic resolution without auto-creation, and atomic rename rewriting preserving aliases and code |
| FR-8, TR-4 | Unit tests verifying all six memory tools across the retrieval tool platform and CLI MCP bridge, read-only/mutating metadata, unknown-tag errors, `last_used_at` touching, transcript summaries, activity auditing, and the complete self/owned-sub-bot authorization matrix |
| FR-9, C-2, C-4 | Unit and E2E tests verifying concise `AGENTS.md` guidance within the 275-word cap, complete absence of memory content/catalog from `AGENTS.md`, and zero `AGENTS.md` rewrites on memory or tag mutations |
| FR-10, TR-5, TR-6, C-5 | Desktop Electron and Remote Web Playwright E2E tests verifying Memories kind filter/counts, Memory/Tag CRUD, tag filtering, unresolved-link display, internal wikilink navigation, code non-linking, rename link updates, and synchronized live broadcasts |
