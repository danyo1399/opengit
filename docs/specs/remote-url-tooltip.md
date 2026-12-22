---
status: implemented
tags: ["#remote", "#tooltip", "#popover", "#ux"]
created: 2026-12-22
updated: 2026-12-22
related: [docs/specs/file-explorer-path-tooltip.md, docs/specs/popover-scroll-dismissal.md]
---

# Remote URL hover popover

## Context

In the left sidebar's Remotes section, each remote header row displays only the remote's name, an optional default indicator, a branch count, and hover actions so the narrow panel stays compact. Previously, hovering over a remote row did not show the remote's configured URL, requiring users to open the edit remote dialog or run Git commands to inspect where a remote fetches from or pushes to.

Because the Remotes section sits along the left edge of the window, displaying the remote URL in a popover positioned to the right of the hovered row keeps neighboring remotes and remote branches unobstructed while letting users quickly verify remote URLs.

## Goals

- Show each remote's configured URL in a hover popover positioned to the right of the hovered remote header row.
- Show both fetch and push URLs when they differ, without duplicating identical URLs or showing an empty popover when no URL is configured.
- Keep neighboring remote rows and remote branches unobstructed and keep long URL popovers wrapped and wholly within the application window bounds.
- Keep existing tooltips on inline remote row controls intact without duplicate overlapping popovers.

## Non-goals

- Changing how remote names, default badges, counts, or inline actions are laid out in the Remotes section.
- Adding copy-to-clipboard buttons, open-in-browser links, or extra metadata inside the remote URL popover.
- Changing hover tooltip behaviour for remote branches, tags, stashes, or other left-sidebar sections.

## Functional requirements

- **FR-1** — Hovering over any remote header row in the left sidebar's Remotes section must display the remote's configured URL in a hover popover.
- **FR-2** — When a remote has distinct fetch and push URLs, the popover must display both URLs clearly labelled on separate lines (`Fetch: <fetchUrl>` and `Push: <pushUrl>`). When fetch and push URLs are identical or only one URL is configured, the popover must display that single URL without duplication. When a remote has no URL configured, hovering over it must not display an empty popover.
- **FR-3** — The remote URL popover must open to the right of the hovered remote header row, vertically centered on the row, so neighboring remote rows and remote branches above and below are not covered, and it must not be clipped by the left sidebar's scrollable or overflow-constrained container.
- **FR-4** — When a remote URL is wider than the available space to the right of the hovered row or the window is narrow, the popover must wrap cleanly within the available horizontal space (or flip to the opposite side or fall back above or below when horizontal space is insufficient) and remain wholly within the visible application window bounds.
- **FR-5** — Hovering directly over an inline control inside a remote header row (visibility toggle, open in browser, or fetch) must display that control's own tooltip with single-tooltip precedence and no duplicate overlapping popovers.
- **FR-6** — Hover delay, pointer-exit dismissal, pointer-press dismissal, keyboard dismissal, enclosing-scroll dismissal, window-blur dismissal, and suppression while menus or dialogs are open must follow the application's shared tooltip lifecycle.

## Technical requirements

- **TR-1** — Remote URL popover text formatting must be implemented as a pure, shared formatter that trims surrounding whitespace, emits labelled `Fetch:` and `Push:` lines only when both URLs are present and distinct, emits the single available URL otherwise, and returns no value when neither URL is configured.
- **TR-2** — Remote header rows must use the application's shared custom tooltip mechanism configured for right-side placement rather than browser-native `title` tooltips, preserving top-level viewport positioning, wrapping, clamping, and single-tooltip precedence for nested controls with their own tooltips.
- **TR-3** — Remote URL popover text formatting (single fetch URL across HTTPS, SSH, and local paths; identical fetch and push URLs; distinct fetch and push URLs; push-only URL; and missing or whitespace-only URLs) must be covered by automated unit tests.
- **TR-4** — Interactive desktop hover behaviour in the Remotes section (right-of-row placement, vertical centering, non-overlap with adjacent remote rows, single URL, distinct fetch and push URLs, local path URL, viewport containment, and inline control tooltip precedence) must be covered by Electron E2E tests against real Git repositories.

## Constraints

### Functional constraints

- **C-1** — Popover text formatting and rendering must run locally and offline with zero additional Git, forge, or network requests on hover.

### Technical constraints

- **C-2** — Must operate on Electron across macOS, Linux, and Windows using the application's existing tooltip presentation and viewport-clamping primitives without introducing new dependencies.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Electron E2E test (hovering each remote row in the Remotes section shows its configured URL in a hover popover) |
| FR-2 | Unit tests and Electron E2E test (distinct fetch/push URLs render `Fetch:` and `Push:` on separate lines; identical or single URLs avoid duplication; missing or blank URLs produce no popover) |
| FR-3 | Electron E2E test (popover renders wholly to the right of the hovered remote row, vertically centered, without overlapping neighboring remote rows or clipping in the sidebar) |
| FR-4 | Unit tests and Electron E2E test (long remote URLs wrap and remain wholly inside viewport bounds without clipping) |
| FR-5 | Electron E2E test (hovering inline remote row controls such as Fetch and Open in browser shows only that control's tooltip, and moving back to the remote label restores the URL popover) |
| FR-6 | Code review and Electron E2E test confirming use of the shared tooltip lifecycle and dismissal rules |
| TR-1 | Unit tests verifying pure formatter output for all URL combinations and whitespace handling |
| TR-2 | Code review and Electron E2E test verifying shared custom right-side tooltip rendering without native `title` tooltips |
| TR-3 | Passing desktop unit test suite |
| TR-4 | Passing Electron E2E tooltip and remote suites against real Git repositories |
