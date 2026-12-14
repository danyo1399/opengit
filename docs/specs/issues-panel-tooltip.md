---
status: implemented
tags: ["#issues", "#tooltip", "#popover", "#triage"]
created: 2026-12-14
updated: 2026-12-14
related: [docs/specs/issues-panel-deduplication.md, docs/specs/popover-scroll-dismissal.md]
---

# Issues panel hover tooltip placement

## Context

In the left sidebar's Issues section, each issue row shows a truncated single-line title and at most one label badge so rows stay compact. Hovering over an issue row displays a tooltip containing the issue's full title and all of its labels.

Previously, issue-row tooltips rendered centered above or below the hovered row over the panel itself, covering neighboring issue rows above and below the pointer and interfering with scanning and clicking through the issue list.

## Goals

- Render issue-row hover tooltips beside the left panel rather than over the issue list so neighboring issue rows remain visible and unobstructed.
- Align the tooltip's top edge with the hovered issue row while keeping its full title and label badges unchanged.
- Degrade gracefully in narrow windows by wrapping or falling back to an available side without leaving the viewport.
- Leave tooltip placement elsewhere in the application unchanged.

## Non-goals

- Changing the content, formatting, or label pills displayed inside issue-row tooltips.
- Changing tooltip placement for saved-filter group headers, other left-sidebar sections, or tooltips elsewhere in the application.
- Repositioning an open tooltip dynamically while scrolling (scroll dismissal continues to apply).

## Functional requirements

- **FR-1** — When hovering an issue row in the left panel's Issues section (in either the default issue list or a saved filter group), the tooltip must appear to the right of the hovered row so it does not overlap neighboring issue rows above or below.
- **FR-2** — When placed to the side of the hovered issue row, the tooltip's top edge must align with the hovered row's top edge, clamped within the visible viewport margins so the tooltip never clips outside the window.
- **FR-3** — When the window is too narrow for the tooltip's natural width to fit to the right of the panel, the tooltip must wrap within the available horizontal space (down to the minimum readable side width) or flip to the opposite side when only that side fits, falling back to above or below placement only when neither horizontal side has sufficient space.
- **FR-4** — Issue-row tooltips must not be clipped by the left panel's scrollable or overflow-constrained container.
- **FR-5** — Issue-row tooltips must preserve their existing content: the full issue title and one pill badge per non-empty issue label (or title alone when the issue has no labels).
- **FR-6** — Hovering an issue row and dismissing via pointer exit, pointer press, Escape/navigation keys, enclosing scroll, window blur, or an open menu or dialog must behave consistently with application tooltips, and tooltips elsewhere in the application must keep their existing placement.

## Technical requirements

- **TR-1** — Side-preview placement must be enforced structurally by a shared hover-preview primitive whose required panel-side parameter derives the opening direction (`left` panel opens right; `right` panel opens left) and `start` vertical alignment.
- **TR-2** — The hover preview must render in a top-level portal outside scrollable panel containers using fixed viewport coordinates, reusing the shared side-placement, narrow-width wrapping, viewport-clamping, and scroll-containment logic.
- **TR-3** — Hover preview positioning and narrow-window fallbacks (including left-panel and right-panel directions, start vertical alignment, wrapping, opposite-side flip, and vertical fallback) must be covered by automated unit tests.
- **TR-4** — Interactive desktop hover behaviour in the Issues panel (right-of-panel placement, top-edge alignment, non-overlap with neighboring issue rows, portal/fixed rendering, and unchanged title and label pill content) as well as unchanged placement for existing tooltips elsewhere in the app must be covered by Electron E2E tests.

## Constraints

### Functional constraints

- **C-1** — Tooltip positioning and rendering must run locally and client-side with zero additional forge or network requests.

### Technical constraints

- **C-2** — Must operate in Electron across macOS, Linux, and Windows using existing UI and layout primitives without introducing new dependencies.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Electron E2E test (hovering an issue row places the tooltip wholly to the right of the hovered row with no bounding-box overlap on adjacent rows) |
| FR-2 | Unit tests and Electron E2E test (tooltip top edge aligns with the hovered row top edge and clamps inside viewport bounds) |
| FR-3 | Unit tests (narrow-viewport max-width wrapping, opposite-side flip, and above/below fallback when neither side fits) |
| FR-4 | Electron E2E test (tooltip renders as a fixed-position top-level portal outside the panel's overflow container) |
| FR-5 | Electron E2E test (tooltip displays the full issue title and all label pills, or omits pills when none exist) |
| FR-6 | Unit tests and Electron E2E test (existing tooltip positioning tests pass unchanged; hover dismissal and menu/dialog suppression use shared tooltip lifecycle rules) |
| TR-1 | Code review and unit tests verifying panel-side-to-direction mapping and start vertical alignment |
| TR-2 | Code review and Electron E2E test verifying portal/fixed placement and shared positioning reuse |
| TR-3 | Passing desktop unit test suite |
| TR-4 | Passing Electron E2E tooltip and GitHub Issues test suites |
