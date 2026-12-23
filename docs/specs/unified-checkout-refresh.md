---
status: implemented
tags: ["#agents", "#worktrees", "#checkout", "#git"]
created: 2026-12-23
updated: 2026-12-23
related: [docs/specs/agents-panel-checkout-refresh-cadence.md, docs/specs/global-agents-indicator.md]
---

# Unified checkout refresh

## Context

Multiple views in the application display checkout summaries (dirty counts, ahead/behind status, and merge state) for a repository and its linked worktrees: the Agents panel, the global agents indicator, the left panel's worktree list, and commit-graph WIP rows. Previously, each surface ran its own independent periodic poller against the same repositories, multiplying subprocess load, allowing overlapping scans, and offering no shared invalidation across worktrees or windows.

This spec defines a single per-repository refresh owner in the renderer paired with a shared main-process cache and event-driven invalidation so every consumer reads consistent checkout data from one coordinated refresh path.

## Goals

- Maintain exactly one periodic checkout-refresh scheduler per canonical repository across all renderer consumers.
- Drive refreshes from filesystem and mutation events first while keeping adaptive polling only as a backstop for unmonitored linked-worktree edits.
- Deduplicate concurrent scans and reuse fresh cached checkout summaries in the main process across linked worktrees and multiple windows.
- Preserve existing consumer scoping so unsubscribed repositories never poll and unrelated views remain unaffected.

## Non-goals

- Changing which git commands execute inside a single checkout scan or optimizing per-worktree git subprocess count.
- Adding recursive filesystem watchers to every linked worktree's working tree directory.
- Changing how individual views render checkout cards, WIP rows, or attention badges.
- Replacing one-shot, user-triggered checkout lookups (such as opening a session-fork workspace picker).

## Functional requirements

- **FR-1** — All periodic checkout-summary consumers for the same canonical repository (Agents panel, global agents indicator, left panel worktree list, and commit-graph WIP rows) must share a single refresh path and execute at most one scheduled scan per repository at a time.
- **FR-2** — When a new consumer subscribes to a repository that is already active in the coordinator, it must receive the current cached snapshot without triggering an extra immediate scan.
- **FR-3** — The shared refresh cadence for a canonical repository must be 2 s while any active consumer reports a working agent in that repository, and 5 s when all consumers report idle.
- **FR-4** — When all consumers unsubscribe from a repository, periodic polling for that repository must stop immediately, pending timers must be cancelled, and any stale in-flight response must be discarded.
- **FR-5** — Repositories with no active subscribers (including repositories with no open ready or stopped agent terminals when viewed only by the global agents indicator) must not be polled.
- **FR-6** — Changes to `.git` metadata — including HEAD, index, refs, in-progress operation state, and linked-worktree metadata (add/remove/lock/config/gitdir/commondir) — must invalidate the main-process cache for that repository and schedule a debounced refresh for active subscribers.
- **FR-7** — Mutating git operations, default-branch override changes, and changes to ignored-artifact pattern settings must invalidate affected cached checkout summaries so the next scan reflects the new state.
- **FR-8** — When a fresh checkout scan completes in the main process, the updated summary list must be broadcast to open windows so active subscribers absorb the update and push their backstop poll timers forward rather than running redundant follow-up scans.
- **FR-9** — Explicit structural changes and user actions (such as locking, unlocking, or removing a worktree, changing ignored-artifact patterns, or opening the global agents popover) must be able to bypass the short-lived cache to run a fresh scan after any in-flight scan settles.
- **FR-10** — Failed checkout scans must preserve previously loaded checkout summaries for active subscribers, surface the error state without crashing or stopping future scheduled refreshes, and clear the error upon the next successful scan.

## Technical requirements

- **TR-1** — Checkout coordination, working-state aggregation, event routing, and external-update absorption must live in a pure, platform-independent coordinator module with no Electron, DOM, React, or UI-store dependencies so invariants can be tested deterministically in Node unit tests.
- **TR-2** — The main-process checkout cache and in-flight deduplicator must be keyed by normalized canonical repository identity (common git directory) and active ignored-artifact pattern set, with no Electron dependencies so it can be tested directly in Node unit tests.
- **TR-3** — Concurrent checkout scan requests for the same canonical repository, generation, and ignored-artifact pattern set must coalesce onto a single in-flight scan promise.
- **TR-4** — Within the main-process cache TTL window (1.5 s), non-forced requests for the same repository and pattern set must return the cached result without spawning a new scan unless invalidated.
- **TR-5** — If a repository is invalidated or its ignored-artifact patterns change while a scan is in flight, the in-flight scan must not populate the cache or broadcast stale data, and subsequent callers must wait for that scan to settle before running a single coalesced fresh scan so scans never overlap.
- **TR-6** — Worktree-metadata classification must recognize linked-worktree metadata files and directory changes inside `.git` without misclassifying unrelated working-tree directories of the same name.
- **TR-7** — Broadcast checkout-update events must be excluded from verbose per-event debug logging to preserve quiet log volume during normal activity.
- **TR-8** — Coordinator behavior, main-process cache deduplication and invalidation, external-completion timer reset, linked-worktree metadata classification, and real-git cross-worktree cache sharing must be covered by automated unit tests.

## Constraints

### Functional constraints

- **C-1** — Checkout refresh coordination, caching, and invalidation must operate entirely locally and offline using only local repository metadata and in-memory state.

### Technical constraints

- **C-2** — Pure coordinator, scheduler, and cache modules must run in both Electron and Node 22 unit-test environments without native or browser-only dependencies.
- **C-3** — Path normalization for cache and coordinator keys must treat trailing separators and separator style variants (`/` vs `\`) as identical.
- **C-4** — Standalone checkout-API callers without an explicit cache configured must still receive in-flight deduplication without stale TTL caching across direct external git mutations.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1, FR-2, TR-1 | Unit tests verifying multiple subscribers to the same canonical repository share one scan and one scheduler, and late subscribers receive cached snapshots without extra scans |
| FR-3 | Unit tests with fake timers verifying working-state OR-aggregation transitions cleanly between 2 s working and 5 s idle cadences as subscribers toggle or unsubscribe |
| FR-4, FR-5 | Unit tests verifying unsubscribing the last subscriber cancels timers and discards stale in-flight responses, and unsubscribed repositories ignore change notifications |
| FR-6, TR-6 | Unit tests covering classification of linked-worktree metadata inside and outside `.git` directories, and coordinator routing of repository-change events to subscribed channels |
| FR-7, TR-5 | Unit tests verifying invalidation by key and globally, mid-flight invalidation preventing stale cache writes and overlapping scans, and real-git verification of default-branch override invalidation |
| FR-8, TR-7 | Unit tests verifying external-update absorption suppresses identical notifications and resets backstop poll timers, plus code review confirming broadcast event suppression from verbose logging |
| FR-9 | Unit tests verifying forced refreshes bypass TTL cache while still coalescing concurrent fresh scans |
| FR-10 | Unit tests verifying failed scans retain prior checkouts, publish the error once, and recover on subsequent success |
| TR-2, TR-3, TR-4, C-3, C-4 | Unit tests for normalized key matching, concurrent in-flight coalescing, TTL reuse/expiry, and real-git cross-worktree cache sharing |
| TR-8, C-1, C-2 | Passing desktop unit suite, workspace typecheck, and desktop build |
