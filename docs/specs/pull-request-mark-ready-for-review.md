---
status: implemented
tags: ["#github", "#pull-requests", "#menu", "#ux"]
created: 2026-12-21
updated: 2026-12-21
related: [docs/specs/pull-request-merge-method-preference.md]
---

# Mark draft pull request ready for review

## Context

Users can create and inspect draft GitHub pull requests in OpenGit, including seeing draft status in the pull request detail view, the repository sidebar pull requests panel, the commit graph, and Launchpad's "My pull requests" view. Previously, OpenGit blocked merging draft pull requests and instructed users to mark them ready for review on GitHub in a browser, forcing a context switch out of the app.

## Goals

- Allow marking an open draft GitHub pull request ready for review from the pull request detail view, the repository sidebar pull requests context menu, and Launchpad's "My pull requests" menu.
- Immediately reflect the non-draft state across open views (detail view, sidebar list, commit graph/branch pills, and Launchpad) after GitHub confirms the change.
- Support both Preferences-managed GitHub accounts (OAuth and personal access tokens) and GitHub CLI authentication on `github.com` and GitHub Enterprise Server.

## Non-goals

- Converting a ready-for-review pull request back to a draft.
- Supporting draft-to-ready transitions for non-GitHub forges (GitLab, Azure DevOps, Bitbucket).
- Adding a bot tool for marking pull requests ready for review.
- Checking repository write permissions client-side before offering the action; GitHub enforces authorization on the server.

## Functional requirements

- **FR-1** — An open draft GitHub pull request in the pull request detail view must present a `Ready for review` action in place of the merge controls; closed, merged, or non-draft pull requests must not show it.
- **FR-2** — Triggering `Ready for review` in the pull request detail view must transition the pull request out of draft on GitHub, immediately update the view to show `Open` state and the repository-allowed merge controls, display a confirmation notification, and refresh cached pull request state (sidebar list and graph/branch pills).
- **FR-3** — The context menu for an open draft GitHub pull request in the repository sidebar pull requests panel must offer `Mark ready for review`, must omit it for non-draft or non-open pull requests and non-GitHub forges, and upon success must refresh the list, commit graph pills, and any open pull request detail view for that repository.
- **FR-4** — The row action and context menu for an open draft GitHub pull request in Launchpad's "My pull requests" view (for repositories matched locally) must offer `Mark ready for review`, must omit it for non-draft pull requests, and upon success must refresh Launchpad so the pull request leaves the `DRAFT` group and enables merge actions.
- **FR-5** — While a mark-ready-for-review request is in flight, its trigger control must be disabled to prevent duplicate submissions.
- **FR-6** — If GitHub rejects the request (for example, due to insufficient permissions, a non-open pull request, or a network failure), OpenGit must surface the error message to the user, keep the pull request in draft state, and re-enable the action.
- **FR-7** — Marking a pull request ready for review that is already open and non-draft must succeed idempotently and return the current pull request details without failing.

## Technical requirements

- **TR-1** — The transition must be performed using GitHub's GraphQL `markPullRequestReadyForReview` mutation with the pull request's GraphQL node ID (GitHub's REST pull request update endpoint does not support clearing draft status).
- **TR-2** — The operation must work through both Preferences-managed GitHub credentials (OAuth and personal access tokens) and GitHub CLI authentication, on both `github.com` and GitHub Enterprise Server.
- **TR-3** — Invalid pull request numbers, non-GitHub repositories, and closed or merged pull requests must be rejected with clear error messages before sending the mutation.
- **TR-4** — GraphQL client behavior (direct node ID, node ID lookup fallback, 404 when missing, and GraphQL error propagation) and end-to-end UI flows (pull request detail view error and success with merge unlock, sidebar context menu, and Launchpad menu) must be covered by unit tests and Electron E2E tests against a stand-in GitHub API.

## Constraints

### Functional constraints

- **C-1** — GitHub's server-side authorization and pull request state rules remain authoritative; OpenGit must not claim a pull request is ready for review until GitHub confirms the mutation.
- **C-2** — The feature must use the user's existing GitHub authentication without requiring additional OAuth scopes.

### Technical constraints

- **C-3** — Must run in Electron across macOS, Linux, and Windows.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Electron E2E test (open draft PR shows `Ready for review` and hides merge controls; once open/non-draft it shows merge controls and hides `Ready for review`) |
| FR-2 | Electron E2E test (clicking `Ready for review` invokes the GraphQL mutation, updates state to `Open`, unlocks merge controls, and clears the `Draft` badge in the sidebar) |
| FR-3 | Electron E2E test (sidebar context menu shows `Mark ready for review` only for open draft GitHub PRs, and selecting it clears draft status via GraphQL and updates the sidebar row) |
| FR-4 | Electron E2E test (Launchpad "My pull requests" menu shows `Mark ready for review` for an open draft PR in a local GitHub repo, moves it out of `DRAFT`, hides `Mark ready for review`, and enables `Merge pull request…`) |
| FR-5 | Code inspection and Electron E2E test (control is disabled while in flight and re-enabled once settled) |
| FR-6 | Unit test and Electron E2E test (simulated GraphQL permission error displays an error toast, keeps the PR in `Draft`, and allows retrying) |
| FR-7 | Code contract and main-process guard (open non-draft PR skips the mutation and returns current PR details) |
| TR-1 | Unit tests and Electron E2E test (verifies GraphQL `markPullRequestReadyForReview` mutation is sent with the PR's node ID) |
| TR-2 | Code contract (uses the shared requester abstraction supporting stored credentials and `gh` CLI across `github.com` and Enterprise hosts) |
| TR-3 | Unit test (missing PR returns 404) and main-process guards for invalid numbers, non-GitHub repos, and non-open PRs |
| TR-4 | Passing unit tests and Electron E2E tests against the stand-in GitHub API |
