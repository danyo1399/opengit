---
status: implemented
tags: ["#git", "#merge", "#conflicts", "#commit", "#ux"]
created: 2026-12-18
updated: 2026-12-21
---

# Merge commit completion after conflict resolution

## Context

When a merge pauses for conflicts, Git prepares a default merge commit message (in `.git/MERGE_MSG`) and expects the user to conclude the merge by committing after resolving the conflicts. Previously, OpenGit left the commit summary box empty while requiring a non-empty message, leaving the **Commit and Merge** button disabled unless the user typed a message manually. In addition, when every conflict was resolved in favor of the current branch so that the staged index matched `HEAD`, submitting the commit failed with a "Nothing staged" warning even though Git allows concluding a merge with no diff against `HEAD`.

This spec defines how the commit panel prepares the merge message and validates commits while a repository operation is in progress, how the operation banner completes a resolved merge, and how the commit graph and merge tool keep the commit panel reachable when a merge has no remaining file differences against `HEAD`, so users can finish conflict resolution directly in the app.

## Goals

- Prefill the commit message with Git's prepared merge summary when entering an in-progress merge with an empty message box, enabling **Commit and Merge** without manual typing.
- Preserve any commit message the user has already written, and avoid re-prefilling after the user clears the box during the same merge.
- Allow committing an in-progress merge (and other commit-creating in-progress operations) even when there are no staged file changes.
- Keep commit-button enablement and commit-action validation strictly aligned so an enabled action never fails client-side validation and a valid action is never blocked.
- Offer direct merge completion (and commit-panel review) from the operation banner once all conflicts are resolved.
- Keep the commit panel reachable after resolving the last merge conflict and when a resolved merge leaves no file differences against `HEAD`.

## Non-goals

- Blocking commit submission while unresolved conflict markers remain (Git's own unmerged-files error continues to be surfaced if the user attempts to commit before resolving conflicts).
- Prefilling commit messages for non-merge operations such as rebase, cherry-pick, or revert.
- Automatically clearing a prefilled merge message when a merge is aborted.
- Changing how normal (non-operation) empty commits are handled when no files are staged.
- Changing the amend-commit behaviour or message prefill.

## Functional requirements

- **FR-1** — When a repository enters a merge operation (including on initial load of a repository already in a merge) and the commit message is empty or contains only whitespace, the system must populate the commit message with the trimmed summary line from Git's prepared merge message.
- **FR-2** — When the commit message already contains non-whitespace text on entering a merge, the system must leave the existing message unchanged.
- **FR-3** — While the same merge operation remains in progress across subsequent repository refreshes, the system must not re-populate the commit message if the user clears or edits it.
- **FR-4** — When a repository transitions to a different merge operation (either after leaving the previous merge or directly to a merge with different parent heads) and the commit message is empty or whitespace-only, the system must populate the commit message with the new merge's trimmed summary line.
- **FR-5** — When Git's prepared merge message is absent or contains only whitespace, the system must leave the commit message unchanged.
- **FR-6** — With a prefilled (or manually entered) non-whitespace message during an in-progress merge, the **Commit and Merge** action must be enabled whenever the repository is not busy.
- **FR-7** — Submitting a commit while a merge, rebase, cherry-pick, or revert operation is in progress must not be rejected for having zero staged files; for a merge whose resolved index matches `HEAD`, Git must create the merge commit and clear the in-progress merge state.
- **FR-8** — When no operation is in progress and amend mode is off, submitting a commit with zero staged files must remain disabled and rejected with a "Nothing staged" warning.
- **FR-9** — Submitting a commit with an empty or whitespace-only message must remain disabled and rejected, even while an operation is in progress.
- **FR-10** — While a merge operation is in progress with zero unresolved conflicts, the operation banner must offer a primary **Complete merge** action that commits the merge with the current commit message (never amending) and clears the in-progress merge state.
- **FR-11** — Triggering **Complete merge** while the commit message is empty or whitespace-only must not submit an empty-message commit; it must open the commit panel, focus the commit summary field, and warn the user that a commit message is required.
- **FR-12** — While a merge operation is in progress with zero unresolved conflicts and the commit panel is not currently open, the operation banner must offer a secondary **Review & commit** action that opens the commit panel and focuses the commit summary field.
- **FR-13** — While a merge operation is in progress, the commit graph must keep the current checkout's WIP row visible even when the working tree has zero file differences against `HEAD`, and the commit panel must indicate that the merge is ready to commit rather than showing a clean-repository idle prompt.
- **FR-14** — When the last conflicted file of an in-progress merge is resolved in the merge tool (individually or via bulk resolution), the system must close the merge tool and open the commit panel.

## Technical requirements

- **TR-1** — Merge message prefill must be applied atomically when repository state updates to a new in-progress merge, independent of whether the commit panel is currently mounted, so keyboard shortcuts and command palettes observe the same prefilled message.
- **TR-2** — Commit-button enablement (excluding busy state) and commit-action client-side validation must share a single source of truth so they agree on whether a commit can proceed.
- **TR-3** — The Git commit bridge must accept a zero-diff commit during an in-progress merge without requiring an allow-empty override, preserving rejection of normal empty commits.
- **TR-4** — Behaviour must be verified by automated unit tests covering merge message prefill and validation alignment, and by a real-Git integration test that resolves a merge conflict to match `HEAD`, commits the merge with no staged diff, and confirms the two-parent merge commit exists and `MERGE_HEAD` is cleared.
- **TR-5** — Banner merge completion, empty-message fallback, clean-tree merge WIP visibility, and post-resolution commit-panel opening must be verified by automated unit tests and an end-to-end test resolving a conflicting merge to match `HEAD` (zero staged diff) and completing it from the operation banner.

## Constraints

### Functional constraints

- **C-1** — Must operate entirely offline against the local Git repository without network access or external services.
- **C-2** — Must respect Git's standard merge state files (`.git/MERGE_HEAD` and `.git/MERGE_MSG`) so merges started or resolved outside the app behave identically to merges started inside it.

### Technical constraints

- **C-3** — Must run in the existing Node and Electron desktop runtime across macOS, Linux, and Windows (including handling CRLF line endings in `.git/MERGE_MSG`) with no new dependencies or on-disk state migrations.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1, FR-4, FR-5, TR-1, C-3 | Unit tests verifying repository refresh prefills the trimmed summary on initial load into a merge, when transitioning into a new or distinct merge, with CRLF endings, and leaves the message unchanged when the prepared message is missing or blank. |
| FR-2, FR-3 | Unit tests verifying a previously typed message is preserved on entering a merge and that clearing the message during the same merge is not undone by subsequent refreshes. |
| FR-6, FR-7, FR-8, FR-9, TR-2 | Unit tests verifying commit readiness and commit submission agree across merge, rebase, cherry-pick, and revert with zero staged files, amend mode, staged files, idle empty staging, whitespace-only messages, and busy state. |
| FR-7, TR-3, TR-4, C-1, C-2 | Real-Git integration test that creates a merge conflict, resolves it to match `HEAD` (leaving no staged diff), commits the merge without an allow-empty flag, and verifies the resulting two-parent merge commit, message, tree, and absence of `MERGE_HEAD`. |
| FR-10, FR-11, FR-12, FR-13, FR-14, TR-5 | Unit tests covering WIP row visibility for clean-tree merges, completing a resolved merge without amending, rejecting completion when conflicts remain, opening and focusing the commit panel when the message is empty or on review; plus an E2E test resolving a conflicting merge to match `HEAD`, confirming the commit panel opens with the clean-merge ready prompt, confirming the WIP row and banner actions remain accessible after closing the panel, and completing the merge from the banner to produce a two-parent commit with `MERGE_HEAD` cleared. |
