---
status: implemented
tags: ["#ux", "#bots", "#remote-web", "#app"]
created: 2026-12-31
updated: 2026-12-31
related:
  - docs/specs/bots/bots.md
  - docs/specs/bots/dedicated-bots-window.md
  - docs/specs/app/remote-web.md
---

# Multiline textarea minimum height

## Context

Multiline form and editor textareas across the Desktop and Remote Web interfaces previously had inconsistent or overly short vertical floors — most visibly in bot Create, Edit, and Edit team member dialogs where **About** and **Instructions** could render around 56 px tall with an internal scrollbar showing fewer than two lines of text. Specialized multiline inputs (such as commit descriptions, stash messages, interactive rebase messages, issue and pull request comment boxes, AI prompt overrides, and workflow JSON inputs) also had smaller floors ranging from 40 px to 110 px, and constrained dialog or mobile sheet flex layouts could compress fields further.

This spec establishes a consistent minimum vertical height across all non-exempt multiline form and editor textareas in both Desktop and Remote Web while preserving existing larger editor floors and compact auto-growing chat/session composers and dedicated code/merge editors.

## Goals

- Enforce a consistent 120 px outer border-box minimum height across all non-exempt multiline form and editor textareas in both Desktop and Remote Web.
- Prevent constrained dialogs, mobile bottom sheets, flex layouts, and auto-fit sizing logic from shrinking any non-exempt textarea below its 120 px floor.
- Scroll constrained dialog and sheet bodies cleanly when non-shrinkable chrome and textarea floors exceed available height, keeping footer actions reachable without double scrollbars or overlap.
- Preserve existing larger minimums on long-form editors and preserve compact auto-growing sizing on chat/session composers and dedicated code/merge editors.

## Non-goals

- Redesigning dialog layouts, typography, spacing, or modal widths.
- Changing textarea validation semantics, autosave behaviour, Escape handling, or bot About/Instructions persistence.
- Enlarging chat or session composers or altering dedicated code or merge editor layouts.
- Refactoring pre-existing unrelated inline-style usage in Remote Web.
- Persisting manual vertical resize heights across dialog close and reopen.

## Functional requirements

- **FR-1** — In Desktop bot Create, Edit, and Edit team member dialogs, the **About** and **Instructions** textareas must render at an outer border-box height of at least 120 px even in vertically constrained or narrow (360 px wide) dedicated Bots windows, with labels, hints, validation errors, and dialog footer actions remaining visible and reachable without overlap or clipping.
- **FR-2** — In Remote Web bot Create, Edit, and Edit team member dialogs as well as compact-conversation, Skill Library, and Knowledge (skill and memory) forms, every multiline form or editor textarea must render at an outer border-box height of at least 120 px across desktop, mobile (390 × 844), short-height, and on-screen-keyboard-constrained viewports; the sheet body must scroll when constrained while keeping footer actions reachable, preserving 16 px mobile control font sizing, and causing zero horizontal overflow.
- **FR-3** — Every non-exempt multiline form and editor textarea across Desktop (shared dialog/form textareas, AI prompt overrides, commit descriptions, stash messages, interactive rebase messages, issue and pull request comment boxes, and workflow generic/JSON textareas) and Remote Web must have a computed minimum height and rendered outer border-box height of at least 120 px without clipping adjacent actions or breaking container scrolling in sidebars or views.
- **FR-4** — Dialog and sheet flex containers must not flex-shrink non-exempt textareas below their 120 px outer border-box floor, and validation error text beneath a dialog textarea must not flex-shrink or clip under vertical constraint. Dialog and sheet bodies must scroll only when non-shrinkable fields plus textarea floors exceed available body height, avoiding double scrollbars and preserving long pull request description internal textarea scrolling without adding an unintended outer dialog scrollbar.
- **FR-5** — Desktop auto-fitting textareas must grow with content and recompute cleanly across value changes, bot switching, and width resizes while never setting a height below the computed minimum-height floor. Manual vertical resizing must remain enabled, stop at the computed minimum-height floor, and never be dropped below the floor by subsequent typing or layout updates.
- **FR-6** — Existing larger Desktop long-form editor floors (120 px to 240 px, including profile About me, bot knowledge/skill/memory editors, issue body editor, conflict resolution prompt, create-issue body, and workflow code editor) must remain unchanged or larger. Documented exemptions — Desktop and Remote Web chat composers, Desktop start-agent-session prompt composer, and Desktop code and merge editors — must keep their existing compact auto-growing or dedicated editor sizing unchanged.

## Technical requirements

- **TR-1** — Desktop and Remote Web must define shared reusable minimum-height design tokens set to 120 px and apply them to all non-exempt multiline form and editor textareas so computed `min-height` resolves to at least 120 px (border-box).
- **TR-2** — Desktop dialog textarea fields must reserve enough minimum field height to cover the computed textarea minimum height plus any rendered label, hint, validation error, vertical gaps, and box chrome so constrained flex layouts cannot crush the textarea or its error text.
- **TR-3** — Desktop textarea auto-fit measurement must clamp any computed height to at least the element's computed minimum height (outer border-box) so short values, narrow resizes, or sub-pixel rounding cannot produce a height below the floor.
- **TR-4** — Remote Web must implement the minimum-height floor and non-shrinking sheet body scrolling purely through stylesheets and CSS custom properties, introducing zero new inline styles and maintaining strict `style-src 'self'` CSP compliance.
- **TR-5** — Verification must cover static/unit checks for the shared minimum-height tokens and audited textarea baseline, Desktop Electron E2E tests (dedicated Bots window at normal, narrow, and constrained heights; specialized non-exempt textareas; long pull request description internal scroll; and shared regressions), and Remote Web Playwright E2E tests (desktop, mobile 390 × 844, short-height/on-screen-keyboard viewports, Skill Library and Knowledge editors, and zero CSP/console errors).

## Constraints

### Functional constraints

- **C-1** — Minimum-height compliance is measured by outer border-box height (`>= 120 px`) and computed `min-height >= 120 px`, accounting for border-box borders rather than inner client height.
- **C-2** — Must operate completely client-side and offline with no changes to stored bot, repository, or settings data.

### Technical constraints

- **C-3** — Must work across Electron (Desktop) and modern desktop/mobile browsers (Remote Web, including WebKit/iOS Safari) using standard CSS and DOM APIs with no new dependencies.
- **C-4** — Remote Web changes must introduce zero new inline styles so strict `style-src 'self'` CSP continues to hold.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Desktop Electron E2E tests opening Create bot, Edit bot, and Edit team member dialogs in the dedicated Bots window at normal, narrow (360 px), and constrained short heights, verifying About and Instructions computed `min-height >= 120 px` and outer border-box height `>= 120 px`, visible labels/hints/errors, reachable footer actions, and zero overlap |
| FR-2 | Remote Web Playwright E2E tests opening Create bot, Edit bot, and Edit team member dialogs plus Skill Library and Knowledge editors across desktop, mobile (390 × 844), and short-height/on-screen-keyboard viewports, verifying outer border-box height `>= 120 px`, scrollable sheet body, reachable footer, 16 px mobile font size, zero horizontal overflow, and zero CSP or page errors |
| FR-3 | Static stylesheet unit checks and Desktop Electron E2E geometry assertions covering shared dialog textareas, AI prompt overrides, commit description, stash message, interactive rebase message, issue and pull request comment boxes, and workflow JSON inputs, confirming `>= 120 px` outer border-box height without clipping adjacent controls or breaking scrolling |
| FR-4 | Desktop Electron E2E tests verifying constrained bot dialogs scroll their body while keeping About, Instructions, and validation errors uncrushed, and verifying long pull request descriptions scroll inside the textarea without introducing an outer dialog scrollbar; Remote Web E2E tests verifying constrained sheet body scrolling |
| FR-5 | Desktop Electron E2E tests verifying auto-grow on long values, clean recomputation on value change, bot switching, and window resize, and manual vertical resize respecting the 120 px floor |
| FR-6 | Static stylesheet unit checks and Desktop/Remote Web E2E regression runs confirming larger long-form editors keep their existing minimums and exempt chat/session composers and code/merge editors keep their existing sizing and auto-grow behaviour |
| TR-1 | Static stylesheet unit test verifying shared 120 px minimum-height tokens and baseline coverage across audited Desktop and Remote Web stylesheets |
| TR-2 | Desktop Electron E2E tests verifying minimum field height reservation with label, hint, and validation error under vertical constraint |
| TR-3 | Unit/E2E verification that auto-fit never sets a height below the computed minimum height on short values or width changes |
| TR-4 | Remote Web Playwright E2E assertions for zero CSP violations and static/diff inspection confirming zero new inline styles in Remote Web |
| TR-5 | Passing unit tests, typecheck, new Desktop and Remote Web E2E tests, and shared regression E2E suites |
