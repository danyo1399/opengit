---
status: implemented
tags: ["#agents", "#toolbar", "#agent-session", "#worktrees"]
created: 2026-12-14
updated: 2026-12-14
---

# Top-right toolbar agent session button

## Context

Starting an agent CLI session is a frequent workflow across repositories. Today, users can open the **Start an Agent Session** dialog from the **Agents** left-panel tab, from the **Terminal** toolbar dropdown, from the Command Palette, or from the application menu. When working in another left-panel view (such as **Changes**, **Branches**, or **Files**), starting an agent CLI session requires switching views or opening a menu first.

Adding a dedicated **Agent** button directly in the top-right action group of the repository toolbar puts starting an agent CLI session one click away alongside **Files**, **Chat**, **Actions**, and **Search**.

## Goals

- Provide one-click access to the **Start an Agent Session** dialog from the top-right repository toolbar action group.
- Allow starting an agent CLI session regardless of which left-panel view is currently active.
- Keep the button's visual appearance, tooltip behaviour, and availability consistent with the toolbar and other agent session entry points.

## Non-goals

- Changing the fields, validation, worktree creation, or execution behaviour of the **Start an Agent Session** dialog.
- Replacing or removing existing entry points for starting an agent session (the **Agents** panel, **Terminal** menu, Command Palette, or application menu).
- Adding a dropdown menu or quick-start bypass directly onto the top-right **Agent** toolbar button.

## Functional requirements

- **FR-1** — The repository toolbar's top-right action group must include a dedicated **Agent** button positioned alongside the existing right-hand utility controls, between **Chat** and **Actions**, preserving **Actions** and **Search** on the far right.
- **FR-2** — Activating the **Agent** button must open the **Start an Agent Session** dialog for the active repository regardless of which left-panel view is currently open.
- **FR-3** — Submitting the dialog opened from the **Agent** button must create and start the configured CLI agent session (in a new worktree or the chosen branch) identically to starting a session from other entry points.
- **FR-4** — The **Agent** button must remain enabled whenever a repository is open, including while a merge or rebase conflict operation is in progress, matching the other agent session entry points.
- **FR-5** — Hovering over the **Agent** button must display a descriptive tooltip (`Start an agent session`), and the button must use a distinct agent icon and accessible label (`Agent`) consistent with the rest of the toolbar.

## Technical requirements

- **TR-1** — The button must invoke the shared agent-session launch action and reuse the toolbar's standard action button primitive and shared hover tooltip presentation without adding duplicate dialog or session-launch logic.
- **TR-2** — Existing entry points for starting an agent session (the **Agents** panel button, **Terminal** toolbar menu item, Command Palette command, and application menu item) must continue functioning unchanged.
- **TR-3** — Placement in the top-right toolbar action group, hover tooltip presentation, accessibility label, and launching a real CLI agent session from the button without switching to the **Agents** panel must be covered by automated Electron E2E tests against a real Git repository.

## Constraints

### Functional constraints

- **C-1** — Opening the dialog and starting a local CLI agent session must work locally and offline without requiring network access or an account.

### Technical constraints

- **C-2** — Must run on Electron across macOS, Linux, and Windows using the existing toolbar layout and icon set without introducing new dependencies.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Electron E2E test (verifying the **Agent** button is rendered in the top-right toolbar action group between **Chat** and **Actions**, with **Actions** and **Search** on the far right) |
| FR-2 | Electron E2E test (clicking the top-right **Agent** button while the **Agents** panel is not active opens the **Start an Agent Session** dialog for the active repository) |
| FR-3 | Electron E2E test (submitting a CLI agent command from the dialog opened via the **Agent** button creates the session worktree, runs the agent command, and opens its terminal tab) |
| FR-4 | Code review and Electron E2E check (the **Agent** button is enabled with no conflict-operation lock while a repository is open) |
| FR-5 | Electron E2E test (verifying the `Agent` accessible label, distinct agent icon, and `Start an agent session` hover tooltip) |
| TR-1 | Code review (verifying the button reuses the shared toolbar button primitive, shared tooltip system, and shared agent-session launch action) |
| TR-2 | Passing existing agent session unit and Electron E2E checks alongside the new toolbar button test |
| TR-3 | Passing Electron E2E test against a real Git repository covering placement, tooltip, accessibility label, and CLI agent launch |
