---
status: implemented
tags: ["#diff", "#search", "#glob", "#regex", "#navigation"]
created: 2026-12-14
updated: 2026-12-14
---

# File diff view find search

## Context

Users inspecting file diffs—whether in working-tree diff views, commit diffs, or branch comparisons—often need to locate specific identifiers, values, or patterns across long hunks or whole-file diffs. While the read-only file viewer and editor support in-file text search, the file diff view previously lacked any in-diff find capability, forcing users to scan manually or switch away to a full-file view.

Adding an integrated find bar to the text diff view lets users search visible diff lines using plain text, glob patterns, or regular expressions, see all matching occurrences highlighted in place, and step between occurrences with Up/Down arrows and standard find shortcuts without leaving the diff.

## Goals

- Allow users to open an in-diff find bar from the diff toolbar, keyboard shortcut, or row context menu and dismiss it without closing the diff view.
- Support plain text, glob pattern, and regular expression searches with case-sensitivity and whole-word matching options.
- Highlight every matching span in the rendered diff lines while visually distinguishing the currently active occurrence and marking match locations on the overview rail.
- Support stepping forward and backward through occurrences with Up/Down arrow keys, navigation buttons, and find-next/previous keyboard shortcuts, scrolling the active occurrence into view.
- Behave consistently across hunk, inline, and split diff layouts without double-counting unchanged context lines shown in both split panes.

## Non-goals

- Find-and-replace inside the diff view (diffs are read-only; edits happen in the file editor).
- Searching binary files, image diffs, or unexpanded collapsed context lines outside what is currently loaded in the diff view.
- Cross-file diff search from within a single file's diff bar.

## Functional requirements

- **FR-1** — In text diff views, the user must be able to open and close the in-diff find bar via the diff toolbar toggle, the platform find shortcut (`Cmd+F` on macOS, `Ctrl+F` elsewhere), or the diff row context menu, and close it with `Escape` or its close button without closing the enclosing diff view.
- **FR-2** — When text is selected on a single line inside the diff before opening the find bar, the find input must pre-populate with that selection; opening the find bar must focus and select the find input.
- **FR-3** — The find bar must support three mutually exclusive pattern modes—plain substring (default), glob pattern (`*`, `?`, `[...]` character classes, `{a,b}` brace alternations, and `\` escapes), and regular expression—alongside independent toggles for match case and whole-word boundaries.
- **FR-4** — Standalone wildcard-only glob queries (such as `*` or `**`) must not flood the diff with matches and must return zero results; leading and trailing `*` wildcards in glob queries must expand over identifier characters rather than swallowing entire lines, while interior `*` wildcards match lazily within a line.
- **FR-5** — When a regular expression or glob pattern is syntactically invalid, the find bar must report the error inline and clear active matches without throwing or corrupting the diff display.
- **FR-6** — The find bar must display the 1-based active match position and total match count (`N of M`, or `N of M+` when capped), or `No results` when a non-empty valid query has zero matches.
- **FR-7** — Every matched substring in visible diff lines must be highlighted inline, with the active occurrence rendered with a distinct emphasis style that remains legible alongside syntax colouring and word-diff highlights; matching rows must also be indicated on the diff overview rail.
- **FR-8** — Pressing `ArrowDown` or `Enter` (or activating Next / `F3` / `Cmd+G` on macOS) must advance to the next occurrence wrapping around from the last match to the first; pressing `ArrowUp` or `Shift+Enter` (or activating Previous / `Shift+F3` / `Cmd+Shift+G` on macOS) must move to the previous occurrence wrapping around from the first match to the last.
- **FR-9** — Changing the active occurrence must automatically scroll the diff vertically and, when horizontal scrolling applies, horizontally so the active occurrence is visible in the viewport.
- **FR-10** — Searches must cover context, deleted, and inserted lines (including expanded context lines) in display order across hunk, inline, and split layouts; in split layout, unchanged context lines shared by both sides must count once per occurrence while highlighting on both panes.

## Technical requirements

- **TR-1** — Diff search matching, pattern compilation (plain, glob, regex), match-to-cell indexing, overview marker span generation, and navigation scroll calculations must be implemented as pure functions with zero Node or DOM dependencies.
- **TR-2** — Regex execution must advance past zero-length matches so patterns such as `a*` or anchors never hang or loop infinitely, and total collected matches per search must be bounded to at most 10 000 matches.
- **TR-3** — When the diff refreshes in place without changing content structure or file path, the active match index must not unexpectedly reset while the user is stepping through results; switching to a binary or image diff must close or disable the find bar cleanly.
- **TR-4** — Pure diff search logic (plain, glob, regex, layouts, navigation, and text segmentation) must be covered by unit tests, and the interactive diff find workflow (opening, closing, plain/glob/regex searches, highlighting, scrolling, split view deduplication, and Up/Down arrow navigation) must be verified in Electron E2E tests against a real Git repository.

## Constraints

### Functional constraints

- **C-1** — Diff search and navigation must operate entirely locally on the loaded diff model with no network calls or external services.
- **C-2** — Using the find bar or pressing `Escape` inside it must never mutate working-tree files, staging state, or unintentionally dismiss the diff view.

### Technical constraints

- **C-3** — Must run on Node 22+ and Electron across macOS, Linux, and Windows using existing repository dependencies without introducing new native dependencies.
- **C-4** — Multi-instance gallery or preview mounts of the diff viewer must not steal global `Mod+F` / `Escape` shortcuts unless shortcut handling is explicitly enabled for the active diff view.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Electron E2E test (opening find via `Mod+F` and toolbar toggle, closing via `Escape` and close button while staying in the diff view) |
| FR-2 | Code review check and interactive check (pre-filling single-line diff selection and focusing/selecting the find input on open) |
| FR-3 | Unit tests and Electron E2E test (plain, glob, and regex modes plus case-sensitive and whole-word matching) |
| FR-4 | Unit tests (standalone `*`/`**` yield zero matches; leading/trailing `*` binds to identifier characters; interior `*` matches lazily within a line) |
| FR-5 | Unit tests and Electron E2E test (invalid regex reports inline error and clears matches) |
| FR-6 | Electron E2E test (counter shows `1 of N`, `No results`, and error state) |
| FR-7 | Unit tests (span segmentation across syntax tokens and word diffs; overview marker spans) and Electron E2E test (all matches and current match highlighted in DOM) |
| FR-8 | Unit tests (cyclic stepping with wrap-around) and Electron E2E test (`ArrowDown`, `ArrowUp`, `Enter`, and Next/Prev buttons step and wrap) |
| FR-9 | Unit tests (vertical scroll calculation) and Electron E2E test (stepping to off-screen match scrolls the diff viewport) |
| FR-10 | Unit tests and Electron E2E test (hunk, inline, and split layouts; split context rows counted once and highlighted on both sides; expanded context lines searched) |
| TR-1 | Workspace typecheck (`pnpm typecheck`) and unit tests verifying pure diff search helpers with zero Node/DOM APIs |
| TR-2 | Unit tests (zero-length regex guard and 10 000-match cap with truncation flag) |
| TR-3 | Code review check (background diff refresh preserves active match position; binary/image diffs disable/close find) |
| TR-4 | Passing desktop unit suite and Electron diff-find E2E suite |
