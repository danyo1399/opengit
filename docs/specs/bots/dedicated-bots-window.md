---
status: implemented
tags: ["#bots", "#ux", "#navigation", "#notifications", "#profiles", "#menu"]
created: 2026-12-30
updated: 2027-01-02
related: [docs/specs/bots/bots.md, docs/specs/bots/cli-agent-backed-bots.md, docs/specs/bots/metrics-dashboard.md, docs/specs/bots/skill-library.md, docs/specs/commit-graph-pane-toggle.md, docs/specs/toolbar-right-menu-overflow.md, docs/specs/completion-notification-suppression.md, docs/specs/app/remote-web.md, docs/specs/app/notifications-screen.md]
---

# Dedicated responsive Desktop Bots window

## Context

Bots are profile-scoped assistants, but their interactive Desktop UI was previously mounted as a fixed right-side panel inside the repository workspace and the Welcome view. That presentation made a profile-level capability appear repository-specific, constrained bot lists, transcripts, terminals, Knowledge views, and Skill Library into a narrow side column, and entangled Bots layout state with repository pane sizing and toolbar overflow.

This specification moves the interactive Desktop Bots UI into a dedicated, singleton, responsive Desktop **Bots** window for the active profile so the repository workspace and Bots workspace can be used independently (including side-by-side or across displays), while keeping **Bots Dashboard** and the in-app **Notification Bell** in the primary application window.

## Goals

- Provide one dedicated, singleton Desktop **Bots** window per profile that operates independently of the primary repository window.
- Render the interactive Bots workspace responsively across wide (resizable sidebar + detail split) and narrow (single-column list ↔ detail) viewports without repository-width constraints.
- Remove interactive Bots side-panel presentation and state from repository views, the repository toolbar, and the Welcome view, replacing them with explicit application-level **Bots** launchers.
- Keep cross-window navigation, menu routing, keyboard shortcuts, profile-wide theme and zoom synchronization, deep links, and bot notifications deterministic and duplicate-free across both windows.

## Non-goals

- Relocating **Bots Dashboard** from the primary application window into the Bots window (deferred to a future change).
- Adding a second in-app Notification Bell inside the Bots window.
- Introducing per-window theme or zoom settings (theme and zoom remain profile-wide persisted settings synchronized across windows).
- Retaining the legacy repository or Welcome Bots side panel alongside the dedicated Bots window.
- Auto-opening the Bots window at application startup.
- Changing bot backend APIs, database schemas, bot identifiers, profile isolation rules, or Remote Web authentication, CSP, or routing.

## Functional requirements

### Singleton window lifecycle and presentation

- **FR-1** — Opening Bots from any application entry point or bot notification must create at most one Desktop **Bots** window for the active profile; if the Bots window is already open, opening it again must restore (when minimized) and focus the existing window rather than creating a duplicate.
- **FR-2** — The Bots window title must follow the primary window's profile-naming convention: `Bots — opengit` when only one profile is configured and `Bots — <profile>` when multiple profiles exist. Creating, renaming, or deleting profiles must retitle each open window according to its role without overwriting the Bots window title with the primary window title.
- **FR-3** — The Bots window must persist its position and dimensions per profile on debounced move/resize and on close, restore them on subsequent opens, clamp restored bounds to the visible work area of an active display when display geometry changes or a monitor is disconnected, and enforce a minimum width of 360 px so the single-column layout remains reachable.
- **FR-4** — Closing the primary repository window must leave an open Bots window running and usable, and closing the Bots window must leave the primary window open. Normal application shutdown behavior must apply when the last window closes.
- **FR-5** — Application startup must not auto-open the Bots window. When both windows are closed, application activation or relaunch must preserve existing primary-window startup behavior. When only the Bots window remains open, Dock/application activation or a second-instance launch without a deep link must focus the existing Bots window rather than recreating the primary window.
- **FR-6** — Explicit cross-window navigation from the Bots window or an incoming `opengit://` deep link when the primary window is closed must recreate the primary window, wait until it is ready, and then execute the requested navigation or deep-link action.

### Responsive workspace layout

- **FR-7** — The Bots window must render the interactive Bots workspace full-window using a 768 px responsive breakpoint governed by the Bots window's own viewport width:
  - At widths `>= 768 px` (wide layout), display a resizable bot-list sidebar alongside the right detail pane with a pointer-draggable and keyboard-accessible splitter whose width is clamped and persisted.
  - At widths `< 768 px` (narrow layout), collapse to a single-column list ↔ conversation/sub-view navigation flow with a Back action so the composer and attached CLI terminals remain usable.
- **FR-8** — In wide layout with no bot selected, the right detail pane must render an empty detail placeholder while keeping the bot list visible; the application must not auto-select the most recent bot.
- **FR-9** — Opening **Skill Library** in wide layout must render it in the right detail pane while keeping the bot list visible; in narrow layout, Skill Library must render full-width with a Back action.
- **FR-10** — The interactive Bots workspace must omit the legacy side-panel close button in favor of standard OS window controls while preserving all Bots sub-views and dialogs (chat, Team messages, dedicated Members roster, team member details, attachments, Knowledge, routines, workflows, tasks, CLI terminal attachment, Skill Library, and bot create/edit dialogs including the read-only Bot ID and copy control).

### Entry points and removal of repository-scoped presentation

- **FR-11** — Interactive Bots side panels, pane resizers, and Bots panel layout state must be removed from repository views, the Welcome view, and the repository toolbar (reducing the repository top-right utility group from seven to six actions: **Graph**, **Files**, **Chat**, **Agent**, **Actions**, and **Search**, and updating commit-graph fill priority to **Chat → Files → Commit details** with matching empty-panel hint text).
- **FR-12** — Users must be able to open or focus the Bots window from:
  - an application-level **Bots** button in the primary tab bar's right-hand action strip displaying the aggregate busy and unread badge state;
  - an explicit **Open Bots window** launcher on the Welcome view;
  - the primary Application menu (**Bots**), the native **View → Bots** menu item, and the Command Palette (**Open Bots**).
- **FR-13** — **Bots Dashboard** must remain a top-level workspace tab in the primary application window; activating the Bots Dashboard shortcut from the Bots window header must navigate to and focus the primary window's Bots Dashboard tab (recreating the primary window if closed).

### Cross-window navigation, menus, shortcuts, and settings synchronization

- **FR-14** — Activating primary-window destinations from the Bots window (Preferences with preserved section, repository path, and sub-tab arguments; Bots Dashboard; Activity log; Background jobs; Workflows; and CLI Sessions with preserved CLI agent identifier) must focus or recreate the primary window, wait for readiness, and open the requested destination with all arguments intact.
- **FR-15** — Window-local menu and keyboard commands (such as close, select-all, undo/redo, find, and zoom) must dispatch strictly to the focused window without broadcasting duplicate actions to unfocused windows.
- **FR-16** — Pressing `Cmd/Ctrl+W` in the Bots window must dismiss an active overlay first (context/dropdown menu, dialog, image lightbox, Members participant transcript drawer, pins popover, or transcript search bar); when no overlay is active, `Cmd/Ctrl+W` must close the Bots window.
- **FR-17** — Theme and zoom changes initiated from either window must trigger a single profile-wide settings update whose broadcast synchronizes both windows identically.
- **FR-18** — Native open/save file dialogs invoked from either window (including bot attachments, avatars, and Skill Library file/folder pickers) must be parented to the invoking window rather than unconditionally attached to the primary window.

### Notifications and deep links

- **FR-19** — The main process must track Bots-window open/focused state, active bot selection, and interaction recency alongside primary-window state so bot notifications continue to work even when the primary window is closed.
- **FR-20** — Duplicate OS bot notifications must be suppressed only when the relevant bot is actively visible in the focused Bots window (or within the active engagement window as applicable); a bot selected in an unfocused or closed Bots window must not be treated as actively visible and must not suppress OS notifications.
- **FR-21** — Clicking an OS notification of any supported kind (including bot replies, `notify_user` alerts, team card reminders, and database alerts) must focus or recreate the primary window and route to the durable **Notifications** screen targeting that `notificationId`, marking it read when present (`docs/specs/app/notifications-screen.md`). Opening a bot or team-card source from notification detail (**Open source**) must open or focus the singleton Bots window on the target bot/team, jumping to and highlighting/auto-expanding the target `messageId`/`notificationId` or opening the target team board/card when available (opening disabled bots cleanly in their disabled state without enabling or waking them).
- **FR-22** — The in-app Notification Bell must remain exclusively in the primary window; activating an in-app notification from the Bell must open the primary window's **Notifications** screen with that notification selected and marked read (with **View all** opening the Notifications screen), while **Open source** inside notification detail opens or focuses the Bots window on the target bot/team or bots-database view.

## Technical requirements

- **TR-1** — The main process must track Desktop windows explicitly by role (`primary` vs `bots`) rather than assuming the first open window is the primary window across activation, second-instance handling, deep links, menu dispatch, notifications, and profile retitling.
- **TR-2** — The Bots window must load a dedicated lean renderer shell that mounts only bot state, settings/theme/zoom synchronization, focused-window menu handling, dialogs/menus/toasts/tooltips, editable context menus, MCP server lists, prompt lists, and workflow change synchronization—without running primary-window startup bootstrap, repository watchers, open-tab persistence, update checks/rollbacks, workflow host-action execution, or notification bell fanout.
- **TR-3** — The primary window must retain only lightweight bot summary, unread, and busy state required by its launcher badge, Activity, Workflows, and Bots Dashboard views, without duplicating interactive bot transcript projection or draft state.
- **TR-4** — The Bots window must uphold the same renderer security posture as the primary window (context isolation enabled, Node integration disabled, preload bridge only, no secrets in URLs or titles) and strict active-profile isolation so one profile's Bots window cannot access or navigate another profile's data.
- **TR-5** — Bots window bounds persistence must store sanitized geometry in a profile-scoped window-state file under the active profile's data directory, debounce move/resize writes, flush synchronously/immediately on close, and clamp restored geometry against available display work areas using pure deterministic helpers.
- **TR-6** — Responsive Bots sidebar sizing, clamping, and keyboard stepping must share pure platform-agnostic calculation helpers with Remote Web without altering Remote Web's routing, authentication, CSP, or persisted storage key.
- **TR-7** — Hidden-window automated test mode (`OPENGIT_HIDDEN_WINDOW=1`) must apply the same non-shown and non-throttled background window settings to the Bots window while keeping startup rollback/update guards scoped strictly to primary-window startup.
- **TR-8** — Pure window-bounds clamping, responsive layout derivation, menu routing classification, activation target resolution, and bot notification visibility/suppression logic must be covered by deterministic unit tests; multi-window singleton lifecycle, independent close, bounds persistence, profile retitling, primary-closed recovery, overlay-first `Cmd/Ctrl+W`, focused menu routing, cross-window navigation arguments, notification deep links, wide/narrow layouts, Skill Library placement, and Bot ID edit dialog usability must be covered by Electron E2E tests alongside migrated Bots and Remote Web regression suites.

## Constraints

### Functional constraints

- **C-1** — Opening, resizing, persisting bounds, cross-window navigation, and local notification routing for the Bots window must operate locally and offline without requiring network access.
- **C-2** — Moving Bots to a dedicated window must preserve all existing bot identities, durable transcripts, attachments, rules, skills, routines, workflows, tasks, teams, CLI terminals, and profile isolation without requiring a database schema migration.

### Technical constraints

- **C-3** — Must run in Electron across macOS, Linux, and Windows without adding third-party runtime dependencies or weakening preload/context-isolation/CSP boundaries.
- **C-4** — Must continue reading existing profile data directories and settings cleanly without migration, falling back safely to default Bots window bounds when no saved window state exists or stored data is malformed.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1, FR-4, FR-5, TR-1, TR-7 | Electron E2E test verifying singleton reuse/focus from multiple launchers, independent close of primary and Bots windows, no Bots auto-open on startup, and Dock/second-instance activation focusing Bots when primary is closed without recreating primary |
| FR-2 | Unit test for single-profile and multi-profile Bots window titles and Electron E2E test verifying profile create/rename/delete retitling preserves role-specific titles on both windows |
| FR-3, TR-5, C-4 | Unit tests for bounds sanitization and multi-monitor display clamping plus Electron E2E test verifying debounced/close bounds persistence, restoration across reopen/restart, and 360 px minimum width |
| FR-6, FR-13, FR-14 | Electron E2E test verifying primary-window recreation and readiness waiting on cross-window navigation (Preferences with section/sub-tab arguments, Bots Dashboard, Activity, Jobs, Workflows, CLI Sessions) and `opengit://` deep links when primary is closed |
| FR-7, FR-8, FR-9, FR-10, TR-6 | Unit tests for responsive layout derivation and shared sidebar width clamping/stepping, Electron E2E tests verifying wide resizable split, empty detail placeholder, Skill Library wide right-pane vs narrow full-width + Back, narrow single-column navigation, absence of legacy close button, and usable Bot ID copy row in Edit bot, plus Remote Web regression tests |
| FR-11, FR-12 | Unit tests for commit-graph fill priority/hint and toolbar overflow, plus Electron E2E tests verifying absence of repo/Welcome Bots side panels and repo toolbar Bots button, and working tab-bar launcher (with busy/unread badge), Welcome launcher, Application/View menus, and Command Palette |
| FR-15, FR-16, FR-17, FR-18 | Unit tests for focused-window menu routing classification and Electron E2E tests verifying overlay-first `Cmd/Ctrl+W` (dismissing lightbox/dialog/search/drawer before closing window), single-window menu/keyboard dispatch, profile-wide theme/zoom sync across both windows, and dialog parenting |
| FR-19, FR-20, FR-21, FR-22 | Unit tests for bot visibility and OS notification suppression (focused vs unfocused vs closed) plus Electron E2E tests verifying OS bot notification delivery while primary is closed, suppression only when focused on the active bot, OS notification clicks recreating/focusing primary on the Notifications screen with target selected and marked read, primary-only Notification Bell routing item clicks to the Notifications screen, and **Open source** focusing the Bots window on the target bot/message or team board/card |
| TR-2, TR-3, TR-4, TR-8, C-1, C-2, C-3 | Code review confirming lean Bots renderer shell and unchanged preload/CSP/profile boundaries, passing workspace typecheck, unit test suite, migrated Desktop Bots and core E2E suites, and Remote Web regression checks |
