---
status: implemented
tags: ["#ux", "#toolbar", "#menu", "#search", "#terminal"]
created: 2026-12-29
updated: 2026-12-30
related: [docs/specs/toolbar-right-menu-overflow.md, docs/specs/bots/dedicated-bots-window.md, docs/specs/agent-chat-checkout-preservation.md, docs/specs/agent-chat-folder-cwd.md, docs/specs/diff-view-find-search.md]
---

# Show/Hide Commit Graph Pane

## Context

In desktop repository workspaces, the center commit graph previously always occupied horizontal space—even when the user was primarily working in Agent Chat, File Explorer, or Commit Details. The existing **Preferences › Commit graph › Show graph** setting only toggles the graph lane column inside the commit list and does not hide the center pane or reclaim its horizontal space.

This spec defines a persistent, desktop-wide toggle to hide or show the entire commit graph pane so right-side panels can expand into the freed horizontal space, while keeping terminals, non-graph center views, commit history search, and repository/chat ownership predictable.

## Goals

- Allow users to hide and show the commit graph pane persistently across repository tabs and application restarts, independently of the graph lane column setting.
- Reclaim the full center width for a single designated right-side panel by priority (**Chat → Files → Commit details**) while preserving saved widths of all right-side panels.
- Prevent hiding the commit graph into an empty workspace when no right-side panel is open, and automatically reveal the graph if the last right-side panel closes without discarding the user's hidden preference.
- Keep active terminals usable, allow non-graph center views to appear temporarily over a hidden graph, and ensure commit history search always reveals and focuses the graph search input.

## Non-goals

- Changing the Welcome view, Remote Web, or managed CLI agent sessions.
- Changing repository checkout, branch, worktree, or Agent Chat session `cwd` / checkout ownership semantics.
- Replacing or altering the **Preferences › Commit graph › Show graph** lane column setting or the graph column-header **Graph** checkbox.
- Suppressing repository commit history loading needed by commit panels, fuzzy finding, or history search.

## Functional requirements

- **FR-1** — A global UI layout preference (`opengit.graph-hidden`) must persist across repository tabs and application restarts, defaulting to shown (`false`) and remaining independent of the graph lane column preference (`showGraph`).
- **FR-2** — Effective pane visibility must be derived from three explicit states:
  - *Graph suppressed*: the hidden preference is enabled, the center view is the commit graph, and at least one right-side panel (**Chat**, **Files**, or **Commit details**) is open; the left panel alone must not count as a right-side panel.
  - *Center hidden*: the graph is suppressed and no active terminal requires the center container.
  - *Graph exposed*: the center view is the commit graph, the graph is not suppressed, and the terminal is not maximized.
- **FR-3** — Requesting to hide the commit graph when no right-side panel is open (including when only the left panel is open) must keep the commit graph visible, leave the hidden preference unchanged, and present a brief informational hint instructing the user to open Chat or Files.
- **FR-4** — Closing the last open right-side panel must automatically reveal the commit graph while preserving the hidden preference across startup, tab switches, and repository reinitialization so reopening a right-side panel restores the hidden-graph layout.
- **FR-5** — Opening a non-graph center view (such as a file, diff, blame, file history, compare, issue, pull request, or search view) must temporarily display that view over a hidden graph, and closing that view must return to the hidden graph. Activating the Graph control while a non-graph center view is open must close that view and show the graph; activating it while the terminal is maximized must unmaximize the terminal and show the graph.
- **FR-6** — Users must be able to show or hide the commit graph through all five controls:
  - A **Graph** toolbar button placed first in the top-right action group immediately before **Files**, shown pressed/active (`aria-pressed="true"`) only when the graph is exposed, with contextual Hide/Show tooltip text and checked state reflected in the **More** overflow menu.
  - Keyboard shortcut `Mod+Alt+G` (`⌘⌥G` on macOS, `Ctrl+Alt+G` elsewhere), active while typing in text fields (including Agent Chat composers) and excluded from terminal-pass-through shortcuts when focus is inside the built-in terminal.
  - A stateless **View → Toggle Commit Graph** application menu action with no native checkbox state, matching **View → Terminal**.
  - Contextual **Hide Commit Graph** (when exposed) and **Show Commit Graph** (when not exposed) Command Palette actions for active repository tabs.
  - A **Hide commit graph** item in the commit graph background context menu only, distinct from the column-header **Graph** lane checkbox.
- **FR-7** — When the center container is hidden, freed horizontal width must fill one designated right-side panel by priority (**Chat → Files → Commit details**) without an 80% maximum-width cap, while other open right-side panels retain their saved widths. Resizers must omit the filling panel's own handle, move non-filling right-panel handles to resize toward the filling panel with minimum-width clamping, suppress the duplicate adjacent-panel border seam next to the left panel or collapsed left rail, and never mutate saved panel widths while a panel is filling.
- **FR-8** — Triggering commit graph search via `Mod+F`, Toolbar **Search**, or Command Palette **Search the commit history** must reveal the commit graph, close any non-graph center view, unmaximize a maximized terminal, and focus **Search commits** using a consumable one-shot request so remounting focuses reliably without spurious re-focusing. Explicit commit-reveal scrolling must be preserved when the graph reopens, and capture-phase in-file Diff/File find shortcuts must retain their existing priority.
- **FR-9** — While the graph is suppressed, the commit graph view must be unmounted to stop its timers, layout work, avatar loading, and worktree WIP polling, while repository commit loading remains intact for commit panels, fuzzy finding, and history search. An active terminal must remain mounted and visible inside the center container; hiding the terminal must collapse the center container and expand the designated right-side panel without terminating or losing terminal output.

## Technical requirements

- **TR-1** — Preference storage must use client-side layout storage (`opengit.graph-hidden`) without requiring any SQLite schema migration or altering repository checkout, branch, worktree, or Agent Chat session ownership.
- **TR-2** — Visibility derivation, fill-pane priority, adjacent-seam detection, resizer placement/direction, and minimum-width resizer clamping must be implemented as pure, deterministic functions free of DOM or Electron runtime dependencies.
- **TR-3** — The application menu action (`toggle-graph`) must be stateless and dispatch through the existing menu-to-renderer IPC channel; toolbar integration must share the top-right action definition across expanded buttons and the **More** overflow menu alongside the six repository top-right utility actions (following the move of interactive Bots into its dedicated window per `docs/specs/bots/dedicated-bots-window.md`).
- **TR-4** — Consumable search-focus requests must carry a monotonic request identifier cleared only after the search input is visible and focused, and clearing a stale identifier must not cancel a newer request.
- **TR-5** — Automated unit tests must verify preference persistence and storage fallback, consumable search requests, visibility and fill-pane/resizer/clamp matrices (covering non-graph views, active and maximized terminals, left-panel-only guards, and last-panel closure), macOS and non-macOS shortcut matching including while-typing inclusion and terminal exclusion, and stateless application menu template construction.
- **TR-6** — Automated Electron E2E tests against real Git repositories must verify all five toggle controls, no-right-panel and left-panel-only rejection with hint, last-panel auto-reveal with preference preservation, expansion beyond 80% with the left rail collapsed, multi-pane fill priority and saved-width restoration, non-graph center views, active and maximized terminals, commit graph search reveal and focus, unaffected Welcome view, and reload/tab-switch persistence.

## Constraints

### Functional constraints

- **C-1** — Showing, hiding, persisting, and resizing around the commit graph pane must operate completely locally and offline without network access.
- **C-2** — Toggling the commit graph pane must never silently retarget, close, or change the owning checkout or working directory of any built-in Agent Chat session or terminal.

### Technical constraints

- **C-3** — Must run in Electron on macOS, Linux, and Windows using existing client layout storage, CSS flexbox layout, and menu/shortcut contracts without introducing new dependencies or database migrations.
- **C-4** — Right-side panel components (Agent Chat, File Explorer, Commit Details) must remain mounted without losing in-progress state when the center container transitions between visible and hidden.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Unit test (storage read/write default and persistence) and Electron E2E test (preference survives reload and repository tab switches independently of lane setting) |
| FR-2 | Unit test (derived visibility matrix across right panels, left-panel-only, non-graph views, and active/maximized terminals) |
| FR-3 | Unit test and Electron E2E test (hiding with no right panel or only left panel keeps graph visible, shows hint, and leaves preference unchanged) |
| FR-4 | Unit test and Electron E2E test (closing last right panel reveals graph while preserving hidden preference; reopening a right panel restores hidden layout) |
| FR-5 | Unit test and Electron E2E test (non-graph view appears over hidden graph, closing returns to hidden graph; Graph control closes non-graph view or unmaximizes terminal to show graph) |
| FR-6 | Unit tests (shortcut matching, while-typing/terminal sets, stateless menu template) and Electron E2E tests (toolbar button + More menu checked state, `Mod+Alt+G` including inside composers, View menu, Command Palette Hide/Show, graph background menu distinct from header lane checkbox) |
| FR-7 | Unit tests (fill priority, resizer omission/direction, min-width clamp, non-mutation of saved widths) and Electron E2E tests (fill >80% with collapsed rail, multi-pane priority, border seam, saved-width restoration) |
| FR-8 | Unit test (consumable search request lifecycle) and Electron E2E test (`Mod+F`, Toolbar Search, and Command Palette reveal graph, close non-graph view, unmaximize terminal, and focus **Search commits**; capture-phase Diff/File find unchanged) |
| FR-9 | Electron E2E test (graph unmounts when suppressed, active terminal stays mounted/visible and collapses center when hidden, commit history search/panels continue working, Welcome view unaffected) |
| TR-1 | Code review and unit/E2E verification confirming no schema migration and unchanged Agent Chat checkout/folder ownership |
| TR-2 | Passing unit test suite covering all pure layout/visibility helpers |
| TR-3 | Passing unit test for menu template, updated toolbar overflow spec, and passing toolbar overflow E2E test |
| TR-4 | Passing unit test for consumable search request IDs and stale-clear safety |
| TR-5 | Passing desktop unit tests covering all required matrices |
| TR-6 | Passing Electron E2E tests against real Git repositories |
