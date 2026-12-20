---
status: implemented
tags: ["#commit", "#ux"]
created: 2026-12-20
updated: 2026-12-20
related: [docs/specs/smart-amend-hint.md, docs/specs/merge-commit-completion.md]
---

# Commit message checks

## Context

Clear Git history benefits from concise subject lines (at most 72 characters so summaries are not truncated in terminals, Git logs, and hosting UIs) and a body description explaining non-trivial changes. Today, the commit panel shows a remaining-character counter next to the summary input that turns red past 72 characters, but provides no explicit inline explanation for long subjects and no gentle reminder when a description has been omitted.

This spec (originating in [issue #57](https://github.com/danyo1399/opengit/issues/57)) defines lightweight, non-blocking inline checks on the commit message in the commit panel.

## Goals

- Surface an inline amber warning when the commit subject exceeds 72 characters, reusing the existing 72-character summary limit logic.
- Surface a subtle inline "no description" hint when a commit summary is present but the description is empty.
- Keep both checks strictly advisory so they never block or impede committing.

## Non-goals

- Blocking commits or adding confirmation prompts when warnings are present.
- Making the 72-character threshold configurable or enforcing Conventional Commits, ticket prefixes, or spellchecking rules.
- Checking commit messages outside the commit panel (such as interactive rebase rewording or stash messages).
- Automatically wrapping or truncating the user's commit message.

## Functional requirements

- **FR-1** — When the commit subject line exceeds 72 characters, the commit panel must display an inline amber warning indicating that the subject exceeds the 72-character limit, alongside the existing remaining-character counter styled as a warning.
- **FR-2** — When the commit subject line is 72 characters or fewer, the subject-length warning must not be shown.
- **FR-3** — When the commit summary contains non-whitespace text and the description is empty or whitespace-only, the commit panel must display a subtle inline "No description" hint.
- **FR-4** — When the commit summary is empty or whitespace-only, or when the description contains non-whitespace text, the "No description" hint must not be shown.
- **FR-5** — Both checks must evaluate independently so that a subject exceeding 72 characters with an empty description displays both the amber subject-length warning and the subtle "No description" hint.
- **FR-6** — Neither the subject-length warning nor the "No description" hint must disable the commit button or block commit submission (including keyboard shortcuts and amend commits).

## Technical requirements

- **TR-1** — The remaining-character counter and the subject-length warning must share a single source of truth for the 72-character summary limit and commit message splitting logic.
- **TR-2** — Commit message check evaluation must be a pure, synchronous function with no I/O or DOM dependencies so it updates immediately as the user types and can be unit tested directly.
- **TR-3** — Pure check logic must be covered by desktop unit tests, and inline warning rendering plus non-blocking commit submission must be verified by Electron E2E tests.

## Constraints

### Functional constraints

- **C-1** — Checks must run entirely locally and offline with no external services or network requests.

### Technical constraints

- **C-2** — Must run in the existing Electron/React desktop renderer across dark and light themes using existing semantic design tokens (`--warning`, `--text-muted`) with no new dependencies.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1, FR-2, FR-3, FR-4, FR-5, TR-1, TR-2, C-1 | Desktop unit tests covering empty message, whitespace-only summary, 72-character boundary, 73-character subject, whitespace-only description, non-empty description, and simultaneous long-subject + empty-description states. |
| FR-1, FR-2, FR-3, FR-4, FR-5, FR-6, TR-3, C-2 | Electron E2E test verifying the amber subject-length warning appears past 72 characters, the "No description" hint appears when summary is non-empty and description is empty, clears when a description is added, and committing succeeds while both warnings are active. |
