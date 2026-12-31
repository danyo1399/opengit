---
status: implemented
tags: ["#bots", "#events", "#remote-web", "#sqlite", "#tools", "#ux"]
created: 2027-01-01
updated: 2027-01-01
related: [docs/specs/bots/bots.md, docs/specs/app/sqlite-migrations.md]
---

# Team-Scoped Cards and Boards App

## Context

Flat bot teams (a top-level team leader bot plus its direct sub-bots) coordinate conversations through `bot_team_events`, which carries chat messages, mentions, response obligations, unread cursors, full-text search, and turn-settle notifications. Mixing structured task/card tracking into that chat stream would pollute conversational semantics and trigger unintended inbox wakes.

This spec defines a dedicated, team-scoped Trello-style **Cards / Boards** app owned by each flat bot team (issue #240). Bots are the primary users via 17 first-class team-scoped tools exposed identically to Pi-backed and CLI-backed bots, while human profile owners view and manage the same boards via a **Boards** sub-view on the team leader bot's screen in Desktop and Remote Web.

## Goals and non-goals

### Goals

- Give each flat bot team one isolated Cards app supporting multiple boards, ordered columns, ordered cards, Markdown descriptions, labels, multi-member assignees, and Markdown comments.
- Persist every mutation to an immutable per-team event stream separate from team chat events, paired with deterministic rebuildable projection tables updated atomically in the same transaction.
- Provide 17 verb-first team-scoped bot tools across both Pi-backed and CLI-backed (MCP bridge) sessions with strict team isolation, leader-vs-member authorization, non-spoofable actor attribution, and optimistic concurrency.
- Provide a Trello-style **Boards** sub-view on the team leader's screen in Desktop and Remote Web with drag-and-drop plus accessible button/keyboard move controls, strict CSP compliance (fixed semantic color palette tokens, zero inline styles), and real-time IPC/SSE synchronization.

### Non-goals

- Individual hard-delete of boards, columns, cards, or comments in v1 (entities use archive/restore only; hard-delete occurs solely via cascade when the team leader bot is deleted).
- Checklists, due dates, card file attachments, custom fields, and linked external issues or CLI agent sessions in v1.
- Automatic team chat posts, `@mention` notifications, or bot inbox wakes on card mutations in v1.
- Exposing Team Cards tools to durable workflows (`workflowEligible: false`) or allowing arbitrary hex/CSS colors.
- Changing or merging with the external user Trello issue-provider REST client.

## Functional requirements

- **FR-1 — Flat-team scoping and cardinality:** Each flat team (identified by the team leader's canonical bot ID) must own one isolated Cards app supporting up to 50 active boards per team and up to 30 active columns per board. Creating a board must initialize three editable default columns (`To do`, `Doing`, `Done`).
- **FR-2 — Entity fields and size bounds:**
  - Boards must support a non-empty single-line name (≤ 200 chars), optional description (≤ 4 KiB UTF-8), optional semantic color token from a fixed 10-token palette, archive status, optimistic-concurrency version, and timestamps.
  - Columns must support a non-empty single-line name (≤ 120 chars), relative ordering rank, optional semantic palette color token, archive status, version, and timestamps.
  - Cards must support a non-empty single-line title (≤ 200 chars), Markdown description (≤ 32 KiB UTF-8), up to 20 deduplicated labels (≤ 40 chars each, deterministically styled via fixed semantic palette tokens), up to 20 team-member assignees, Markdown comments (≤ 16 KiB UTF-8), archive status, version, and timestamps.
- **FR-3 — Archive/restore invariants:** Boards, columns, and cards must support archive and restore rather than individual hard-delete so audit history remains intact. Archiving a column must be rejected if it is the last active column on the board or if it still contains any active (non-archived) cards. Restoring a card whose original column is archived must accept an optional active `columnId` override or otherwise fail with an actionable error instructing the caller to restore the column or supply an active target column.
- **FR-4 — Relative ordering and optimistic concurrency:** Column and card moves must accept relative anchors (`beforeId`, `afterId`, or `position: "start" | "end"`), rejecting self-anchors and conflicting anchors. Mutations must accept optional `expectedVersion` (checked against entity version for updates/archive/restore, board/column version for moves, and optional on append-only comments; always sent by UIs) and fail atomically with current version and state metadata when stale, appending zero events.
- **FR-5 — Canonical actor and assignee attribution:** Every mutation must record an immutable event with canonical `actorKind` (`bot` or `user`), canonical `actorBotId` (derived strictly from execution context for bots, never spoofable via tool arguments), and an immutable name snapshot (`actorNameAtEvent`). Newly added card assignees must resolve to active members of the same team and store canonical `botId` + name snapshot. Read projections must render current team member names and `@<slug>` handles, falling back cleanly to `<SnapshotName> (deleted)` for deleted sub-bots without blocking unrelated card edits.
- **FR-6 — Paginated card history:** Callers and UIs must be able to read paginated chronological audit history for any card (`default 50`, `max 100` events per page) showing sequence number, actor attribution, timestamp, structured field diffs, moves, archive/restore transitions, and comments.
- **FR-7 — 17 team-scoped bot tools and static guidance:** Both Pi-backed and CLI-backed (MCP bridge) bot sessions must expose the 17 verb-first Team Cards tools under `communication` (`scope: 'bot'`, `workflowEligible: false`, `approval: 'none'`): 5 read-only discovery tools (`list_team_boards`, `get_team_board`, `list_team_cards`, `get_team_card`, `get_team_card_history`), 7 team-leader-only board/column management tools (`create_team_board`, `update_team_board`, `set_team_board_archived`, `create_team_column`, `update_team_column`, `move_team_column`, `set_team_column_archived`), and 5 all-team-member card/comment tools (`create_team_card`, `update_team_card`, `move_team_card`, `set_team_card_archived`, `add_team_card_comment`). `get_team_board` must omit full card descriptions while returning `hasDescription`. Generated `AGENTS.md` static guidance must include a concise Team Cards pointer while staying within the 275-word Pi cap and never injecting dynamic board/card data.
- **FR-8 — Desktop and Remote Web Boards UI and live sync:** Both Desktop and Remote Web must mount a **Boards** sub-view on team leader bots only (omitted on sub-bots) supporting board selection and CRUD/archive/restore, ordered horizontal columns with reorder/edit/archive/restore, ordered cards with drag-and-drop paired with accessible keyboard/button Move-up, Move-down, and Move-to-column controls, a card detail dialog with GFM Markdown description, assignees, labels, comments, and paginated Activity/History timeline, search/assignee/label filters, a Show archived toggle, and real-time refresh on Team Cards live events.

## Technical requirements

- **TR-1 — Forward-only SQLite migration and schema:** A linear forward-only migration to `bots.sqlite` schema v38 must create the authoritative append-only log (`bot_team_card_events` keyed by `(team_id, seq)` with board and card sequence indexes) and five rebuildable projection tables (`bot_team_boards`, `bot_team_board_columns`, `bot_team_cards`, `bot_team_card_assignees`, `bot_team_card_comments`), all cascading on `team_id REFERENCES bots(id) ON DELETE CASCADE` while keeping actor/assignee/comment author bot references cascade-free so sub-bot deletion preserves history and `(deleted)` attribution.
- **TR-2 — Atomic transactions and deterministic replay:** Every write must execute inside a SQLite `BEGIN IMMEDIATE` transaction that checks invariants and `expectedVersion`, allocates monotonic per-team `seq = COALESCE(MAX(seq), 0) + 1`, appends the event row, rebalances gap-spaced integer ranks when neighbor gaps collapse to ≤ 1, and updates all projection tables in lockstep. A pure reducer `replayTeamCardEvents(events)` must deterministically reproduce the live projection tables from the event stream alone.
- **TR-3 — Team isolation, authorization, and auditing:** Every query and mutation must scope strictly to the caller's resolved flat team ID so foreign teams and external top-level peers receive generic not-found errors with zero data leakage. Non-leader bots invoking board or column management tools must be rejected with a clear authorization error. All mutating bot tools must be marked `mutating: true`, `readOnlySafe: false`, and audited under `scope: 'bot'`. Card mutations must never insert rows into `bot_team_events` or enqueue inbox wakes.
- **TR-4 — Degraded database handling:** When the bots database is in degraded mode, all Team Cards writes must fail cleanly with `code: 'degraded'`, and board listing reads must report degraded status cleanly without crashing.
- **TR-5 — Live invalidation and strict CSP:** Committed mutations must publish minimal sanitized invalidation metadata (`teamId`, `seq`, `type`, `boardId`, `cardId`, `at`) over the main-process event bus to Desktop IPC and Remote Web SSE (`bots:team-cards`), and deleting a team leader must clear client store caches. Desktop and Remote Web Boards UIs must use fixed semantic palette CSS classes with zero inline `style` attributes to satisfy strict `style-src 'self'` CSP.
- **TR-6 — Verification coverage:** Verification must include unit tests covering pure replay parity, rank rebalancing, validation bounds, optimistic concurrency, archive/restore invariants, leader-vs-member and cross-team isolation, deleted-member snapshots, leader cascade deletion, degraded DB mode, all 17 Pi & CLI MCP bridge tools, `workflowEligible: false` enforcement, `AGENTS.md` ≤ 275-word cap, forward-only migration from v1/v37 to v38, plus Desktop Electron and Remote Web Playwright E2E tests.

## Constraints

### Functional constraints

- **C-1** — All Team Cards data stays strictly local to the active profile's SQLite database; no external account or cloud sync is required.
- **C-2** — Card mutations must remain isolated from team chat semantics (`bot_team_events`) so chat cursors, unread counters, response obligations, and settle wakes are never disturbed.

### Technical constraints

- **C-3** — The SQLite migration must be strictly forward-only on top of the current schema baseline without modifying any prior migration.
- **C-4** — Generated Pi `AGENTS.md` static guidance must remain ≤ 275 words.
- **C-5** — Remote Web remains browser-only, same-origin CSRF-protected on mutating routes, and strictly CSP-compliant (`style-src 'self'`, zero inline styles).

## Acceptance criteria

| Requirement | Verification |
| --- | --- |
| FR-1, FR-2, TR-1, C-1, C-3 | Unit and migration tests verifying v1→v38 and v37→v38 upgrades, default `To do`/`Doing`/`Done` columns, board/column/card bounds, and fixed semantic palette token validation |
| FR-3, FR-4, TR-2 | Unit tests verifying ≥1 active column invariant, rejection of archiving non-empty columns, card restore with/without active `columnId` override, stale `expectedVersion` atomic rejection with zero partial events, relative ordering + rebalancing, and 100% deterministic `replayTeamCardEvents` parity against live SQLite projections |
| FR-5, FR-6, TR-3, C-2 | Unit tests verifying non-spoofable bot/user actor attribution, `@<slug>` live projection, deleted sub-bot `(deleted)` snapshots without blocking card edits, leader cascade deletion, foreign-team/peer isolation with zero data leakage, paginated card history, and zero `bot_team_events` rows emitted |
| FR-7, TR-3, TR-4, C-4 | Unit tests verifying all 17 tools registered identically in Pi `BotToolRegistry` and CLI MCP bridge `sharedCatalog`, `workflowEligible: false`, leader-only board/column enforcement, `scope: 'bot'` mutating metadata, degraded-DB guards, and `AGENTS.md` static guidance ≤ 275 words |
| FR-8, TR-5, TR-6, C-5 | Desktop Electron and Remote Web Playwright E2E tests verifying leader-only **Boards** sub-view (omitted on sub-bots), board/column/card CRUD, drag-and-drop and accessible button/keyboard moves, card detail Markdown/labels/assignees/comments/history, filters and Show archived toggle, palette-class colors with zero inline styles/CSP violations, and live `bots:team-cards` IPC/SSE sync |
