---
status: implemented
tags: ["#toolbar", "#menu", "#overflow", "#popover"]
created: 2026-12-14
updated: 2026-12-30
related: [docs/specs/commit-graph-pane-toggle.md, docs/specs/toolbar-agent-session-button.md, docs/specs/bots/dedicated-bots-window.md, docs/specs/popover-scroll-dismissal.md]
---

# Top-right toolbar menu overflow collapse

## Context

The repository toolbar arranges repository/branch pickers on the left, core Git actions in the centre, and six utility buttons (**Graph**, **Files**, **Chat**, **Agent**, **Actions**, and **Search**) along with an optional busy/progress indicator on the right (interactive **Bots** now opens in a dedicated profile-scoped window launched from the application tab bar rather than the repository toolbar; see `docs/specs/bots/dedicated-bots-window.md`). When the application window narrows, when zoom increases, or when a progress indicator shares the right toolbar section, the right-hand buttons can run out of horizontal space and clip or crowd against the centre group.

Collapsing all six right-hand utility buttons together into a single **More** menu button whenever there is not enough room to display all of them keeps every action reachable without clipping or overlapping adjacent toolbar controls.

## Goals

- Keep all six right-hand toolbar actions (**Graph**, **Files**, **Chat**, **Agent**, **Actions**, and **Search**) accessible when the right toolbar section lacks space to render them side by side.
- Prevent the right toolbar section from clipping buttons or overlapping the centre toolbar group at narrow window widths or higher zoom levels.
- Restore the six individual toolbar buttons automatically as soon as sufficient horizontal space becomes available.

## Non-goals

- Progressively collapsing individual buttons one by one instead of collapsing the six-button group together.
- Collapsing controls in the left or centre sections of the repository toolbar.
- Changing the underlying actions, keyboard shortcuts, or dialog/panel behaviour invoked by **Graph**, **Files**, **Chat**, **Agent**, **Actions**, or **Search**.

## Functional requirements

- **FR-1** — When the top-right toolbar section has enough room for all six right-hand utility actions (**Graph**, **Files**, **Chat**, **Agent**, **Actions**, **Search**) plus any visible busy or progress indicator, all six buttons must render directly in the toolbar in their standard order.
- **FR-2** — When the top-right toolbar section does not have enough room for all six actions plus any visible busy or progress indicator, all six buttons must collapse together into a single **More** toolbar button without overflowing into or overlapping the centre toolbar group.
- **FR-3** — Activating the collapsed **More** button must open a dropdown menu positioned within the viewport containing all six actions in the same order (**Graph**, **Files**, **Chat**, **Agent**, **Actions**, **Search**), with each item displaying its icon and any associated keyboard shortcut.
- **FR-4** — Selecting any item from the collapsed **More** menu must run the same action as its expanded toolbar button (toggling the Commit Graph pane, toggling the File Explorer, toggling Agent Chat, opening the Start an Agent Session dialog, opening Actions / Fuzzy Finder, or focusing Commit History Search) and close the menu.
- **FR-5** — Toggleable actions (**Graph**, **Files**, and **Chat**) must display their active/checked state inside the **More** menu while collapsed and preserve their pressed state when the toolbar expands.
- **FR-6** — Activating the **More** button while its menu is open must toggle the menu closed; when the toolbar widens enough to expand the six buttons again, the **More** button must be replaced by the six expanded buttons and any open **More** menu must close.
- **FR-7** — Hovering over the **More** button must display a descriptive tooltip (`More tools`), and the button must remain enabled whenever a repository is open (including during merge or rebase conflict operations) with standard keyboard menu navigation and dismissal.

## Technical requirements

- **TR-1** — Overflow detection must compare the right toolbar section's available width against the full uncollapsed width of the right action group plus any visible busy or progress indicator width so collapsing and expanding cannot oscillate.
- **TR-2** — Right-hand toolbar action definitions must be shared between the expanded buttons and the collapsed menu items, reusing the application's standard toolbar button primitive, hover tooltip system, and dropdown menu host.
- **TR-3** — Layout measurement must respond to container resizes (including window resizes and zoom changes) and progress-indicator visibility changes without flashing overflowing buttons on initial render.
- **TR-4** — Overflow decision logic must be covered by unit tests, and collapse/expand transitions, menu positioning, item execution, toggle state reflection, and non-overlap must be covered by Electron E2E tests against a real Git repository.

## Constraints

### Functional constraints

- **C-1** — Toolbar overflow collapse, menu interaction, and all right-hand actions must operate locally and offline without requiring network access.

### Technical constraints

- **C-2** — Must work in Electron across macOS, Linux, and Windows using standard DOM layout and resize observation APIs and the existing icon set, without introducing new dependencies.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Electron E2E test (at default wide window width, all six right-hand buttons render in order with no **More** button) |
| FR-2 | Electron E2E test (at narrow window width, the six buttons are replaced by the single **More** button inside the right toolbar section without overlapping the centre group) |
| FR-3 | Electron E2E test (clicking **More** opens a viewport-contained menu listing **Graph**, **Files**, **Chat**, **Agent**, **Actions**, and **Search** in order with icons and shortcuts) |
| FR-4 | Electron E2E test (activating each item in the **More** menu executes its corresponding panel, dialog, fuzzy finder, or search focus action and closes the menu) |
| FR-5 | Electron E2E test (toggling **Graph**, **Files**, and **Chat** via the **More** menu shows checked state in the menu and preserves pressed state when expanded) |
| FR-6 | Electron E2E test (clicking **More** while open closes the menu; widening the window closes any open **More** menu and restores the six buttons) |
| FR-7 | Electron E2E test (hovering **More** shows the `More tools` tooltip, and code review confirms no conflict lock and reuse of the standard menu keyboard navigation) |
| TR-1 | Unit tests verifying collapse and expand threshold calculations with and without progress width, preventing oscillation |
| TR-2 | Code review confirming shared right-hand action definitions, standard toolbar button styling, shared tooltip presentation, and shared dropdown menu host |
| TR-3 | Electron E2E test resizing the window narrow and wide, plus layout effect and resize observer coverage |
| TR-4 | Passing desktop unit tests and Electron E2E tests against a real Git repository |
