---
status: implemented
tags: ["#agent-chat", "#bots", "#chat", "#history-recall", "#ux"]
created: 2026-12-21
updated: 2026-12-21
related: [docs/specs/bots/bots.md]
---

# Chat composer sent-message recall via ghost-text preview

## Context

Users working in built-in Agent Chat and Bot Chat frequently re-run, refine, or follow up on prompts they sent earlier in the same conversation. Previously, neither composer supported arrow-key recall, requiring manual scrolling and copy-pasting from the transcript.

This spec defines arrow-key recall of previously sent user messages in both the Agent Chat and Bot Chat composers. Candidates are previewed as dimmed ghost text rather than mutating the input value so users cannot accidentally send a recalled message by pressing Enter.

## Goals

- Allow users to cycle through previously sent messages in the active Agent Chat session or Bot Chat conversation using ↑ and ↓ when the composer is focused and empty (or whitespace-only).
- Surface recalled candidates as dimmed ghost text with a compact `tab` hint badge while keeping the input value untouched and sending disabled until the candidate is explicitly accepted.
- Persist recall history across restarts using the existing per-session transcript and per-bot message history storage with no new storage layer.

## Non-goals

- CLI-agent terminals and issue or pull request comment boxes.
- Cross-conversation or global message history shared across sessions or bots.
- Expanding multi-line ghost previews beyond roughly two visible lines (Tab always inserts the full text).
- Searching or fuzzy-filtering recall history.

## Functional requirements

- **FR-1** — When the Agent Chat or Bot Chat composer is focused, enabled, and its value is empty or whitespace-only, pressing unmodified `ArrowUp` or `ArrowDown` must cycle through that conversation's recall history instead of moving the caret.
- **FR-2** — When the composer contains non-whitespace text, is disabled, or an IME composition is active, `ArrowUp` and `ArrowDown` must preserve their normal behavior and must not trigger history recall.
- **FR-3** — When the conversation has no recallable user-sent messages, pressing `ArrowUp` or `ArrowDown` must be a no-op and the ghost preview and `tab` badge must never be displayed.
- **FR-4** — From the idle state (no active ghost), the first `ArrowUp` must preview the most recent sent message; subsequent `ArrowUp` presses must step to progressively older messages and wrap from the oldest back to the most recent.
- **FR-5** — While a ghost is active, `ArrowDown` must step to progressively newer messages; pressing `ArrowDown` past the most recent message must dismiss the ghost and return to the underlying draft (empty or whitespace-only) with the normal placeholder restored; pressing `ArrowDown` from the idle state must wrap to the oldest sent message.
- **FR-6** — While a ghost preview is active, the candidate must render dimmed inside the composer in place of the normal placeholder alongside a small `tab` hint badge, the underlying input value must remain unchanged, and the send button must remain disabled.
- **FR-7** — Pressing unmodified `Enter` while a ghost preview is active must never send the ghost text or submit the composer.
- **FR-8** — Pressing unmodified `Tab` while a ghost preview is active must insert the full candidate text into the composer value, place the caret at the end of the inserted text, clear the ghost preview and badge, and restore normal send availability.
- **FR-9** — Multi-line ghost previews must be visually truncated to approximately two lines with ellipsis; accepting the ghost with `Tab` must still insert the complete untruncated text.
- **FR-10** — An active ghost preview must be dismissed on `Escape` (without dismissing an attached pending quote in Bot Chat on the same keypress), typing or changing the input value, blurring the composer, switching sessions or bots, or sending a new message.
- **FR-11** — Recall history must include only user-sent messages scoped to the active Agent Chat session or Bot Chat conversation, excluding assistant/bot replies, tool outputs, approvals, notices, and bot-origin or system-origin inbound messages.
- **FR-12** — Recall entries must be trimmed of surrounding whitespace, skip empty/whitespace-only entries, collapse consecutive identical messages (while keeping non-consecutive duplicates), and retain at most the 50 most recent unique entries per conversation.

## Technical requirements

- **TR-1** — Both the Agent Chat and Bot Chat composers must share a single reusable recall behavior contract and shared ghost-text/badge presentation styles rather than duplicating cycling or preview logic.
- **TR-2** — Recall history must be derived solely from the existing in-memory and persisted per-session transcript (including queued user messages in Agent Chat) and per-bot message history (excluding queued inbound messages in Bots); no new persistence store, schema migration, or IPC channel may be introduced.
- **TR-3** — Incoming assistant streaming updates or non-history transcript changes must not clear or reset an active ghost preview.
- **TR-4** — When a candidate is accepted via `Tab`, caret placement at the end of the full inserted text must occur deterministically after the controlled input value updates.
- **TR-5** — History extraction (origin filtering, trimming, consecutive deduplication, 50-entry cap, newest-first ordering), cycling/wrapping transitions, and keydown action evaluation must be covered by unit tests; focus, preview, badge, disabled send, Enter blocking, Tab accept with caret placement, multi-line truncation, dismissal paths, session/bot isolation, `Escape` precedence over pending quotes in Bots, and persistence across app restart must be verified by Electron E2E tests.

## Constraints

### Functional constraints

- **C-1** — Sent-message recall must work completely offline without network access.
- **C-2** — Recall history must remain strictly local to the active profile on the user's machine and scoped per conversation.

### Technical constraints

- **C-3** — Must run within the existing Electron and React renderer architecture across macOS, Linux, and Windows with no new dependencies.
- **C-4** — Must continue reading existing persisted Agent Chat transcripts and Bot SQLite message tables without migration.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Unit tests (empty and whitespace-only trigger checks) and Electron E2E tests for both Agent Chat and Bot Chat composers |
| FR-2 | Unit tests (non-empty value, disabled, and IME composing guards) |
| FR-3 | Unit tests (empty history no-op) and Electron E2E tests verifying no ghost or badge renders before the first message is sent |
| FR-4 | Unit tests (newest-first stepping and oldest-to-newest wrap) and Electron E2E tests in both composers |
| FR-5 | Unit tests (newer stepping, return to draft, idle wrap-to-oldest) and Electron E2E tests including whitespace-only draft preservation |
| FR-6 | Electron E2E tests verifying dimmed ghost overlay replaces placeholder, `tab` badge is shown, input value stays unchanged, and send button stays disabled |
| FR-7 | Unit tests (`Enter` blocked when ghost active) and Electron E2E tests verifying pressing `Enter` while previewing sends nothing |
| FR-8 | Unit tests (`Tab` accepts full text) and Electron E2E tests verifying inserted value, caret at end, cleared ghost/badge, and enabled send button |
| FR-9 | Electron E2E test verifying a 4-line ghost overflows its ~2-line clamped box while `Tab` inserts all 4 lines |
| FR-10 | Unit tests (`Escape` dismissal) and Electron E2E tests covering `Escape` (including preserving a pending Bot quote on first press), typing, blur, session/bot switch, and sending |
| FR-11 | Unit tests excluding assistant/tool/approval/notice and bot/system-origin items, plus Electron E2E tests confirming bot replies and other conversations' messages are excluded |
| FR-12 | Unit tests verifying trimming, empty filtering, consecutive duplicate collapsing, non-consecutive retention, and the 50-item cap |
| TR-1 | Code structure check and passing typecheck/tests across both composers using the shared hook and styles |
| TR-2 | Electron E2E restart tests reloading Agent Chat and Bot Chat history from existing persisted storage with no new storage layer |
| TR-3 | Unit/hook design (stable history list comparison) and Electron E2E tests confirming active ghost stability |
| TR-4 | Electron E2E tests asserting `selectionStart` and `selectionEnd` equal the full accepted message length after `Tab` |
| TR-5 | Passing workspace typecheck, desktop unit test suite, and Electron E2E suite for history recall |
