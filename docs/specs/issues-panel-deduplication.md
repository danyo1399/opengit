---
status: implemented
tags: ["#issues", "#github", "#saved-filters", "#triage"]
created: 2026-12-14
updated: 2026-12-14
---

# Issues panel saved-filter deduplication

## Context

In the left sidebar's Issues section, GitHub repositories can define repository-scoped saved filter groups (triage buckets such as `label:ready` or `state:closed`) rendered above the default issue group (`Assigned to me`, `All Open Issues`, or ad-hoc search results). Because saved filter groups and the default group issue independent queries against the forge, an issue that matches a saved filter previously appeared in both the saved filter group and the default list below it.

Treating saved filter groups as triage buckets and the default group as the remaining untriaged queue makes it clear at a glance which issues have already been categorized into a saved filter and which still need attention.

## Goals

- Remove issues already present in any successfully loaded saved filter group from the default issue group so issues are not duplicated into the untriaged queue.
- Preserve saved filter groups as faithful mirrors of their own queries.
- Never hide issues from the default group when a saved filter group is still loading or has failed to load.
- Keep the default group's count badge, visible items, and empty-state feedback accurate for the remaining untriaged issues across both `Assigned to me` and `All` scopes.

## Non-goals

- Deduplicating issues across multiple saved filter groups (if two saved filters match the same issue, both saved groups continue to show it).
- Changing how saved filter groups query, sort, cap, or render their own issues.
- Hiding or reordering the default issue group itself.
- Adding saved filter groups or saved-filter deduplication to non-GitHub issue providers.

## Functional requirements

- **FR-1** — Each saved filter group must remain a faithful mirror of its own query and display and count all matching issues returned by the forge, even when multiple saved filter groups return overlapping issues.
- **FR-2** — When at least one saved filter group exists, the default issue group must omit every issue that appears in the union of issues from settled saved filter groups.
- **FR-3** — Only saved filter groups that have finished loading successfully may suppress issues from the default group; saved groups that are idle, loading, or in an error state must suppress nothing.
- **FR-4** — Collapsed saved filter groups that have loaded successfully must suppress their matched issues from the default group in the same way as expanded groups, including immediately after launching the application or switching repositories while collapsed.
- **FR-5** — The default group's displayed count badge must equal the number of non-suppressed issues remaining in the default list rather than the raw forge query total, and its display limit and overflow link must apply to those remaining issues.
- **FR-6** — When the default group query returns one or more issues but every returned issue is suppressed by settled saved filter groups, the default group must display a count of `0` and an empty-state note stating that all issues (or all matching issues when a search filter is active) are shown in saved filters.
- **FR-7** — Default-group deduplication must behave identically under both the `Assigned to me` scope and the `All` scope, as well as when an ad-hoc filter query narrows the default group.

## Technical requirements

- **TR-1** — Deduplication must match issues by canonical issue identity across the full result list returned for each settled saved group, rather than only the capped slice rendered on screen.
- **TR-2** — Saved filter groups must load their query results on mount and refresh on repository issue-change events regardless of whether the group is expanded or collapsed, retrying on expand when a prior load errored.
- **TR-3** — Saved-group load state for deleted filters, edited queries, or previously active repositories must be discarded or reset immediately so stale results never suppress issues from the default group.
- **TR-4** — Deduplication logic and interactive panel behaviour (overlapping saved groups, loading/idle/error non-suppression, collapsed-group suppression across restarts, count accuracy, empty-state messaging, and both scopes) must be covered by automated unit tests and Electron E2E tests against a stand-in GitHub CLI.

## Constraints

### Functional constraints

- **C-1** — Deduplication must operate entirely client-side on the issue lists already fetched for the default group and saved filter groups without issuing extra forge requests.

### Technical constraints

- **C-2** — Must run in Electron across macOS, Linux, and Windows without changing the persisted saved-filter storage format.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Electron E2E test (overlapping saved filter groups each show and count all matching issues returned by their query) |
| FR-2 | Unit tests and Electron E2E test (issues present in settled saved groups are omitted from the default group) |
| FR-3 | Unit tests and Electron E2E test (idle, loading, and errored saved groups leave all unmatched issues visible in the default group) |
| FR-4 | Electron E2E test (collapsing a saved group and relaunching with the group collapsed preserves its count and default-group suppression) |
| FR-5 | Unit tests and Electron E2E test (default group count badge and rendered rows match the remaining non-suppressed issues) |
| FR-6 | Unit tests and Electron E2E test (default group displays count `0` and the saved-filters empty-state note when all default issues are suppressed) |
| FR-7 | Unit tests and Electron E2E test (both `Assigned to me` and `All` scopes deduplicate identically against settled saved groups) |
| TR-1 | Unit tests (canonical identity matching and suppression of issues beyond the visible per-group row cap) |
| TR-2 | Electron E2E test (collapsed saved groups load on launch and report accurate counts and suppression) |
| TR-3 | Unit tests and Electron E2E test (deleting or editing a saved filter immediately restores previously suppressed issues to the default group) |
| TR-4 | Passing unit test suite and Electron E2E saved-filter test suite |
