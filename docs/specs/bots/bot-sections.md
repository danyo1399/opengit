---
status: implemented
tags: ["#bots", "#sqlite", "#migrations", "#remote", "#events", "#ux"]
created: 2026-12-26
updated: 2027-01-03
related: [docs/specs/bots/bots.md, docs/specs/app/sqlite-migrations.md, docs/specs/app/event-bus.md]
---

# Collapsible, reorderable bot sections

## Context

Users with many profile-scoped AI bots currently see a single flat Bots list on both desktop and Remote Web, ordered by pinned top-level bots followed by recency. As the number of assistants grows across projects, domains, and workflows, a flat list becomes noisy and makes it difficult to organize bots, group related assistants, or fold away inactive ones.

This spec defines profile-scoped, collapsible, reorderable bot sections with built-in **Pinned** and **Ungrouped** behavior, sub-bot ownership rules, shared persistence, live desktop ↔ Remote Web synchronization, and accessible interactions across both clients (see [issue #125](https://github.com/danyo1399/opengit/issues/125)).

## Goals

- Allow users to create, rename, reorder, collapse/expand, and delete named bot sections scoped to the active profile.
- Allow top-level bots to be assigned to at most one custom section (or Ungrouped), with consistent section ordering and built-in **Pinned** / **Ungrouped** visibility rules.
- Keep sub-bots parent-owned so they always render beneath their parent within the parent's section rather than as independently grouped items.
- Persist custom sections, bot assignments, and built-in section collapse state profile-side in SQLite and synchronize all changes live across desktop windows and Remote Web clients.
- Provide full parity across desktop and Remote Web (including mobile touch-friendly workflows without depending on drag-and-drop) while preserving Remote Web's strict Content Security Policy.

## Non-goals

- Multi-section membership or tag-based grouping for a single bot (each top-level bot belongs to at most one custom section).
- Manual bot reordering within a section (existing pinned/recency ordering applies within every section).
- Nested custom sections (sections are one level deep).
- Independent section assignment or pinning for sub-bots.
- Deleting bots when a section is deleted.
- Per-device collapse state stored in browser `localStorage` (collapse state is profile-scoped so desktop and Remote Web stay synchronized).

## Functional requirements

- **FR-1** — Each custom section must have a non-empty trimmed display name of at most 60 characters that is unique case-insensitively within the active profile; creating a section without an explicit name must generate the next available default name (`New section`, `New section 2`, `New section 3`, …).
- **FR-2** — Sections must be displayed in the deterministic order: built-in **Pinned** first (when visible), followed by custom sections in user-defined order, followed by built-in **Ungrouped** last (when visible). Within each section, bots must preserve existing recency ordering (`lastMessageAt` or `createdAt` descending, tie-breaking by `updatedAt` then `createdAt` descending).
- **FR-3** — Built-in **Pinned** must appear at the top of the list whenever at least one top-level bot is pinned, and must be omitted when no top-level bot is pinned. Pinned bots must render only in **Pinned** while pinned while retaining their stored custom section assignment so unpinning returns them to their assigned section (or **Ungrouped**).
- **FR-4** — Dragging a pinned top-level bot onto a custom section or **Ungrouped** must move the bot to that target section and unpin it atomically. Changing a pinned bot's section via the **Move to section** menu/sheet must update its stored section assignment while keeping the bot pinned and displayed in **Pinned** until unpinned.
- **FR-5** — Built-in **Ungrouped** must appear as the final section whenever at least one custom section exists (even if Ungrouped is empty, so it remains a drop target) or when **Pinned** is visible. When no custom sections exist and no top-level bots are pinned, the list must preserve the existing flat headerless bot list.
- **FR-6** — Built-in **Pinned** and **Ungrouped** sections must support persisted collapse/expand state and must reject rename, delete, and reorder operations (and omit those actions from their UI controls).
- **FR-7** — Custom empty sections must remain visible with a subtle empty/drop placeholder and must not be automatically deleted.
- **FR-8** — Each top-level bot must belong to at most one custom section (`groupId: string | null`) and start **Ungrouped** (`null`) on creation. Assigning a team member (sub-bot) to a section must be rejected; live team members inherit their team leader's section destination (**Pinned**, custom section, or **Ungrouped**) and render inside their team leader's collapsed-by-default expandable sub-bot group as plain rows (no tinted container fill or inset accent rail) on flush full-width rows with sub-bot avatars aligned to their parent's avatar column (sorted by recency, ignoring `pinned`, without independent pinning, dragging, section assignment, or top-level counting) while continuing to inherit their team leader's custom section context in `AGENTS.md` and remaining accessible from their leader's **Members** sub-view. Deleted/left team members must remain excluded from the main Bots list.
- **FR-9** — Deleting a custom section must never delete any bots or conversation history; all bots assigned to the deleted section (including pinned bots whose stored assignment referenced that section) must become **Ungrouped** (`groupId = null`). Deleting a non-empty custom section in the UI must ask for confirmation explaining that bots will move to **Ungrouped**.
- **FR-10** — Section headers must show a collapse chevron with accessible expanded state, section name, top-level bot count (excluding sub-bots from header counts and delete-section confirmation counts), and aggregated unread and busy/waiting status indicators across both top-level bots and their sub-bots. Collapsing a section must hide its bot rows (including expanded parent-owned sub-bot groups) while preserving aggregated unread counts and running/waiting indicators on the header; re-expanding the section must preserve each parent's session-local sub-bot group expansion state.
- **FR-11** — Desktop UI must provide a discoverable **New section** action with immediate inline naming, inline rename (`Enter` commits, `Escape` cancels, blur commits valid changes or reverts empty input, rejecting empty/duplicate names with feedback and restoring the original name), custom section header hover/menu actions (**Rename**, **Move up**, **Move down**, **Delete section…**) plus a drag handle and keyboard reorder support, drag-and-drop bot assignment onto sections, and a top-level bot context menu **Move to section** submenu listing custom sections and **Ungrouped** with the current section checked and disabled.
- **FR-12** — Remote Web UI must render the same section hierarchy, counts, collapse/expand controls, and aggregated indicators, and provide **New section**, inline rename, touch-friendly section action sheets (**Rename**, **Move up**, **Move down**, **Delete section…**), and touch-friendly **Move to section** sheets for top-level bots so mobile viewports never depend on drag-and-drop, while also supporting pointer drag-and-drop on desktop viewports.
- **FR-13** — All section mutations (create, rename, delete, reorder, collapse/expand, bot assignment) performed in desktop or Remote Web must synchronize live to all open desktop windows and connected Remote Web clients without reloading, and persist across restarts and browser reloads.
- **FR-14** — When the profile's Bots database is in degraded mode, all section and assignment mutations must be disabled in both UIs and rejected server-side with the existing degraded database banner and error behavior.
- **FR-15** — Each top-level bot assigned to a custom section must include its custom section name in its generated `AGENTS.md` instruction file in both YAML frontmatter (`section`) and its identity intro sentence (`You belong to the "<section>" section.`). **Ungrouped** bots (and bots whose assigned section was deleted) must omit both; built-in **Pinned** is UI state and must never be rendered as a section (a pinned bot retains and renders its stored custom section, if any). Sub-bots must inherit their root parent bot's custom section in `AGENTS.md` (omitted when the parent is Ungrouped) while keeping their existing parent frontmatter and sub-bot identity note unchanged. Moving a bot to/from a section, renaming a section, or deleting a section must refresh `AGENTS.md` for every affected top-level bot and all of its sub-bot descendants, whereas creating a section, reordering sections, collapsing/expanding sections, or pinning/unpinning bots must not rewrite `AGENTS.md` unless the rendered section name changes (see [issue #161](https://github.com/danyo1399/opengit/issues/161)).

## Technical requirements

- **TR-1** — Section persistence must be added as the next forward-only, replay-safe `bots.sqlite` schema migration (v16 → v17), creating a `bot_groups` table (`id`, `name`, `position`, `collapsed`, `created_at`, `updated_at`) with a case-insensitive unique name index, a profile-scoped `bot_ui_state` key-value table for persisting built-in **Pinned** and **Ungrouped** collapse flags, and a nullable `bots.group_id` foreign key (`REFERENCES bot_groups(id) ON DELETE SET NULL`). The migration must preserve all existing bots, messages, attachments, knowledge, pins, and settings.
- **TR-2** — Custom section positions must remain dense and deterministic (`0..N-1`) after creates, reorders, and deletes. Reorder operations must validate a complete permutation of all custom section IDs in the profile (rejecting missing, extra, duplicate, or built-in IDs) and apply all position updates atomically in a single transaction.
- **TR-3** — Shared bot list contracts must expose `groupId: string | null` on bot summaries and include ordered custom sections plus built-in section collapse state in list queries and live `bots:list` broadcasts (and sanitized Remote Web payloads without exposing local filesystem paths or secrets). Render section destinations and section view-models must be derived through a single shared pure helper consumed by both desktop and Remote Web.
- **TR-4** — The main Bots API and authenticated Remote Web HTTP API must expose validated operations for creating, renaming, deleting, reordering, and toggling collapse on sections, and assigning/moving top-level bots (including atomic move-and-unpin), emitting live `bots:list` updates over the main-process event bus and Remote Web SSE stream after every successful mutation. Remote Web routes must enforce existing cookie authentication, same-origin CSRF checks, input validation, and sanitized error responses.
- **TR-5** — Remote Web section UI must strictly adhere to Remote Web's Content Security Policy (`style-src 'self'`, `script-src 'self'`): zero inline `style` attributes and zero inline scripts.
- **TR-6** — DB migration and CRUD/invariants, main service API and broadcasts, shared destination/grouping derivation, desktop store and renderer behavior, Remote Web HTTP routes and SSE sync, and end-to-end desktop (with restart persistence) and Remote Web (mobile + desktop viewports, reload persistence, CSP check) workflows must be verified by automated unit and Playwright E2E tests.
- **TR-7** — `AGENTS.md` section rendering must accept an optional section name, format it safely as a YAML scalar in frontmatter and as single-line quote-escaped text in the identity intro (preventing YAML syntax/type errors, line breaks, and Markdown heading injection), and parse optional `section` frontmatter backward-compatibly for legacy `AGENTS.md` files lacking it. Section-triggered refreshes must reuse the existing atomic, content-diffed, failure-isolated `AGENTS.md` sync (skipping unchanged files, keeping SQLite state and sibling refreshes intact if one write fails, and letting live sessions pick up updated files on the next turn) without any schema migration or per-turn persona-prompt additions.

## Constraints

### Functional constraints

- **C-1** — All section data, bot assignments, and collapse states must remain strictly local and profile-scoped on the user's machine; no section metadata may be transmitted to third-party services.
- **C-2** — Section deletion must never cascade-delete bots, sub-bots, transcripts, attachments, or knowledge records.

### Technical constraints

- **C-3** — Must use the existing per-profile `bots.sqlite` database, forward-only migration framework, main-process event bus, Electron IPC bridge, and Remote Web HTTP/SSE server without introducing new runtime dependencies.
- **C-4** — Existing bot row attributes and interaction contracts (including pinning, sub-bot parentage, flat headerless rendering when no custom sections or pins exist, and degraded-database read-only protection) must remain backward compatible.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Unit DB and service tests verifying trimmed non-empty validation, 60-character cap, case-insensitive uniqueness, same-group case rename, and `New section` / `New section 2` default naming |
| FR-2 | Unit helper and renderer/E2E tests verifying `Pinned` → custom sections (by position) → `Ungrouped` order and recency ordering within every section |
| FR-3 | Unit helper, service, and desktop/Remote Web E2E tests verifying `Pinned` visibility only when pinned bots exist, retention of `groupId` while pinned, and return to assigned section on unpin |
| FR-4 | Unit service and E2E tests verifying drag from `Pinned` moves + unpins atomically while **Move to section** menu/sheet updates `groupId` without unpinning |
| FR-5 | Unit helper, renderer, and E2E tests verifying flat headerless list when no custom sections or pins exist, and `Ungrouped` visibility (even when empty) once any custom section or pin exists |
| FR-6 | Unit DB, service, Remote Web server, and E2E tests verifying `Pinned`/`Ungrouped` collapse persistence and rejection/omission of rename, delete, and reorder |
| FR-7 | Unit renderer and E2E tests verifying empty custom sections remain visible with empty/drop placeholder and accept bot drops |
| FR-8 | Unit DB, service, helper, renderer, and E2E tests verifying top-level single-section membership, sub-bot assignment rejection, collapsed-by-default expandable sub-bot groups following their leader's section as plain rows (no tinted container fill or inset accent rail) with parent-avatar-aligned sub-bot avatars on flush full-width rows, recency ordering, and parent badge, and exclusion of sub-bots from top-level counts, pinning, and dragging |
| FR-9 | Unit DB, service, and E2E tests verifying section deletion moves assigned bots (including pinned ones) to `Ungrouped` without deleting bots, and non-empty delete asks confirmation using top-level counts |
| FR-10 | Unit renderer and E2E tests verifying header chevron `aria-expanded`, top-level counts, child-inclusive aggregated unread/busy/waiting indicators, hiding rows (including expanded sub-bot groups) when collapsed, and preserving per-parent expansion state on re-expand |
| FR-11 | Desktop renderer unit and Electron E2E tests covering **New section**, inline rename (`Enter`/`Escape`/blur/duplicate rollback), header controls/context menu, keyboard/drag reorder, bot drag/drop, and **Move to section** submenu |
| FR-12 | Remote Web Playwright E2E tests (mobile and desktop viewports) covering section creation, rename, collapse, reorder, delete, and touch-friendly **Move to section** sheets |
| FR-13 | Unit broadcast, Remote Web server SSE, desktop restart E2E, and Remote Web reload + desktop ↔ Remote Web live sync E2E tests |
| FR-14 | Unit DB/service/store and renderer tests verifying degraded database disables UI mutations and rejects server mutations |
| FR-15 | Unit rendering/service tests and Electron E2E test verifying custom-section `AGENTS.md` frontmatter and intro sentence, omission when Ungrouped, pinned bots retaining custom section and never rendering `Pinned`, sub-bot inheritance from root parent, refresh on move/rename/delete for affected bots and descendants, persistence across restart, and zero rewrites on create/reorder/collapse/pin/unpin |
| TR-1 | Unit migration tests upgrading a real v16 database to v17 preserving existing bots/messages/attachments/knowledge/pins, verifying replay safety, FK `ON DELETE SET NULL`, and profile isolation |
| TR-2 | Unit DB tests verifying dense positions after create/reorder/delete and atomic rejection of invalid permutations |
| TR-3 | Typecheck and unit tests verifying `BotSummary.groupId`, `BotListInfo`/`bots:list` group payloads, sanitized Remote Web DTOs, and shared view-model helper |
| TR-4 | Unit Remote Web server tests verifying auth, CSRF, validation, error codes, and SSE broadcasts across all section and bot-group routes |
| TR-5 | Remote Web Playwright E2E check asserting zero inline `style` attributes in the rendered DOM |
| TR-6 | Full typecheck, unit test suite, and desktop + Remote Web Playwright E2E test suites passing |
| TR-7 | Unit tests verifying YAML/quote/newline-safe section rendering and backward-compatible parsing, content-diff skip-when-unchanged, failure isolation preserving SQLite state, and Electron E2E test verifying on-disk `AGENTS.md` updates across move, rename, restart, and delete |
