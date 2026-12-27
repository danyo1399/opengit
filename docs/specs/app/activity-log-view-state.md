---
status: implemented
tags: ["#app", "#bots", "#navigation", "#profiles", "#ux"]
created: 2026-12-27
updated: 2026-12-27
related: [docs/specs/bots/ai-request-inspector.md]
---

# Activity log view state preservation across view switches

## Context

Switching away from the Activity log tab—for example, to a repository or bot chat view to send another prompt—and returning previously reset the Activity log to its default scope, cleared active filters, collapsed expanded entries, scrolled back to the bottom, and closed any open AI Request Inspector.

This spec defines session-level preservation of Activity log UI state, per-log scroll and live-follow anchoring, open AI Request Inspector state continuity, graceful reconciliation of stale selections, log-clear cleanup, and per-profile isolation (see [issue #150](https://github.com/danyo1399/opengit/issues/150)).

## Goals

- Preserve the user's Activity log view state—selected scope, repository, bot filter, search text, Errors-only filter, expanded entry, scroll position, live-follow state, and open AI Request Inspector UI state—across tab switches and view unmount/remount within a running application session.
- Keep the tab bar reachable while an AI Request Inspector is open so users can switch between inspecting an exchange and interacting with another tab without dismissing the inspector.
- Restore scroll positions without forcing a jump to the bottom when the user had scrolled up, while preserving automatic live-follow when the user was at the bottom.
- Reconcile deleted or cleared repositories, bots, entries, and AI exchanges gracefully on return, and prevent any Activity view state from leaking across profiles.

## Non-goals

- Persisting Activity log UI view state (filters, scroll offsets, or open inspector state) across full application restarts.
- Persisting non-AI in-memory Activity log entries across application restarts.
- Synchronizing Activity log UI state across separate profile windows or Remote Web clients.

## Functional requirements

- **FR-1** — Leaving the Activity log view for another tab or view and returning within the same application session must preserve:
  - the selected scope (`Application`, `Repository`, or `Bots`);
  - the selected repository (falling back gracefully to an available open or logged repository, or `Application` scope when none remain, if the previously selected repository is no longer available);
  - the selected bot filter (`All bots` or a specific bot);
  - the text filter query and the `Errors only` toggle;
  - the expanded activity entry (remaining expanded if still present and expandable).
- **FR-2** — When an AI Request Inspector was open in the `Bots` scope before switching away, returning to the Activity log must reopen that exchange (if it still exists) and restore its active tab (`Request`, `Response`, or `Raw JSON`), in-viewer search query, expanded/collapsed card state (including default expand/collapse state, `Earlier context` expansion, and the `How to read this` legend), and inspector body scroll position.
- **FR-3** — Switching tabs while an AI Request Inspector is open must be possible directly from the application tab bar without first closing the inspector; explicitly closing the inspector (via close button, backdrop click, or Escape) must persist as closed across subsequent view switches.
- **FR-4** — Scroll offset and live-follow (`atEnd`) state must be tracked per scope/log (including per repository and per bot filter):
  - returning to a log where the user had scrolled up must restore that scroll position after entries have loaded and rendered without flashing or jumping to the bottom;
  - incoming live entries arriving while away or while viewing must not pull the scroll position to the bottom unless the user was previously at the end of that log;
  - returning to a log where the user was at the end must stay scrolled to the newest entry and continue auto-following new live entries.
- **FR-5** — In-view interactions must preserve existing semantics:
  - changing scope, repository, or bot filter within the Activity log must load and filter entries immediately;
  - changing scope away from `Bots` must close any open AI Request Inspector;
  - if a preserved bot selection no longer exists in the loaded bot log, the bot filter must fall back to `All bots`;
  - if a preserved open AI exchange was deleted, pruned, or cleared while away, returning to the Activity log must close the inspector gracefully instead of stranding the user in an error state.
- **FR-6** — Clearing a log must clear stale expanded-entry and inspector state and reset scroll anchoring for the cleared log while retaining sensible scope and filter state (falling back the bot filter to `All bots` when a specific bot's log is cleared).
- **FR-7** — Activity log entries and Activity view UI state must be isolated per profile and must never leak across profile switches.

## Technical requirements

- **TR-1** — Activity log UI state (scope, bot filter, text filter, Errors-only toggle, expanded entry identifier, inspector exchange identifier and UI state, and per-log scroll/live-follow state) must reside in a session-scoped renderer state store outside the view component lifecycle so unmount/remount preserves it without re-fetching unchanged UI state.
- **TR-2** — Scroll restoration must run before paint once the active log's entries are rendered and must distinguish programmatic scroll adjustments from user scrolling so hydration or restoration never overwrites a saved scrolled-up offset with `atEnd: true`.
- **TR-3** — Profile lifecycle transitions in the renderer must reset all cached Activity logs, load watermarks, and Activity view UI state, and must discard any in-flight log loads initiated under a prior profile.
- **TR-4** — Automated verification must cover:
  - unit/store tests exercising scope resolution and fallbacks, repository/bot/filter/Errors-only/expanded-entry persistence, AI Request Inspector open/update/close/scope-change transitions and controlled rendering, per-log scroll tracking, stale selection/exchange reconciliation on load, scoped and full log clearing, and profile-switch isolation with in-flight load cancellation;
  - Electron E2E tests verifying full Bots-scope state restoration across tab switches (scope, bot filter, search filter, Errors only, expanded entry, scrolled-up position, open AI Request Inspector with tab/cards/help/search/scroll), non-yanking live appends while away and while viewing, explicit inspector close persistence, scoped and full clear cleanup, profile-switch reset, and no regressions to existing Activity log and AI Request Inspector flows.

## Constraints

### Functional constraints

- **C-1** — All preserved Activity log view state must stay local to the active profile's desktop session and must not transmit diagnostic or filter state over the network.
- **C-2** — Opening the Activity log for the first time from a repository tab must still default to that repository's log.

### Technical constraints

- **C-3** — Must use the existing renderer state architecture and existing Activity log IPC APIs without adding external dependencies or new persistent database tables.
- **C-4** — Must remain compatible with standalone/uncontrolled rendering of the AI Request Inspector component in unit tests and server-side static rendering.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1, TR-1 | Store unit tests and Electron E2E test verify scope, repository, bot filter, text filter, Errors-only toggle, and expanded entry survive switching tabs and returning. |
| FR-2, FR-3, C-4 | Store unit tests, controlled inspector rendering tests, and Electron E2E test verify switching tabs directly while the inspector is open, restoring exchange/tab/search/cards/help/scroll on return, and persisting explicit close across tab switches. |
| FR-4, TR-2 | Store unit tests and Electron E2E test verify per-log scroll state, pre-paint restoration without bottom jump, and non-yanking live entry appends while scrolled up (both away and viewing). |
| FR-5, FR-6 | Store unit tests and Electron E2E test verify scope changes away from `Bots` close the inspector, stale bot/exchange selections reconcile gracefully on load/restore, and clearing a single bot or all bots cleans up stale inspector/expanded/scroll state while retaining scope and filters. |
| FR-7, TR-3 | Store unit tests verify profile-switch full reset and stale in-flight load discarding; Electron E2E test verifies launching a second profile starts with a clean default Activity log view. |
| TR-4, C-1, C-2, C-3 | Passing unit test suite plus passing Activity log, AI Request Inspector, and Activity view-state Electron E2E suites confirm all behaviors with no regressions. |
