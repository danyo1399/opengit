---
status: implemented
tags: ["#agents", "#notifications", "#navigation", "#worktrees", "#ux"]
created: 2026-12-20
updated: 2026-12-20
related: [docs/specs/global-agents-indicator.md, docs/specs/completion-notification-suppression.md, docs/specs/system-notifications-default-off.md]
---

# CLI agent notification navigation

## Context

OpenGit surfaces CLI agent activity and completions in three global places: the top-right notification bell popover, operating-system desktop notifications, and the top-right global agents indicator popover. Previously, clicking a CLI agent entry in any of those surfaces switched to the agent's repository checkout and opened its terminal panel, while leaving the left sidebar on whatever tab or collapsed state it happened to be in (such as the `List` view of branches and tags, or collapsed to the icon rail over a diff).

Because CLI agent sessions and their worktree states are managed from the left panel's `Agents` tab, landing in a CLI agent terminal without revealing the `Agents` tab forces users to manually expand and switch the left panel after every click. This spec defines the navigation contract when opening a CLI agent entry from notifications or the global agents indicator.

## Goals

- Take the user to both the CLI agent's terminal panel and the left panel's `Agents` list whenever they click a CLI agent notification or global agents entry.
- Expand the left panel automatically when it was collapsed (either manually or over a file/diff view) so the `Agents` list is immediately visible.
- Keep built-in Agent Chat notification navigation focused on the Agent Chat panel without altering the user's left-panel tab or collapse state.

## Non-goals

- Changing how built-in Agent Chat notifications open or altering the left panel when navigating to a built-in Agent Chat session.
- Resetting the user's active filter or search query inside the `Agents` panel.
- Automatically marking in-app notifications as read when clicked.

## Functional requirements

- **FR-1** — Clicking a CLI agent notification in the notification bell popover must navigate to the agent's checkout, show and focus its CLI agent terminal, and switch the left panel to the `Agents` tab.
- **FR-2** — Clicking an operating-system notification for a CLI agent must navigate to the agent's checkout, show and focus its CLI agent terminal, and switch the left panel to the `Agents` tab.
- **FR-3** — Clicking a CLI agent row (whether running or needing attention) in the global agents indicator popover must navigate to the agent's checkout, show and focus its CLI agent terminal, and switch the left panel to the `Agents` tab.
- **FR-4** — When navigating to a CLI agent from any of the surfaces in FR-1 through FR-3 while the left panel is collapsed (either manually collapsed or auto-collapsed over a file or diff view), the left panel must expand to display the `Agents` tab.
- **FR-5** — Switching the left panel to the `Agents` tab on CLI agent navigation must work whether the target repository tab is already active, open in another tab, switched from a non-repository view (such as Launchpad), or newly opened for a linked worktree.
- **FR-6** — When the CLI agent's terminal was already closed before the user clicks its notification or global agents entry, navigating must still activate or open the agent's checkout, switch the left panel to the expanded `Agents` tab, and inform the user that the agent terminal was closed.
- **FR-7** — Clicking a built-in Agent Chat notification or global agents entry must navigate to the repository and open the Agent Chat panel for that session without switching the left panel to the `Agents` tab or overriding its collapsed state.
- **FR-8** — Navigating to a CLI agent while a file or diff view is open must expand the left panel for that navigation without permanently disabling automatic left-panel collapse on subsequent file or diff views after the current file view is closed.

## Technical requirements

- **TR-1** — Left-panel view selection (`list` vs `agents`) and manual collapse state must be managed through shared renderer UI state persisted to local storage so both already-mounted and newly mounted repository views reflect programmatic transitions immediately without race conditions or flashes of the previous tab.
- **TR-2** — All CLI agent notification and global-indicator navigation entry points (notification bell, OS notification click, and global agents indicator) must converge on a single shared CLI-agent navigation action.
- **TR-3** — Unit tests must verify CLI agent navigation (live terminal and closed-terminal fallback), built-in Agent Chat navigation non-interference, and shared left-panel UI state transitions; Electron E2E tests against real Git repositories must verify switching from the `List` tab and from a collapsed/diff left-panel state via both the notification bell and the global agents indicator.

## Constraints

### Functional constraints

- **C-1** — Navigation and left-panel state updates must operate entirely locally and offline.
- **C-2** — Clicking an unread in-app notification must continue to leave it unread until explicitly marked read.

### Technical constraints

- **C-3** — Shared UI state helpers must degrade safely when browser storage is unavailable (such as in Node unit-test environments) and must preserve existing persisted storage keys without migration.
- **C-4** — Must run in Electron across macOS, Linux, and Windows with no additional dependencies.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1, FR-5, C-2 | Electron E2E test starting from the `List` left-panel tab and another view (Launchpad), clicking a CLI agent notification in the notification bell popover, and verifying the repo tab, terminal panel, and left-panel `Agents` view are shown while the notification remains unread |
| FR-2, TR-2 | Unit test invoking OS-notification navigation by ID for a CLI agent and verifying the shared navigation action opens the terminal and switches the left panel to `Agents` |
| FR-3, FR-5 | Electron E2E test switching to the `List` tab and Launchpad, clicking a CLI agent row in the global agents indicator popover, and verifying the repo tab, terminal panel, and left-panel `Agents` view are shown |
| FR-4, FR-8 | Unit test and Electron E2E test verifying navigation expands both a manually collapsed left panel and a left panel auto-collapsed over a diff view, and that auto-collapse resumes on a subsequent diff after closing the view |
| FR-6 | Unit test verifying closed-terminal fallback activates or opens the checkout, switches the left panel to `Agents`, and displays the closed-terminal info toast |
| FR-7 | Unit test and Electron E2E check verifying built-in Agent Chat notification navigation leaves the left panel on the `List` tab unchanged |
| TR-1, TR-3, C-1, C-3, C-4 | Passing desktop typecheck, unit test suite, build, and Electron E2E tests |
