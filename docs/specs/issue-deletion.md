---
status: implemented
tags: ["#issues", "#bots", "#github", "#gitlab", "#menu", "#ux"]
created: 2026-12-25
updated: 2026-12-25
related: [docs/specs/bots/bots.md, docs/specs/github-issue-add-to-chat.md]
---

# Issue deletion in UI and bot tools

## Context

OpenGit already lets users and bots view, create, comment on, label, and update issues and work items across connected issue providers (GitHub, GitLab, Azure DevOps, and Jira). However, removing duplicate, accidental, or obsolete issues previously required leaving the app for the hosting service's web UI.

Issue deletion adds destructive issue/work-item deletion across both the desktop UI and the Bots toolset through one shared provider deletion API, while keeping non-destructive closing/reopening separate in existing state-change actions and `update_issue`. See [issue #107](https://github.com/danyo1399/opengit/issues/107).

## Goals

- Provide a single shared provider deletion capability (`deleteIssue`) across GitHub, GitLab, Azure DevOps, and Jira that verifies the issue before deleting it and returns its pre-delete snapshot.
- Allow users to delete issues and work items from the Issue view, left-panel issue and tracker context menus, and Launchpad My Issues menus with a provider-aware destructive confirmation dialog, toast feedback, list refresh, and view closure.
- Expose a mutating `delete_issue` bot action tool under the `opengit-action` category with clear destructive-action guidance, strict input validation, abort handling, and bot activity-log auditing.

## Non-goals

- Supporting deletion of Trello cards (Trello cards must not expose delete controls or actions).
- Permanent hard-destruction of Azure DevOps work items bypassing the recycle bin (`destroy=true` is excluded).
- Changing how closing or reopening issues works (remains on existing state transitions and `update_issue`).

## Functional requirements

- **FR-1** — Deleting an issue or work item on GitHub, GitLab, Azure DevOps, or Jira must read and verify the issue first and return its pre-delete details snapshot upon successful deletion; subsequent reads must reflect that the item is gone.
- **FR-2** — Provider-specific deletion semantics must be respected:
  - GitHub issues must be permanently deleted via GraphQL, working both with stored credentials and via CLI fallback when no stored credential exists.
  - GitLab issues must be permanently deleted through the project issue delete endpoint via the connected GitLab integration.
  - Azure DevOps work items must be deleted into the Azure Boards recycle bin without permanently destroying them.
  - Jira work items must default to not cascading subtask deletion (`deleteSubtasks` defaulting to `false`), surfacing a clear actionable error when subtasks block deletion, and supporting opt-in subtask deletion (`deleteSubtasks: true`) where the credentialed REST integration is active.
- **FR-3** — In the Issue detail view, a destructive Delete button must be shown only when the active issue source supports deletion (GitHub, GitLab, Azure DevOps, and Jira) and must be hidden for unsupported sources such as Trello.
- **FR-4** — Issue context menus in the repository Issues section (GitHub, GitLab, Azure DevOps), the Jira tracker section (excluding Trello), and Launchpad's My Issues list (GitHub, GitLab, Azure DevOps, and Jira; excluding Trello) must include a danger Delete entry separated from non-destructive actions. On Launchpad, non-Jira entries without any resolvable local repository must be disabled, whereas Jira entries must remain enabled without a local repository.
- **FR-5** — Triggering deletion from any UI surface must display a destructive confirmation dialog with provider-aware wording: warning of permanent deletion for GitHub, GitLab, and Jira; noting that Azure DevOps moves the work item to the recycle bin; and warning on Jira that subtasks may block deletion. Cancelling the dialog must perform no deletion or state change.
- **FR-6** — While UI deletion is in flight, destructive controls in the Issue view must be disabled. On success, the app must show a success toast, refresh open issue lists so the deleted item disappears, and close the Issue view if it is displaying the deleted item without allowing background refresh timers to resurrect it. On failure (including missing issues or insufficient permissions), the app must display a readable error toast and leave local state and open views unchanged.
- **FR-7** — Bots must expose a `delete_issue` tool under the `opengit-action` category (`approval: 'none'`, mutating, excluded from read-only mode) whose description warns that deletion is permanent (except Azure DevOps's recycle bin) and directs bots to `update_issue` for closing instead.
- **FR-8** — `delete_issue` must accept an issue reference (positive number, `#N`, Jira key, or numeric Jira ID with explicit `provider: 'jira'`), optional `repoPath` (required for GitHub, GitLab, and Azure DevOps; omitted for Jira), optional `provider`, and optional Jira-only boolean `deleteSubtasks` (rejected for non-Jira providers), auto-detecting Jira from Jira issue keys and rejecting unknown parameters.
- **FR-9** — On success, `delete_issue` must return a confirmation message (`Deleted <provider> issue <ref>: <title>`, plus URL when available) and structured details containing `deleted: true`, `provider`, `repoPath`, and the pre-delete `issue` snapshot. Failures and missing issues must return a readable error result without crashing, abort signals must be honored before issuing provider mutations, and mutating calls must be recorded in the bot activity log with provider, issue reference, title, and repository path.

## Technical requirements

- **TR-1** — Both UI surfaces and the `delete_issue` bot tool must invoke the same main-process provider `deleteIssue` API contract over the existing typed IPC/provider boundary (`GitHubApi`, `GitLabApi`, `AzureApi`, and `JiraApi`).
- **TR-2** — Non-positive or non-integer issue numbers for GitHub, GitLab, and Azure DevOps, and invalid Jira keys/IDs, must be rejected before issuing destructive network or CLI requests.
- **TR-3** — Provider errors (such as missing issues, HTTP 403/404 permissions failures, GraphQL errors, or Jira subtask conflicts) must propagate as readable messages across both IPC and bot tool results.
- **TR-4** — Bot tool transcript summaries must format `delete_issue` calls concisely with the issue reference and optional provider/`deleteSubtasks` qualifiers.
- **TR-5** — Provider deletion behavior (including GitHub GraphQL credential and CLI fallback paths, GitLab, Azure recycle bin without `destroy`, and Jira `deleteSubtasks` false/true and subtask conflict guidance), bot tool validation/execution/abort/auditing, transcript summary formatting, and renderer UI deletion flows (confirmation copy, cancel/success/error handling, IssueSource mapping, view closure, and Trello exclusion across menus) must be covered by automated unit tests, and end-to-end UI deletion and bot tool deletion must be covered by Electron E2E tests against stand-in endpoints.

## Constraints

### Functional constraints

- **C-1** — Server-side authorization rules enforced by each provider (such as GitHub repository admin/owner permissions or Azure DevOps delete work item permissions) govern whether deletion succeeds; OpenGit must surface server refusals rather than attempting workarounds.

### Technical constraints

- **C-2** — Must reuse the existing Electron IPC bridge, provider integrations, confirmation dialog, toast notifications, cross-view issue synchronization bus, and `BotToolRegistry` platform across macOS, Linux, and Windows without adding external dependencies.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Unit tests verifying each provider reads and returns the pre-delete snapshot before deleting and rejects subsequent reads/deletes |
| FR-2 | Unit tests and Electron E2E tests verifying GitHub GraphQL deletion (token and CLI fallback), GitLab delete request arguments, Azure recycle-bin deletion without `destroy`, and Jira `deleteSubtasks` default/opt-in and subtask error guidance |
| FR-3 | Unit tests and Electron E2E test verifying the Delete button renders for supported sources, is absent when `deleteIssue` is omitted (Trello), and triggers confirmed deletion |
| FR-4 | Unit tests and Electron E2E test verifying danger Delete context menu entries across repository Issues, Jira tracker, and Launchpad My Issues (including disabled state when Launchpad lacks a local repo for non-Jira items and full Trello exclusion) |
| FR-5 | Unit tests and Electron E2E test verifying provider-aware confirmation dialog wording and no-op behavior on cancel |
| FR-6 | Unit tests and Electron E2E test verifying busy state, success toast, list refresh removing deleted rows, Issue view closure on success, and error toast keeping the view open on failure |
| FR-7 | Unit tests verifying `delete_issue` tool registration under `opengit-action`, `approval: 'none'`, mutating flag, read-only exclusion, and destructive-warning metadata |
| FR-8 | Unit tests verifying parameter schema strictness, Jira key auto-detection, numeric Jira ID with explicit provider, `repoPath` requirements, and non-Jira `deleteSubtasks` rejection |
| FR-9 | Unit tests and Electron E2E test verifying formatted output, structured snapshot details, readable error results, abort-signal handling before deletion, and `bot`-scoped activity-log auditing |
| TR-1 | Typecheck and unit/E2E tests verifying UI and bot tool both dispatch through the shared provider `deleteIssue` API |
| TR-2 | Unit tests verifying invalid issue numbers and Jira keys are rejected prior to destructive calls |
| TR-3 | Unit tests verifying GraphQL, REST, and CLI provider failures surface readable messages without crashing |
| TR-4 | Unit tests verifying concise `delete_issue` tool summaries across numeric, Jira key, provider, and `deleteSubtasks` inputs |
| TR-5 | Passing workspace typecheck, desktop unit test suite, and Electron E2E tests for UI and bot tool deletion |
