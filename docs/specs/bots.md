---
status: implemented
tags: ["#ai", "#agents", "#bots", "#chat", "#compaction", "#memory", "#toolbar", "#tools", "#ux"]
created: 2026-12-20
updated: 2026-12-20
related: [docs/specs/toolbar-right-menu-overflow.md, docs/specs/toolbar-agent-session-button.md]
---

# Persistent profile-scoped AI bots

## Context

opengit's built-in Agent Chat is tied to a specific repository checkout and worktree. Users who want ongoing, general-purpose or role-specialized AI assistants (such as a code reviewer, writing partner, or release helper) that persist across repositories and sessions have no profile-level assistant workspace today.

Bots add persistent, profile-scoped AI assistants with a familiar chat experience (Teams/WhatsApp-style bubbles, message quoting, unread indicators, and last-message previews) backed by a per-profile SQLite database and a dedicated per-bot home folder.

## Goals

- Provide persistent, profile-scoped AI assistants independent of any open Git repository.
- Give each bot its own home folder under the active profile, an atomically generated `agents.md` definition file, and a persistent agent session linked by the bot's ID.
- Persist all bot metadata and chat transcripts in a per-profile SQLite database so history survives restarts even if the underlying agent session file is removed.
- Support replying to any user or bot message with an attached quote block persisted in the transcript and sent to the model as context.
- Keep bot sessions genuinely long-lived through frequent compaction (automatic, manual, and idle compact-on-resume), SQLite FTS5-backed conversation history lookup tools, and agent-driven long-term memory persisted across sessions.
- Provide a formal bot tool platform with a declarative tool registry, permission categories, default approval policies with per-bot persisted `"always"` grants, strict home-folder sandboxing for sandbox tools, shared execution context, and per-bot and activity-log auditing.
- Make Bots accessible from a dedicated top-right toolbar button in any repository view as well as from the welcome screen when no repository is open.

## Non-goals

- Attaching repository-specific Git context chips (commits, diffs, worktrees, issues) or exposing a read-only Git repository tool inside bot sessions.
- Treating manual edits to a bot's `agents.md` file as an input source; SQLite is the single source of truth and `agents.md` is a generated output file.
- Multi-user sync, cloud backup, or cross-profile bot sharing.
- Automatic greeting turns upon bot creation; agent sessions are created lazily when the user sends the first message.
- Embedding-based semantic search or app-side automatic memory extraction (v1 uses SQLite FTS5 BM25 search and agent-driven memory tools).

## Functional requirements

- **FR-1** — Users must be able to open and close a resizable right-side **Bots** pane from a dedicated **Bots** button (with a distinct icon from **Agent**) in the repository toolbar's top-right action group, as well as from an entry point on the welcome screen when no repository is open.
- **FR-2** — When no specific bot conversation is open in the **Bots** pane, the pane must display the active profile's bot list showing each bot's initials avatar, name, last-message preview, timestamp, unread indicator, active working indicator when busy, and a **+ New bot** action.
- **FR-3** — Creating a bot must prompt for a name, role/system instructions, and an optional model override; on submission, the system must assign a unique slug-based bot ID, create the bot's home folder under the active profile, atomically write its `agents.md` file, and persist the bot in the profile's SQLite database.
- **FR-4** — Opening a bot from the list must open its conversation view displaying message bubbles (user messages right-aligned, bot messages left-aligned with Markdown rendering), collapsed tool-call chips with inline tool-approval controls when needed, timestamps, a composer, and controls to adjust the bot's model, reasoning effort (when supported), and tool access mode.
- **FR-5** — Sending a bot's first message must lazily create its underlying agent session using the bot's ID as the session ID, store the session file under the bot's home folder, and persist both user and assistant transcript items in SQLite; creating a bot must not create a session file or send a setup turn.
- **FR-6** — Restarting the application and reopening a bot must restore the full UI transcript from SQLite and resume the existing underlying agent session when its session file is present; if the session file is missing, the UI transcript must still load intact from SQLite and the next message must start a fresh underlying session under the same bot ID.
- **FR-7** — Updating a bot's name, instructions, or model must atomically rewrite its `agents.md` file before updating SQLite; if writing `agents.md` fails, the update must abort without modifying the database.
- **FR-8** — Deleting a bot must require confirmation, abort and dispose any live session for that bot, recursively remove the bot's home folder, and delete the bot and all of its messages from SQLite.
- **FR-9** — Selecting **Quote** on any user or bot message must attach a quote block (showing author and excerpt) to the composer; sending a message with an attached quote must persist the quote alongside the message, render the quoted block with the sent bubble, and include the quoted excerpt as context in the prompt sent to the model.
- **FR-10** — Each bot must default its tool access mode to the application's configured agent chat access setting (requiring approvals by default) while allowing a per-bot access override persisted in SQLite, and must run tools with its working directory set to the bot's home folder without exposing the repository-only read-only Git tool.
- **FR-11** — At most one live agent session may run per bot at a time; while a bot is working, users must be able to abort the active run, and the bot list must indicate that the bot is working and mark completed background replies as unread until viewed.
- **FR-12** — Each bot must use frequent compaction settings tailored to long-lived sessions (auto-compaction enabled by default, a model-aware token reserve threshold, and a small verbatim tail of approximately 8,000 tokens), configurable per bot and persisted in SQLite.
- **FR-13** — Users must be able to trigger manual compaction (**Compact now**) from the bot menu with optional focus instructions; the UI must display both compaction-start and compaction-completion (or failure/cancellation) notices while keeping the full SQLite UI transcript intact.
- **FR-14** — Bot sessions must expose history-lookup tools (`bot_search_history` and `bot_read_message`) backed by full-text search over that bot's SQLite transcript so a bot can retrieve exact wording, details, and tool outputs from pre-compaction messages (excluding model thinking text); these tools must remain allowed even when the bot is in read-only tool access mode and must be described in the bot's persona instructions.
- **FR-15** — Bot sessions must expose agent-driven long-term memory tools (`remember` and `recall_memories`) that upsert deduplicated facts, preferences, decisions, and entities into SQLite and retrieve them via full-text search, guided by persona instructions to save durable details as they arise.
- **FR-16** — When a bot session starts, the newest and most recently used memories (capped by count and token budget, up to 50 entries) must be injected into the bot's persona prompt as a `## Long-term memory` section so the bot starts each session knowing its key facts without making a tool call; stored memories per bot must be pruned to a bounded cap (~500) by evicting entries with the oldest `last_used_at`.
- **FR-17** — When a user sends a prompt to a bot that has been idle beyond its configured idle threshold (default 30 minutes) and whose estimated active session context meets or exceeds its configured token floor (default 20,000 tokens) with uncompacted history, the system must queue the user's message, compact the session before dispatching that message (with instructions to preserve durable user facts and preferences in the summary), display compaction-start and compaction-completion notices in the UI, and then dispatch the queued message against the compacted context; sessions idle under the threshold, under the token floor, or already compacted must not be compacted so prompt caches are preserved and unnecessary summarization is avoided.
- **FR-18** — If idle compaction fails, the system must log the failure and still proceed with dispatching the user's queued message rather than blocking the prompt on a failed summarization.
- **FR-19** — Each bot's idle compaction threshold (`resumeCompactIdleMs`), token floor (`resumeCompactMinTokens`), and an optional background proactive idle compaction toggle (`proactiveIdleCompact`, off by default) must be configurable per bot and persisted in SQLite; when proactive idle compaction is enabled, a timer armed after a run settles must compact the live session in the background once the idle threshold elapses and the token floor is met, while leaving the default lazy path free of background work while idle.
- **FR-20** — Bot sessions must resolve their available tools through a formal tool registry where every tool declares its name, description, JSON-schema parameters, permission category (`sandbox`, `retrieval`, `communication`, `opengit-read`, `opengit-action`, or `agent-management`), optional approval policy (`none`, `once`, `always`, or `required`), and execution handler, with the history and memory tools registered under `retrieval`.
- **FR-21** — Default tool permission policy must allow `sandbox` (within the bot's access mode and home folder), `retrieval`, `opengit-read`, and `communication` (within depth and budget limits) without prompting, while requiring user approval through the existing inline approval card for `opengit-action` and `agent-management` tools (and for mutating `sandbox` tools in `ask` mode). Choosing **Always allow** on an eligible tool must persist for that tool and bot across sessions and restarts without granting permission to other bots; tools marked with `once` approval must prompt on every invocation.
- **FR-22** — `sandbox` file and shell tools (`read`, `edit`, `write`, `grep`, `find`, `ls`, `bash`, `powershell`) must be strictly confined to the bot's own home folder; any attempt to read, modify, or run commands targeting paths outside the bot's home folder (including relative traversal, absolute paths, home-tilde paths, and symlinks pointing outside the home folder) must be blocked.
- **FR-23** — Every bot tool call must be recorded as a `tool` item in the bot's SQLite transcript as the per-bot audit log, and every executed mutating bot tool action must additionally be recorded in the application's activity log under the `bot` scope with bot attribution (and viewable under the Activity log's **Bots** scope).

## Technical requirements

- **TR-1** — All bot metadata and message history for a profile must be stored in a SQLite database (`bots.sqlite`) in WAL mode with foreign keys enabled (`ON DELETE CASCADE` from bot messages to bots) directly under the active profile's data directory, alongside per-bot home folders under `bots/<botId>/` containing `agents.md` and the `pi/` session directory.
- **TR-2** — The `bots` table must record `id`, `name`, `created_at`, `updated_at`, `instructions`, `model`, `reasoning_effort`, `access_mode`, `settings` (JSON object holding per-bot compaction settings), `pi_session_file` (stored relative to the bot home folder), `greeted`, `last_message`, `last_message_at`, and `unread`; the `bot_messages` table must record `id`, `bot_id`, `role`, `kind`, `payload` (JSON transcript item including optional `quote: { messageId, author, excerpt }`), `search_text` (plain-text projection for indexing), and `at`.
- **TR-3** — `agents.md` must contain YAML frontmatter (`id`, `name`, `created`, and optional `model`) followed by the bot's instructions body, must be written atomically (write temporary file + rename), and must never be read back as authoritative state; the bot's persona prompt must be rendered from SQLite (including history/memory tool guidance and the capped `## Long-term memory` section) and passed explicitly to the agent session without relying on filesystem `AGENTS.md` auto-discovery.
- **TR-4** — Bot sessions must reuse the shared AI backend chat-session contract (with minimal options for explicit persona prompt, bot home working directory, disabled context-file discovery, omitting the read-only Git tool, per-session compaction settings, manual compaction, and session custom tools), forward both `compaction_start` and `compaction_end` session events to the transcript, and reuse the shared transcript reducer and transcript UI primitives rather than duplicating SDK wiring or transcript rendering.
- **TR-5** — Real-time bot transcript events and bot list updates must be broadcast from the main process over the application's typed event channel (`bots:event`, `bots:list`) and managed in the renderer through a dedicated profile-scoped store.
- **TR-6** — `agents.md` generation round-trip, SQLite schema and cascading deletes, quote persistence and prompt formatting, transcript reducer reuse, and bot lifecycle edge cases (including write-failure abort and missing session file recovery) must be covered by unit tests; end-to-end bot creation, `agents.md` creation, messaging, lazy `pi/` session file creation, quote-reply round-trip, restart continuation, and deletion must be covered by Electron E2E tests against a stand-in AI endpoint.
- **TR-7** — Compaction must only rewrite the model-facing agent session file; the SQLite `bot_messages` transcript must remain unmodified apart from appended compaction status notices.
- **TR-8** — Full-text history search must use an external-content SQLite FTS5 virtual table (`bot_messages_fts`) over `bot_messages.search_text` with BM25 ranking, maintained in application write paths without SQLite triggers, indexing plain text (user text, assistant text, and tool summary) rather than raw JSON payloads or thinking text, and strictly scoped to the requesting bot's `bot_id`.
- **TR-9** — Long-term memory must be persisted in a `bot_memory` table (`id`, `bot_id` with `ON DELETE CASCADE`, `kind` in `fact | preference | decision | entity`, `content`, `source_message_id`, `created_at`, `updated_at`, `last_used_at`) indexed on `(bot_id, kind)`, paired with an external-content FTS5 virtual table (`bot_memory_fts`) maintained in application write paths; `remember` must upsert normalized duplicates rather than creating duplicate rows and prune excess rows above 500 per bot by oldest `last_used_at`.
- **TR-10** — Compaction settings resolution, `compaction_end` forwarding, FTS5 insert/update/delete synchronization and BM25 ranking, `bot_search_history` / `bot_read_message` scoping and thinking exclusion, `remember` upsert/deduplication, `recall_memories` search, and 500-memory LRU pruning must be covered by unit tests; manual compaction notice round-trip, post-compaction history lookup of pre-compaction text, and `remember` → restart → prompt memory injection must be covered by Electron E2E tests against a stand-in AI endpoint, and `node:sqlite` FTS5 availability must be verified under the bundled Electron runtime.
- **TR-11** — Idle compaction settings (`resumeCompactIdleMs`, `resumeCompactMinTokens`, and `proactiveIdleCompact`) must be persisted in each bot's `settings` JSON column with backward-compatible defaults; last activity timestamps must reuse `bots.last_message_at`; session context size and already-compacted checks between session hydration and prompt dispatch must be computed purely locally without provider calls; and lazy compact-on-resume must run no background timers or work while a bot is idle.
- **TR-12** — Idle-threshold and token-floor evaluation, per-bot settings round-trip persistence, failure-policy fallback against a failing summarization endpoint, and opt-in proactive idle timer behavior must be covered by unit tests; resuming a bot after exceeding the idle threshold above and below the token floor must be covered by Electron E2E tests against a stand-in AI endpoint verifying `compaction_start` and `compaction_end` notices precede the resuming prompt turn while SQLite `bot_messages` remains intact.
- **TR-13** — The tool registry must expose a typed contract (`BotTool`, `BotToolContext` carrying `{ botId, profileIdentity, emit, signal }`, permission categories, approval policies, and policy evaluation) and produce a session tool set consumed directly by the AI backend rather than hard-coded tool lists; `profileIdentity` must reflect the active profile's git identity so future repository actions inherit the profile's identity without extra configuration.
- **TR-14** — Per-bot persisted `"always"` tool approvals must be stored in SQLite (`bot_tool_approvals` keyed by `(bot_id, tool_name)` with `ON DELETE CASCADE` to `bots`) and loaded when a bot session starts; approval-required `opengit-action` and `agent-management` tools must not be bypassed by switching a bot to `full` access mode.
- **TR-15** — Sandbox confinement must canonicalize paths against the bot's real home directory (resolving symlinks and existing ancestors for not-yet-created targets) and inspect shell commands for out-of-home path references, enforced before tool execution in both policy evaluation and the AI backend session layer.
- **TR-16** — Registry resolution, policy evaluation across all categories and approval policies, `BotToolContext` delivery, sandbox path/symlink/command blocking, SQLite approval persistence, per-bot `bot_messages` auditing, and `bot`-scoped activity-log auditing must be covered by unit tests; approval card allow/deny/`always` persistence across restart and out-of-home path blocking must be covered by Electron E2E tests against a stand-in AI endpoint.

## Constraints

### Functional constraints

- **C-1** — All bot definitions, home folders, SQLite databases, and session files must remain strictly local to the user's machine and isolated per opengit profile; no external account or cloud service is required beyond the user's configured AI provider.
- **C-2** — Bot sessions must never read ambient external agent configuration directories or environment API keys; they must strictly use opengit's configured AI providers and models.

### Technical constraints

- **C-3** — Must use Node's built-in `node:sqlite` (`DatabaseSync`) on Node 22+ and Electron 45 without requiring native addon rebuilds, with a clean fallback adapter if `node:sqlite` is unavailable.
- **C-4** — Bot IDs must be valid filesystem folder names and valid agent session identifiers (alphanumeric ASCII with internal hyphens, starting and ending with an alphanumeric character) across macOS, Linux, and Windows.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Electron E2E test (opening and resizing the Bots pane from the top-right toolbar button in a repository view and from the welcome screen with no repository open) |
| FR-2 | Electron E2E test (verifying initials avatar, bot name, last-message preview, timestamp, unread indicator, working indicator, and `+ New bot` action in the list view) |
| FR-3 | Unit test and Electron E2E test (creating a bot writes its home folder and valid `agents.md`, assigns a unique slug-based ID, and inserts its SQLite row without creating a session file) |
| FR-4 | Electron E2E test (opening a bot renders right-aligned user bubbles, left-aligned Markdown bot bubbles, timestamps, collapsed tool-call chips, and model/reasoning/access controls) |
| FR-5 | Unit test and Electron E2E test (first prompt lazily creates a `.jsonl` session file under `pi/` linked by the bot ID and persists user and assistant rows in `bot_messages`) |
| FR-6 | Unit test and Electron E2E test (restarting the app resumes the same `.jsonl` session file; deleting the `.jsonl` file preserves the SQLite UI transcript and creates a fresh session under the same bot ID on next message) |
| FR-7 | Unit test and Electron E2E test (updating a bot rewrites `agents.md` and updates SQLite; a simulated write failure leaves the SQLite row unchanged) |
| FR-8 | Unit test and Electron E2E test (confirming deletion aborts/disposes the live session, removes `bots/<botId>` recursively, and cascades deletion of `bot_messages`) |
| FR-9 | Unit test and Electron E2E test (quoting a message attaches a composer quote block, persists `quote` in `bot_messages` payload JSON, renders the quoted block with the sent bubble, passes quoted context to the model, and survives restart) |
| FR-10 | Unit test (verifying default access mode inheritance, per-bot persisted access override, working directory set to bot home, and omission of the read-only Git tool) |
| FR-11 | Unit test and Electron E2E test (enforcing a single live session per bot, aborting active runs, showing busy indicators, and tracking unread state) |
| TR-1 | Unit test (verifying WAL mode, foreign-key cascade, and profile-scoped `bots.sqlite` + `bots/<botId>/{agents.md, pi/}` layout) |
| TR-2 | Unit test (verifying all `bots` and `bot_messages` columns, relative `pi_session_file`, and `quote` payload persistence) |
| TR-3 | Unit test (verifying `agents.md` YAML frontmatter round-trip, atomic write, and explicit persona prompt delivery without context-file auto-discovery) |
| TR-4 | Code review and unit tests (confirming shared AI backend extension, shared transcript reducer reuse, and extracted shared transcript UI components) |
| TR-5 | Unit test and Electron E2E test (verifying live `bots:event` streaming and `bots:list` updates through the renderer store) |
| TR-6 | Passing desktop unit tests and Electron E2E tests against a stand-in AI endpoint |
| FR-12 | Unit tests (verifying model-aware compaction settings defaults, persistence in `bots.settings`, and live session application) |
| FR-13 | Unit tests and Electron E2E test (triggering **Compact now** from the bot menu with optional focus instructions, verifying `compaction_start` and `compaction_end` notices appear in the transcript while SQLite history stays intact) |
| FR-14 | Unit tests and Electron E2E test (sending a message, compacting the session, verifying `bot_search_history` and `bot_read_message` find and read pre-compaction messages including tool output and excluding thinking, and remain usable in read-only mode) |
| FR-15 | Unit tests (verifying `remember` upsert/deduplication, `recall_memories` FTS search, and persona prompt guidance) |
| FR-16 | Unit tests and Electron E2E test (verifying `remember` → app restart → `## Long-term memory` section injected into next session's prompt within count/token caps, and LRU pruning at 500 memories per bot) |
| TR-7 | Unit test and Electron E2E test (verifying compaction updates the pi session file while preserving all prior `bot_messages` rows untouched) |
| TR-8 | Unit tests and Electron runtime verification (verifying `bot_messages_fts` integrity, insert/update/delete sync without triggers, plain-text indexing, BM25 ranking, bot-ID isolation, and `node:sqlite` FTS5 support under Electron) |
| TR-9 | Unit tests (verifying `bot_memory` schema, cascade delete, `bot_memory_fts` integrity, upsert deduplication, `last_used_at` updates, and 500-memory LRU pruning) |
| TR-10 | Passing desktop unit tests, Electron E2E tests against a stand-in AI endpoint, and Electron `node:sqlite` FTS5 runtime check |
| FR-17 | Unit tests and Electron E2E test (simulating >30 min idle above the token floor emits `compaction_start` and `compaction_end` before the resuming prompt turn and sends compacted context; short idle and below-floor transcripts skip compaction) |
| FR-18 | Unit tests (failing summarization endpoint logs the error and dispatches the queued user prompt without blocking) |
| FR-19 | Unit tests (settings round-trip for custom idle threshold, token floor, and opt-in proactive idle compaction timer behavior, verifying no background timer runs when off by default) |
| TR-11 | Unit tests (verifying `settings` JSON round-trip with defaults, local context-size inspection without provider calls, `last_message_at` tracking, and zero timers on the default lazy path) |
| TR-12 | Passing desktop unit tests and Electron E2E tests against a stand-in AI endpoint |
| FR-20 | Unit tests (verifying registry registration, schema/category/approval metadata, retrieval tool migration, and AI backend session creation from a registry-built tool set) |
| FR-21 | Unit tests and Electron E2E test (verifying default category policies, approval card allow/deny flow, `"always"` persistence per tool per bot across restart without leaking across bots, and `"once"` re-prompting) |
| FR-22 | Unit tests and Electron E2E test (verifying relative traversal, absolute paths, tilde paths, symlinks escaping the bot home folder, and out-of-home shell commands are blocked while in-home access succeeds) |
| FR-23 | Unit tests and Electron E2E test (verifying every tool call is persisted as a `tool` item in `bot_messages` and executed mutating actions are recorded in the activity log under `scope: 'bot'`) |
| TR-13 | Unit tests (verifying registry contract, `BotToolContext` fields including `profileIdentity`, `emit`, and `signal`, and AI backend session creation from registry tool sets) |
| TR-14 | Unit tests (verifying `bot_tool_approvals` schema, migration, cascading delete, per-bot isolation, and non-bypass of `opengit-action`/`agent-management` in `full` mode) |
| TR-15 | Unit tests (verifying symlink/ancestor canonicalization and shell command path inspection in both policy evaluation and backend execution) |
| TR-16 | Passing desktop unit tests and Electron E2E tests against a stand-in AI endpoint |
