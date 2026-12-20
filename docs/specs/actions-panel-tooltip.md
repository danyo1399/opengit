---
status: implemented
tags: ["#github-actions", "#github", "#tooltip", "#popover", "#ux"]
created: 2026-12-20
updated: 2026-12-20
related: [docs/specs/issues-panel-tooltip.md, docs/specs/popover-scroll-dismissal.md]
---

# GitHub Actions panel hover popover placement

## Context

In the left sidebar's Actions section, each workflow run row shows a truncated title alongside compact workflow, branch, commit hash, duration, and timestamp metadata so rows remain scannable inside the narrow panel. Hovering over a workflow run row displays a multi-line popover containing the run's full title, workflow run number, status, duration, relative timestamp, branch, commit hash, trigger event, and actor.

Previously, workflow run hover popovers rendered centered above or below the hovered row over the Actions list itself, covering neighboring workflow run rows above and below the pointer and interfering with scanning and clicking through the run list.

## Goals

- Render workflow run hover popovers to the right of the left panel rather than above or below over the Actions list so neighboring run rows remain visible and unobstructed.
- Align the popover's top edge with the hovered workflow run row while keeping its existing multi-line run details unchanged.
- Degrade gracefully in narrow windows by wrapping or falling back to an available side without leaving the viewport.
- Leave tooltip and popover placement elsewhere in the application unchanged.

## Non-goals

- Changing the content, formatting, or fields displayed inside workflow run hover popovers.
- Changing tooltip placement for section controls (such as the scope toggle), other left-sidebar sections, or tooltips elsewhere in the application.
- Repositioning an open popover dynamically while scrolling (enclosing scroll dismissal continues to apply).

## Functional requirements

- **FR-1** — When hovering a workflow run row in the left panel's Actions section (under either the **All** or **This branch** scope), the hover popover must appear to the right of the hovered row so it does not overlap neighboring workflow run rows above or below.
- **FR-2** — When placed to the side of the hovered workflow run row, the popover's top edge must align with the hovered row's top edge, clamped within the visible viewport margins so the popover never clips outside the window.
- **FR-3** — When the window is too narrow for the popover's natural width to fit to the right of the left panel, the popover must wrap within the available horizontal space (down to the minimum readable side width) or flip to the opposite side when only that side fits, falling back to above or below placement only when neither horizontal side has sufficient space.
- **FR-4** — Workflow run hover popovers must not be clipped by the left panel's scrollable or overflow-constrained container.
- **FR-5** — Workflow run hover popovers must preserve their existing content — the run title (or workflow name when no title is present), summary line (workflow run label, status with duration when available, and relative timestamp), and details line (branch, short commit hash, trigger event label, and actor when available) — without rendering duplicate overlapping tooltips on the same row.
- **FR-6** — Hovering a workflow run row and dismissing via pointer exit, pointer press, Escape or navigation keys, enclosing scroll, window blur, row unmount on scope switch or refresh, or an open menu or dialog must behave consistently with application hover previews, and tooltips elsewhere in the application must keep their existing placement.

## Technical requirements

- **TR-1** — Workflow run hover previews must use the shared panel side-preview primitive configured for the left panel so opening to the right with top-edge (`start`) vertical alignment is structurally enforced.
- **TR-2** — The hover preview must render in a top-level portal outside scrollable panel containers using fixed viewport coordinates, reusing the shared side-placement, narrow-width wrapping, viewport-clamping, and scroll-containment logic.
- **TR-3** — Workflow run popover text formatting and side-preview placement (including left-panel right-opening direction, top-edge alignment, narrow-window wrapping, opposite-side flip, and vertical fallback) must be covered by automated unit tests.
- **TR-4** — Interactive desktop hover behaviour in the Actions section (right-of-row placement, top-edge alignment, non-overlap with neighboring workflow run rows, viewport containment, portal/fixed rendering, unchanged multi-line run details, and single-popover rendering) must be covered by Electron E2E tests.

## Constraints

### Functional constraints

- **C-1** — Popover formatting, positioning, and rendering must run locally and client-side with zero additional GitHub CLI or network requests on hover.

### Technical constraints

- **C-2** — Must operate in Electron across macOS, Linux, and Windows using existing UI and layout primitives without introducing new dependencies.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Electron E2E test (hovering a workflow run row places the popover wholly to the right of the hovered row with no bounding-box overlap on adjacent run rows) |
| FR-2 | Unit tests and Electron E2E test (popover top edge aligns with the hovered row top edge and clamps inside viewport bounds) |
| FR-3 | Unit tests (narrow-viewport max-width wrapping, opposite-side flip, and above/below fallback when neither side fits) |
| FR-4 | Electron E2E test (popover renders as a fixed-position top-level portal outside the panel's overflow container) |
| FR-5 | Unit tests and Electron E2E test (popover displays the full run title, workflow/status/duration/timestamp summary, and branch/SHA/event/actor details with only a single tooltip shown) |
| FR-6 | Unit tests and Electron E2E test (hover dismissal, scroll containment, and menu/dialog suppression use the shared hover-preview lifecycle, and existing tooltip positioning tests pass unchanged) |
| TR-1 | Code review and unit tests verifying left-panel side-preview direction mapping and start vertical alignment |
| TR-2 | Code review and Electron E2E test verifying top-level portal and fixed positioning with shared placement logic |
| TR-3 | Passing desktop unit test suite |
| TR-4 | Passing Electron E2E Actions and tooltip test suites |
