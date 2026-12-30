---
status: implemented
tags: ["#notifications", "#agent-chat", "#agents", "#ux"]
created: 2026-12-18
updated: 2026-12-30
related: [docs/specs/system-notifications-default-off.md, docs/specs/app/notifications-preferences.md, docs/specs/bots/dedicated-bots-window.md]
---

# Completion notification suppression while actively engaged

## Context

When operating system notifications are enabled, OpenGit posts a desktop notification whenever a built-in agent chat run settles or a terminal CLI agent finishes a turn. During an interactive back-and-forth conversation, every completed turn triggers a separate OS notification even though the user is actively viewing or interacting with that conversation.

To avoid noisy notification spam without hiding completions for unattended agents (see [issue #49](https://github.com/danyo1399/opengit/issues/49)), OpenGit suppresses OS notifications for non-failing completions while the user is actively engaged with that specific chat session or terminal, while keeping in-app notification recording unchanged.

## Goals

- Eliminate duplicate OS notifications during active, interactive conversations with built-in agent chat or terminal CLI agents.
- Continue notifying promptly via OS notifications for unattended or abandoned agent runs and for all failures.
- Keep the in-app notification log complete regardless of whether an OS notification was suppressed.

## Non-goals

- Adding a user-facing setting to customize the quiet window duration.
- Tracking individual keystrokes inside terminal sessions.
- Suppressing, deduplicating, or altering in-app notification bell entries.
- Changing how the global system notifications opt-in preference works.

## Functional requirements

- **FR-1** — The system must track a most recent interaction timestamp independently for each built-in agent chat session and each terminal.
- **FR-2** — For a built-in agent chat session, sending or queueing a message, focusing the chat panel while showing that session, and viewing or leaving that session in the active repository tab must refresh its last-interaction timestamp.
- **FR-3** — For a terminal, showing or leaving that terminal in the open terminal panel of the active repository tab must refresh its last-interaction timestamp; terminal keystrokes must not be tracked.
- **FR-4** — When a non-failing completion occurs for a source that is currently visible (the active repository tab displays that chat session in the open chat panel, or displays that terminal in the open terminal panel), the system must record the in-app notification and must not post an OS notification.
- **FR-5** — When a non-failing completion occurs for a source that is not currently visible, the system must skip the OS notification if less than 60 seconds have elapsed since that source's last interaction, while still recording the in-app notification.
- **FR-6** — Each new interaction with a source must slide its 60-second quiet window forward from the time of that interaction.
- **FR-7** — Once 60 seconds or more have elapsed since a source's last interaction and the source is not currently visible, the very next non-failing completion must post an OS notification (when OS notifications are enabled), with no extra grace response.
- **FR-8** — Failed completions (failed chat runs, failed terminal agent status transitions, and non-zero exits of unhooked terminal agents) must always post an OS notification when OS notifications are enabled, even while the source is visible or within the quiet window.
- **FR-9** — A terminal belonging to another worktree that is hosted in the background and not displayed in the active repository tab must not be treated as visible.
- **FR-10** — For profile-scoped Bots running in the dedicated Desktop **Bots** window (see `docs/specs/bots/dedicated-bots-window.md`), main-process OS bot notification suppression must treat a bot as actively visible only when the Bots window is open, focused, and displaying that bot (not Skill Library); selecting a bot in an unfocused or closed Bots window must not suppress OS notifications, and OS bot notifications must continue to be posted when the primary window is closed.

## Technical requirements

- **TR-1** — The quiet window duration must be defined as a fixed 60 000 ms (60 s) constant and must not be persisted or exposed in user settings.
- **TR-2** — The suppression decision must be a pure evaluation over last-interaction timestamp, current timestamp, visibility, failure flag, and quiet window duration, free of platform-specific or DOM dependencies.
- **TR-3** — Stored interaction timestamps for a closed terminal must be discarded when that terminal is closed so engagement state does not grow without bound.
- **TR-4** — The suppression decision must be verified with unit tests covering recent interaction, active visibility, exact and past quiet-window lapse, sliding window resets, and failure bypass; end-to-end tests must verify that OS notifications are skipped during an engaged exchange and emitted after the quiet window lapses.

## Constraints

### Functional constraints

- **C-1** — For every completion eligible under the active profile's notification category policy (see `docs/specs/app/notifications-preferences.md`), in-app notifications must always be recorded unaffected by OS engagement suppression; categories disabled by policy are suppressed centrally before bell recording or OS delivery, while failures remain always eligible and bypass engagement suppression.
- **C-2** — OS notification suppression must respect the profile's existing system notifications preference; when that preference is disabled, no OS notifications are posted even after the quiet window lapses or on failure.

### Technical constraints

- **C-3** — Visibility must be determined from in-app tab and panel state without requiring the OS window to hold system focus, so automated headless/hidden-window tests and side-by-side window layouts behave consistently.
- **C-4** — Engagement timestamps are transient renderer-session state and must not require on-disk persistence or migration.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1, FR-2, FR-6 | Unit tests and store tests verifying independent per-session and per-terminal timestamps, updates on message send, focus, and tab/panel changes, and sliding-window extension |
| FR-3, FR-9 | Store unit tests confirming terminal visibility requires the terminal panel to be open showing that terminal in the active repository tab, excluding background foreign-worktree terminals, with no keystroke tracking |
| FR-4, FR-5, FR-7, TR-1, TR-2 | Unit tests checking the 60 000 ms constant and pure decision boundary (`< 60 000 ms` suppressed, `>= 60 000 ms` notifies immediately on next settle, visible always suppressed), plus Electron E2E test confirming skipped OS notifications while engaged and within the window, and emission after lapse |
| FR-8 | Unit and store unit tests confirming failed chat and terminal runs still emit OS notifications while visible and recently interacted with |
| FR-10 | Unit tests and Electron E2E test confirming OS bot notifications suppress only when the Bots window is open and focused on that bot, and still emit when unfocused, closed, or when the primary window is closed |
| TR-3 | Store unit test and code review confirming closing a terminal removes its stored interaction timestamp |
| TR-4, C-1, C-2, C-3, C-4 | Passing unit and Electron E2E suites using the test notification log file in a hidden window, confirming in-app entries are always written and OS notifications remain gated by the system notifications preference |
