---
status: implemented
tags: ["#popover", "#menu", "#tooltip", "#agent-chat"]
created: 2026-12-14
updated: 2026-12-14
---

# Popover and menu dismissal on scroll

## Context

Floating menus (context menus, dropdowns, and dropups) and hover tooltips close when the user scrolls the container beneath the trigger so that popovers do not drift away from their target. However, active background updates — most visibly Agent chat streaming responses and auto-scrolling the transcript or queued-message list — emit programmatic scroll events across the document.

Previously, these programmatic scroll events and unrelated-container scrolls dismissed open context menus and hover tooltips anywhere in the window, making it difficult to right-click and choose menu items while an agent run is streaming.

## Goals

- Keep context menus, dropdown/dropup menus, and hover tooltips open when an unrelated container scrolls or when a container scrolls programmatically (such as Agent chat auto-scrolling while streaming).
- Keep context menus opened inside a streaming container itself open across programmatic auto-scroll updates.
- Preserve automatic dismissal of menus and tooltips when the user actively scrolls a container enclosing the menu or tooltip target.

## Non-goals

- Repositioning open context menus dynamically to track a scrolling anchor.
- Changing click-outside, Escape-key, window-blur, or window-resize dismissal behaviour for menus or tooltips.
- Changing Agent chat transcript auto-scroll pinning behaviour.

## Functional requirements

- **FR-1** — Programmatic scrolling (such as Agent chat auto-scrolling during streamed output or queued-message updates) must not close an open context menu, dropdown, or dropup menu, whether the menu was opened outside the scrolling container or inside it.
- **FR-2** — User-initiated scrolling of a container that does not enclose the open menu's trigger or pointer origin must not close the menu.
- **FR-3** — User-initiated scrolling inside the menu itself, or scrolling inside an editable text field or textarea, must not close the menu.
- **FR-4** — User-initiated scrolling of a container that encloses the open menu's trigger or pointer origin (or when no connected origin exists) must close the menu.
- **FR-5** — Scroll events on containers that do not enclose a connected tooltip anchor must not dismiss the visible tooltip or reset a pending hover timer.
- **FR-6** — Scroll events on a container that encloses a tooltip anchor (or when the anchor is absent or disconnected) must continue to reschedule a pending hover tooltip or hide an already visible tooltip.

## Technical requirements

- **TR-1** — Pointer-opened context menus must record their origin element independently of dropdown/dropup anchor elements so scroll-containment checks work without altering outside-click or focus-restoration semantics for anchored menus.
- **TR-2** — Menu scroll dismissal must require both a recent user scroll gesture (within a bounded 250 ms window) originating in the scrolling container and enclosure of any connected menu owner, rather than relying on event trust flags that programmatic scroll assignments also set.
- **TR-3** — Tooltip scroll handling must evaluate container enclosure against the active hover target before hiding or rescheduling.
- **TR-4** — Scroll-dismissal decision rules and interactive streaming Agent chat menu/tooltip behaviour must be covered by unit tests and Electron E2E tests.

## Constraints

### Functional constraints

- **C-1** — Must operate completely client-side and offline with zero effect on Agent chat streaming throughput.

### Technical constraints

- **C-2** — Must work in Electron across macOS, Linux, and Windows using standard DOM events without introducing new dependencies.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Unit tests (programmatic scroll without user gesture never closes) and Electron E2E test (branch context menu and transcript context menu remain open and selectable during streamed auto-scroll) |
| FR-2 | Unit tests (user scroll on an unrelated container keeps menu open) |
| FR-3 | Unit tests (scroll inside menu or text input/textarea keeps menu open) |
| FR-4 | Unit tests and Electron E2E test (mouse wheel scroll over the transcript closes an open transcript context menu) |
| FR-5 | Unit tests and Electron E2E test (hover tooltip outside streaming chat remains visible across streamed auto-scroll) |
| FR-6 | Unit tests (enclosing-container scroll or absent/disconnected anchor triggers tooltip hide/reschedule) |
| TR-1 | Unit tests verifying context menu origin tracking and cleanup on close |
| TR-2 | Unit tests covering the 250 ms gesture window, gesture container containment, and owner containment |
| TR-3 | Unit tests verifying tooltip scroll containment checks |
| TR-4 | Passing desktop unit tests and Electron E2E tests |
