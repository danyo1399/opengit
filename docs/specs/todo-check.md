---
status: implemented
tags: ["#commit", "#diff", "#git", "#navigation", "#tools", "#ux"]
created: 2026-12-20
updated: 2026-12-20
related: [docs/specs/commit-message-checks.md, docs/specs/diff-view-find-search.md]
---

# TODO check on changed lines

## Context

Developers frequently leave temporary `TODO` comments while drafting code and intend to resolve or track them before committing or opening a pull request. Existing whole-file or repository-wide text search drowns newly introduced `TODO`s in pre-existing comments across untouched lines.

This spec (originating in [issue #57](https://github.com/danyo1399/opengit/issues/57)) defines a diff-based `TODO` check that inspects only added or changed lines in the working tree, surfaces results inline inside the commit panel, and is also available as a standalone **Scan changes for TODOs** utility independent of committing.

## Goals

- Detect `TODO` comments introduced on added or changed lines of staged, unstaged, and untracked working-tree changes — never pre-existing `TODO`s on unchanged or deleted lines.
- Surface matching `TODO` comments inline within the commit panel without blocking commits.
- Provide a standalone **Scan changes for TODOs** action that runs the same diff-based logic over the working tree, independent of the commit panel, and presents a clickable list that jumps directly to each file's diff at the matching line.

## Non-goals

- Whole-file or whole-repository scans of unchanged lines.
- Continuous background scanning while the commit panel and standalone TODO view are closed (for example, status-bar badges or global file-watcher scans).
- Editor or diff gutter decorations.
- Detecting other comment-marker conventions in v1 (such as `FIXME`, `HACK`, `XXX`, `NOTE`, or `BUG`).
- Blocking commit submission when `TODO` comments are present.

## Functional requirements

- **FR-1** — Scanning must inspect only added or changed lines in the working-tree diffs (staged changes, unstaged changes, and lines of untracked text files); unchanged context lines, deleted lines, binary files, and untouched files must not produce matches.
- **FR-2** — A changed line must match when it contains a `TODO` comment across common comment syntaxes (such as `//`, `/*`, leading `*`, `#`, `<!--`, `--`, and start-of-line `;` or `%`), matching whole-word `TODO` (or lowercase `todo:` / `todo(` immediately following a comment delimiter) while ignoring non-comment code identifiers, URLs, and other marker words (`FIXME`, `HACK`, `XXX`, `NOTE`).
- **FR-3** — Each match must identify the file path (and previous path on rename), the 1-based new-file line number, the 1-based column of the `TODO` marker, the line text, and whether it came from staged, unstaged, or untracked changes.
- **FR-4** — When the commit panel is open and the repository has uncommitted changes, it must run the diff-based TODO check and surface any matches inline as a non-blocking advisory section (hidden when zero matches are found). Expanding or clicking a match must jump to that file's diff at the matching line, and an action must allow opening the full standalone TODO scan view.
- **FR-5** — The presence of `TODO` matches in the commit panel must never disable the commit button or block commit submission.
- **FR-6** — The application must provide a standalone **Scan changes for TODOs** action reachable independent of the commit panel (via the command palette / actions menu) that runs the same diff-based scan over the working tree and displays the results in a dedicated view.
- **FR-7** — The standalone TODO scan view must display matches grouped by file with line number, change source (`Staged`, `Unstaged`, or `Untracked`), and line text with the `TODO` marker highlighted, provide a scope filter (`All`, `Staged`, `Unstaged`) and a manual **Rescan** action, and show an empty state when no `TODO`s are found on changed lines.
- **FR-8** — Clicking any match in the standalone TODO scan view (or in the commit panel's inline TODO list) must open that file's corresponding staged or unstaged diff and scroll directly to the matching line.

## Technical requirements

- **TR-1** — Diff-based TODO line matching and working-tree TODO scanning must live in `@opengit/core` with zero Electron or DOM dependencies, and must be exposed to the renderer over the desktop Git IPC contract.
- **TR-2** — Both the commit panel inline check and the standalone **Scan changes for TODOs** utility must use the same core diff-based scanner contract.
- **TR-3** — Working-tree scanning must ignore user Git diff display settings (colour output, external diff drivers, `textconv` filters), skip binary files and oversized untracked files (above 2 MiB), and bound returned results (defaulting to at most 500 matches, reporting truncation when capped) so large diffs remain responsive.
- **TR-4** — Asynchronous scan responses in both the commit panel and standalone view must ignore stale results from superseded repositories, refreshes, or scope changes.
- **TR-5** — Core matching and real-`git` working-tree scanning must be covered by core tests; pure diff-line navigation and UI helper logic must be covered by desktop unit tests; and both the inline commit-panel check and standalone **Scan changes for TODOs** navigation flow must be covered by Electron E2E tests.

## Constraints

### Functional constraints

- **C-1** — Must operate entirely offline against the local Git working tree and index without network access or external accounts.
- **C-2** — Must not scan in the background when neither the commit panel nor the standalone TODO scan view is open.

### Technical constraints

- **C-3** — Must run on Node 22+ and Electron across macOS, Linux, and Windows using the configured `git` binary with no new native or third-party dependencies and without shell interpolation.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1, FR-2, FR-3, TR-1, TR-3, C-1, C-3 | Core unit and real-`git` tests verifying added/modified lines in staged, unstaged, and untracked files match `TODO` comments across comment syntaxes, while pre-existing unchanged lines, deleted lines, non-comment code, URLs, binary files, and `FIXME`/`HACK` comments are ignored, and `maxMatches` truncation works. |
| FR-4, FR-5, FR-6, FR-7, FR-8, TR-2, TR-4, TR-5, C-2 | Desktop unit tests for diff line-jump lookup and helper logic, plus Electron E2E tests verifying inline TODO results in the commit panel (non-blocking), launching **Scan changes for TODOs** via the command palette independent of committing, filtering by scope, rescanning, and clicking a result to jump to the file's diff at the matching line. |
| TR-1, TR-2 | Workspace typecheck (`pnpm typecheck`) verifying core package purity and the shared desktop IPC contract. |
