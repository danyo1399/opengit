---
status: implemented
tags: ["#agents", "#worktrees", "#checkout", "#git"]
created: 2026-12-23
updated: 2026-12-23
related: [docs/specs/agents-panel-merged-worktree-detection.md, docs/specs/global-agents-indicator.md, docs/specs/unified-checkout-refresh.md]
---

# Agents panel checkout refresh cadence

## Context

The Agents panel displays a card for every non-bare checkout of the active repository with its uncommitted changes, ahead/behind counts, and merge state. Because linked worktrees do not push filesystem events directly to every open view, the panel combines reactive reloads with periodic polling.

Previously, the panel re-ran a full checkout scan whenever its view state received any agent status update, open-tab change, or fresh status/settings reference. During active agent sessions, high-frequency status events multiplied the intended 2–5 s polling cadence into roughly one full checkout scan per second per window, creating sustained CPU load, disk I/O, log bloat, and UI sluggishness.

## Goals

- Keep checkout-summary scanning bounded to the intended 2 s (working) and 5 s (idle) cadence regardless of agent status event volume.
- Coalesce bursts of working-tree status and HEAD updates into a single debounced scan rather than launching one scan per event.
- Preserve prompt refreshes for genuine checkout-structure, configuration, and explicit user-action changes (such as locking or removing a worktree).
- Scope the faster 2 s cadence to repositories that actually have an actively working agent.

## Non-goals

- Unifying checkout polling across the Agents panel, commit-graph WIP rows, and the global agents indicator (specified in `docs/specs/unified-checkout-refresh.md`).
- Changing git subprocess logging verbosity or levels (tracked separately).
- Batching or optimizing the individual git commands executed inside a single checkout scan (tracked separately).
- Adding filesystem watchers to every linked worktree checkout.

## Functional requirements

- **FR-1** — When the Agents panel displays a repository and no agent is actively working in any checkout of that repository, it must execute at most one checkout scan per repository per 5 s window during steady state.
- **FR-2** — When at least one agent session or built-in agent chat is actively working in any checkout of the displayed repository, the panel must execute at most one checkout scan per repository per 2 s window, regardless of how many agent status events arrive.
- **FR-3** — Agent status updates that only change session text, activity, metadata, or open-tab state must not trigger an immediate checkout scan; only transitions into or out of the repository's actively working state may adjust the polling interval.
- **FR-4** — Bursts of changes to the active checkout's working-tree status (HEAD, branch tracking, or changed-file entries) or active HEAD commit must be coalesced with a 1 s debounce window so a burst produces at most one scan after the burst settles, while still honoring the 2 s minimum interval when an agent is working.
- **FR-5** — Genuine structural or configuration changes — adding, removing, locking, unlocking, or pruning a linked worktree, changing the ignored-artifact patterns, or completing an explicit lock/unlock/remove action in the panel — must trigger an immediate checkout refresh (coalescing concurrent immediate requests into at most one follow-up scan).
- **FR-6** — Initial hydration of repository state when opening or switching to a repository must not launch a duplicate checkout scan beyond the panel's initial load.

## Technical requirements

- **TR-1** — Scheduling, debouncing, adaptive interval transitions, in-flight deduplication, and value-based trigger-key derivation must live in a pure scheduler module with no Electron, DOM, or UI-store dependencies so timing invariants can be verified deterministically in Node unit tests.
- **TR-2** — At most one checkout scan may be in flight per panel instance at a time; a scan taking longer than the active poll interval must wait a full interval after completing before the next periodic scan begins.
- **TR-3** — Completing a debounced or immediate scan must reset the periodic poll timer so a previously scheduled interval tick never stacks on top of the completed scan.
- **TR-4** — A failed checkout scan must surface its error state without terminating subsequent scheduled polls; unmounting or switching repositories must cancel pending timers, discard stale in-flight results, and unblock any waiting immediate callers.
- **TR-5** — Idle cadence, working cadence under status churn, debounce coalescing and poll-timer reset, adaptive interval transitions, in-flight coalescing, slow-scan spacing, error recovery, disposal, and trigger-key/working-agent scoping must be covered by automated unit tests with controlled fake timers.

## Constraints

### Functional constraints

- **C-1** — Checkout refresh scheduling must operate entirely locally and offline using only local repository state and in-memory agent activity.

### Technical constraints

- **C-2** — The scheduler must run in both the Electron renderer and Node 22 unit-test environments without native or browser-only dependencies.
- **C-3** — Change-detection keys must compare semantic values rather than object identity so equivalent snapshots produced on unrelated refreshes do not trigger scans.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Unit test with fake timers verifying idle polling runs at most once per 5 s window |
| FR-2, FR-3 | Unit test with fake timers simulating rapid working-state toggles and repeated schedule requests verifying at most one scan per 2 s window; repository-scoped working-agent helper tests |
| FR-4, TR-3 | Unit test with fake timers verifying a burst of status changes emits a single scan after 1 s debounce and resets the 5 s poll timer |
| FR-5 | Unit test verifying concurrent immediate requests coalesce into a single follow-up scan; code review confirming structural/config changes and explicit actions request immediate refresh |
| FR-6, C-3 | Unit tests for value-based trigger keys and code review confirming baseline guarding skips duplicate hydration scans |
| TR-1, C-1, C-2 | Pure scheduler module with no DOM/Electron/Zustand imports, passing desktop unit suite |
| TR-2 | Unit test verifying slow scans exceeding the poll interval wait a full interval after completion before running again |
| TR-4 | Unit tests verifying error recovery after a rejected scan and timer cancellation/unblocking on disposal; code review confirming stale-result guard on repository switch/unmount |
| TR-5 | Passing desktop unit suite, workspace typecheck, and desktop build |
