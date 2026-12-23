---
status: implemented
tags: ["#issues", "#github", "#gitlab", "#search", "#ux"]
created: 2026-12-23
updated: 2026-12-23
related: [docs/specs/issues-panel-deduplication.md]
---

# Issues panel closed issue search

## Context

In the left sidebar's Issues section, users can browse and search issues for repositories hosted on GitHub, GitLab, and Azure DevOps. Previously, typing a search query in the filter bar still defaulted to open issues only, so searching for a closed issue by title, label, keyword, or number returned nothing unless the user knew and typed an explicit closed-state qualifier. When `Assigned to me` was selected, searching for issues assigned to others or unassigned also returned no results with no prompt to broaden the scope.

Users expect searching from the Issues panel to find matching issues regardless of whether they are open or closed, and to open any issue directly by entering its number, while keeping default unfiltered lists focused on open issues.

## Goals

- Allow searching both open and closed issues from the Issues panel filter bar across GitHub, GitLab, and Azure DevOps without requiring a state qualifier.
- Support direct lookup and opening of open or closed issues by number (`#N` or `N`) from the Issues panel filter bar.
- Allow explicit state and assignee qualifiers in the filter bar to override default search state and scope.
- Keep unfiltered Issues panel lists, saved GitHub issue filters, and Launchpad open scopes defaulting to open issues.

## Non-goals

- Adding a dedicated `Closed` scope button to the left-panel Issues section segmented control.
- Changing how pull request or merge request filter bars default their state.
- Changing default-list behaviour or search syntax for Jira or Trello trackers.
- Changing saved GitHub issue filter deduplication semantics defined in `docs/specs/issues-panel-deduplication.md`.

## Functional requirements

- **FR-1** — When the Issues panel filter bar is empty (or contains only whitespace), both the `Assigned to me` and `All` scopes must continue to list open issues only.
- **FR-2** — When a user enters a non-empty search query in the Issues panel filter bar without an explicit state qualifier, the system must search across both open and closed issues on GitHub, GitLab, and Azure DevOps.
- **FR-3** — When a user includes an explicit state qualifier in the Issues panel filter bar (requesting open-only, closed-only, or all states), that explicit qualifier must override the default search state; if multiple state qualifiers are given, the last one wins.
- **FR-4** — When a user enters a bare issue number (with or without a leading `#`, optionally paired with an explicit state qualifier) in the Issues panel filter bar, the system must look up that issue directly by number and include it at the top of the results (deduplicated by issue number) whether it is open or closed, subject to any explicit state qualifier, and regardless of whether `Assigned to me` is active. Selecting the result must open the issue view in-app.
- **FR-5** — When a user enters an explicit assignee qualifier in the Issues panel filter bar while the `Assigned to me` scope is selected, the explicit assignee qualifier must override the `Assigned to me` filter instead of combining with it.
- **FR-6** — When a non-empty search under the `Assigned to me` scope returns no matching issues, the Issues panel must state that no matching issues are assigned to the user and provide a one-click action to switch the scope to `All`.
- **FR-7** — Repository-scoped saved GitHub issue filters and the Launchpad `Created by me` and `All open` scopes must continue to default to open issues unless they explicitly specify a state qualifier.

## Technical requirements

- **TR-1** — Shared query parsing interfaces for GitHub, GitLab, and Azure DevOps must preserve open-by-default behaviour when invoked without an explicit search-state override, and must accept an opt-in default state override (or omit completed-state exclusion when search terms are present) so the Issues panel can search across all states without changing saved-filter or Launchpad semantics.
- **TR-2** — Direct issue-number lookup must only trigger for positive safe integer tokens (optional leading `#`) when no conflicting filter qualifiers are present, must tolerate lookup failures silently (falling back to the list search results), and must execute concurrently with the list search rather than sequentially.
- **TR-3** — The overflow link on the default Issues panel list for GitHub must preserve the all-states search intent when a search query is active and must preserve open-by-default intent for saved filter groups.
- **TR-4** — Query parsing, issue-number detection, and interactive Issues panel search behaviour (searching closed issues without a state qualifier, direct `#N` lookup under `Assigned to me`, explicit state override, explicit assignee override, and the empty-state action to switch to `All`) must be covered by automated unit tests and Electron E2E tests against stand-in provider CLIs on macOS, Linux, and Windows.

## Constraints

### Functional constraints

- **C-1** — Searches and direct issue lookups must respect the user's configured provider authentication and repository permissions without introducing extra credentials or third-party services.

### Technical constraints

- **C-2** — Must preserve existing persisted settings and saved-filter formats without requiring data migration.
- **C-3** — Must run in Electron across macOS, Linux, and Windows using the existing provider integrations (`gh`/GitHub API, `glab`, and `az`/Azure DevOps API).

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Electron E2E tests for GitHub, GitLab, and Azure DevOps (empty filter lists open issues only for both `Assigned to me` and `All`) and unit tests for default query parsing |
| FR-2 | Unit tests for GitHub, GitLab, and Azure DevOps query parsers and Electron E2E tests (non-empty search without a state qualifier queries all states and displays matching closed issues) |
| FR-3 | Unit tests (explicit open/closed/all qualifiers override the default state, last wins) and Electron E2E test for GitHub (`is:open` overrides default all-state search) |
| FR-4 | Unit tests for issue-number parsing and Electron E2E tests for GitHub, GitLab, and Azure DevOps (searching `#3` finds and opens the closed issue in-app) |
| FR-5 | Electron E2E test for GitHub (searching with an explicit assignee qualifier under `Assigned to me` omits the implicit self-assignee filter) |
| FR-6 | Electron E2E test for GitHub (empty search result under `Assigned to me` renders the prompt and clicking `Search all issues` switches scope to `All`) |
| FR-7 | Unit tests and existing saved-filter Electron E2E tests (saved GitHub filters without a state qualifier still query open issues only; Launchpad `Created by me` passes an explicit open-state qualifier) |
| TR-1 | Unit tests verifying default and overridden query parsing across GitHub, GitLab, and Azure DevOps |
| TR-2 | Unit tests for issue-number token parsing and Electron E2E tests verifying concurrent lookup fallback and deduplication |
| TR-3 | Unit tests for GitHub filtered issues page URL generation with explicit default state |
| TR-4 | Passing typecheck, unit test suite, and Electron E2E tests for GitHub, GitLab, Azure DevOps, and saved GitHub issue filters |
