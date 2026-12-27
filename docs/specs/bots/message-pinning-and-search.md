---
status: implemented
tags: ["#bots", "#chat", "#search", "#sqlite", "#tools", "#ux"]
created: 2026-12-25
updated: 2026-12-27
related: [docs/specs/bots/bots.md, docs/specs/app/sqlite-migrations.md, docs/specs/app/event-bus.md]
---

# Bot chat message pinning, in-chat search, and pin tools with attribution

## Context

Long-lived bot conversations accumulate hundreds of turns across sessions and compactions. While bots can already search older turns via `bot_search_history`, users have no way to search a bot's conversation in the chat interface or pin key decisions, checklists, and answers for quick recall, and bots have no shared pin list to inspect or manage alongside the user.

This spec defines per-bot chat message pinning with pinner attribution (user vs bot), server-enforced protection against bots accidentally removing user-created pins, retrieval-category bot pin tools, live renderer synchronization, and in-chat full-text search over a bot's visible persisted messages (see [issue #109](https://github.com/danyo1399/opengit/issues/109)).

## Goals

- Let users pin and unpin persisted user and assistant text messages in a bot chat, view all pins with attribution, and jump directly to any pinned message.
- Let bots list pinned messages, pin eligible messages in their own conversation, and unpin messages via retrieval tools while recording pinner attribution and protecting user-created pins from accidental bot removal.
- Keep pinned message state synchronized live between bot tool actions and open bot chat views.
- Let users search a bot's persisted visible conversation messages in-chat (including pre-compaction history) and jump directly to matching messages.

## Non-goals

- Cross-bot or global message search, search filters (role, date, kind, or tool), or tool/attachment search results in the chat search UI.
- Pinning system-origin messages, thinking-only assistant messages, tool items, approvals, notices, or unpersisted/streaming messages.
- A dedicated Pinned sub-view or injecting pinned messages into a bot's `AGENTS.md` or system prompt.
- Editing or deleting pinned messages beyond the existing bot and message lifecycle.
- Expanding `bot_search_history` structured filters beyond sharing the existing SQLite full-text search backend.

## Functional requirements

- **FR-1** — Only persisted user and assistant text messages (`role IN ('user', 'assistant')` and `kind = 'text'`) must be eligible for pinning in both the UI and bot tools; system-origin messages, thinking-only assistant messages, tool calls, approvals, notices, unpersisted/streaming messages, non-existent messages, and messages belonging to another bot must be rejected with a clear reason.
- **FR-2** — Every pinned message must record pinner attribution distinguishing user pins (`{ kind: 'user' }`) from bot pins (`{ kind: 'bot', botId, name }`, storing both the pinner bot's identifier and a display-name snapshot). When reading pins, bot attribution must resolve the pinner bot's current display name if that bot still exists and fall back to the stored snapshot name if it no longer exists.
- **FR-3** — Pinning an already-pinned message must be idempotent: it must leave the existing pin timestamp and original pinner attribution unchanged (preventing ownership stealing between users and bots) and return the existing pin.
- **FR-4** — Unpinning a user-pinned message through the bot `unpin_message` tool must be refused server-side without mutating persistence unless the caller explicitly passes `unpinUserPin: true`, returning an error explaining that the pin belongs to the user and that the flag must only be set when the user explicitly asked. Bots must be able to unpin bot-created pins (their own or another bot's) normally, and UI users must always be able to unpin any pin regardless of attribution.
- **FR-5** — Pinned message listings must be ordered newest-pinned first (`pinned_at DESC`, tie-breaking by `message_id DESC`) and return each pin's message identifier, role, kind, message timestamp, pin timestamp, attribution, and a concise single-line excerpt; full message content remains readable via `bot_read_message`.
- **FR-6** — Bot sessions must expose three tools under the `retrieval` category operating strictly on the calling bot's own conversation: `list_pinned_messages` (read-only, optional `limit` 1–100 defaulting to 50, directing bots to use `bot_read_message` for full content and inspect `pinnedBy` before unpinning), `pin_message` (mutating, recording the calling bot as pinner), and `unpin_message` (mutating, enforcing FR-4).
- **FR-7** — Persisted user and assistant text bubbles in the bot chat UI must offer an inline pin/unpin action and a transcript context-menu item (**Pin message** / **Unpin message**); streaming, unpersisted, system-origin, and non-text items must omit pin actions. Pinned bubbles must display a compact pin indicator whose tooltip and accessible label include attribution (`Pinned by You` or `Pinned by <BotName>`).
- **FR-8** — When a bot has one or more pinned messages, the chat view must display a compact pinned bar at the top of the transcript area showing a pin icon, count, and the latest pinned excerpt. Activating the bar — or choosing **Pinned messages (N)** from the bot chat header menu — must open a scrollable pinned-messages popover listing each pin's author, timestamp, excerpt, attribution, jump action, and unpin action. Selecting a pin must close the popover, load a bounded transcript window around the target message if it is outside the currently loaded page (with a **Jump to latest** control when detached from the latest page), and jump to and highlight the target message; pressing `Escape` or clicking outside must close the popover.
- **FR-9** — When a bot pins or unpins a message via tools, or a user pins or unpins a message via the UI, open bot chat views for that bot must update their pinned-message indicators, bar, and popover live without reopening the bot.
- **FR-10** — The bot chat header must provide a search trigger, and pressing `Cmd+F` (macOS) or `Ctrl+F` (other platforms) while focused inside the bot chat pane with the chat sub-view active must open an in-chat search bar/panel without permanently replacing the transcript.
- **FR-11** — In-chat search must debounce queries (~200 ms), query only the active bot's persisted visible user and assistant text messages (including pre-compaction history, excluding streaming/queued text, thinking, system-origin messages, tool calls, approvals, notices, and other bots' messages), display loading, idle, error, and no-results (`No messages match "<query>"`) states, and list up to 50 BM25-ranked results showing author, timestamp, highlighted excerpt, and a pin indicator for pinned matches.
- **FR-12** — Clicking a search result — or navigating results with `ArrowUp`/`ArrowDown` and pressing `Enter` — must close the search panel, ensure the chat sub-view is active, load a bounded transcript window around the target message if it is outside the currently loaded page (with a **Jump to latest** control when detached from the latest page), and jump to and highlight the target message; pressing `Escape` must close the search panel; clearing the query must return to the idle state. Existing quote-reply jump navigation and composer message history recall must remain unaffected.

## Technical requirements

- **TR-1** — Pinned message metadata must be stored in a dedicated `bot_message_pins` table in `bots.sqlite` (schema migration v14) keyed by `(bot_id, message_id)` with `ON DELETE CASCADE` foreign keys to both `bots(id)` and `bot_messages(id)` and an index on `(bot_id, pinned_at DESC)`. Pinning must never modify `bot_messages.payload` so transcript rows stay pure and pins survive message updates and session compaction.
- **TR-2** — `list_pinned_messages`, `pin_message`, and `unpin_message` must be registered in the bot tool registry under category `retrieval` with `approval: 'none'`: `list_pinned_messages` must declare `readOnlySafe: true, mutating: false`, while `pin_message` and `unpin_message` must declare `readOnlySafe: false, mutating: true` so every mutating pin/unpin tool call is recorded in the application's `bot`-scoped activity log with bot attribution.
- **TR-3** — The IPC/preload API must expose bot message pinning and in-chat search operations (`listPinnedMessages`, `setMessagePinned`, and `searchMessages`), include lightweight pin count (`counts.pins`), `latestPin` preview, and page-scoped `referencedPins` on slim bot detail hydration while lazy-loading the full pinned-messages list when the pinned-messages popover opens (with client-side caching across revisits), and propagate pin mutations over the main-process event bus (`bot.pins`) bridged to renderer app event `bots:pins` (registered as an unlogged high-frequency UI sync event).
- **TR-4** — In-chat search queries must execute locally against SQLite FTS5 (`bot_messages_fts`) ranked by BM25, bounded to at most 50 hits per query with excerpt length capped at 400 characters and safe FTS5 query quoting so arbitrary punctuation cannot trigger query syntax errors.
- **TR-5** — Schema v14 migration and cascades, pin eligibility, idempotency, attribution resolution (live and deleted-bot snapshot), server-enforced user-pin unpin guard, retrieval tool contracts/auditing/broadcast callbacks, IPC/event-bus/store synchronization, visible-only pre-compaction search scoping, and end-to-end UI pinning, popover, search, keyboard navigation, and quote-reply regression must be covered by desktop unit and Electron E2E tests.

## Constraints

### Functional constraints

- **C-1** — All message pinning, attribution resolution, and in-chat search must operate strictly locally and offline against the active profile's `bots.sqlite` database; no transcript text or search queries may be sent to external services.
- **C-2** — Bots must only inspect, pin, unpin, or search messages within their own conversation (`ctx.botId`); cross-bot message addressing through pin tools or in-chat search is forbidden.

### Technical constraints

- **C-3** — Must use the existing per-profile SQLite database, forward-only migration framework, external-content FTS5 index, main-process event bus, and Electron IPC bridge without adding new runtime dependencies or altering `bot_messages.payload`.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Unit tests verifying eligible user/bot-origin/assistant text messages pin cleanly while system-origin, thinking-only, tool, approval, notice, missing, and cross-bot messages are rejected; E2E test confirming system messages lack pin actions |
| FR-2 | Unit tests confirming user vs bot attribution storage, live renamed bot resolution, and deleted-bot snapshot fallback; E2E test confirming `Pinned by You` and `Pinned by <BotName>` labels |
| FR-3 | Unit tests confirming repeated user/bot pin calls preserve original pinner attribution and `pinnedAt` without overwriting |
| FR-4 | Unit tests verifying `unpin_message` refuses user pins without `unpinUserPin: true` without mutating state, succeeds with `unpinUserPin: true`, unpins bot pins normally, and UI unpin always succeeds |
| FR-5 | Unit tests confirming newest-pinned-first ordering, `limit` enforcement, concise excerpts, and full content retrieval via `readMessage` |
| FR-6 | Unit tests verifying `list_pinned_messages`, `pin_message`, and `unpin_message` parameter schemas, descriptions, summaries, and own-bot scoping |
| FR-7 | Unit rendering test and E2E test verifying bubble pin/unpin buttons, context-menu pin/unpin items, attribution indicators, and absence of pin actions on streaming and system items |
| FR-8 | E2E test verifying pinned bar count/excerpt, popover list details, jump + highlight, unpin from popover, `Escape`/outside-click dismissal, and header menu **Pinned messages (N)** entry |
| FR-9 | Unit tests verifying `bots:pins` broadcast from both tool callbacks and IPC handlers through the event bus bridge, plus store unit tests verifying `openBot` hydration and `syncBotPins` live updates |
| FR-10 | E2E test opening in-chat search via both the header button and `Cmd/Ctrl+F` inside the bot chat pane |
| FR-11 | Unit and E2E tests verifying debounced query execution, visible user/assistant text scoping, pre-compaction matches, exclusion of thinking/tool/system/notice/other-bot rows, highlighted excerpts, pin indicator on pinned matches, and `No messages match` empty state |
| FR-12 | E2E test verifying `ArrowDown`/`Enter` jump + highlight + close, clear-to-idle, `Escape` close, and existing quote-reply jump preservation |
| TR-1 | Unit migration test upgrading v13 to v14, verifying `bot_message_pins` table/index creation, unchanged `bot_messages.payload`, and `ON DELETE CASCADE` on both message and bot deletion |
| TR-2 | Unit tests verifying `retrieval` category, `approval: 'none'`, `readOnlySafe`/`mutating` flags, and `bot`-scoped activity-log audit entries on mutating pin/unpin calls |
| TR-3 | Unit tests verifying `BotsApi` pin/search methods, `open` hydration, `EventBus` `bot.pins` → `bots:pins` renderer bridge forwarding, and store synchronization |
| TR-4 | Unit tests verifying FTS5/BM25 ranking, 50-hit cap, safe punctuation handling, and bounded excerpts |
| TR-5 | Passing desktop unit suite and Electron E2E test suite |
