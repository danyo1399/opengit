---
status: implemented
tags: ["#worktrees", "#navigation", "#cleanup", "#ux"]
created: 2026-12-20
updated: 2026-12-20
related: [docs/specs/agent-chat-checkout-preservation.md, docs/specs/linked-worktree-checkout-warning.md]
---

# Worktree removal tab settlement

## Context

In OpenGit, a repository and all of its linked worktrees share a single repository tab that switches checkouts in place. When a user removes a linked worktree that is currently open in a tab—via either "Remove worktree" or "Remove worktree and delete branch"—Git deletes the worktree asynchronously and the app then settles the tab back to the primary checkout, cleans up the removed worktree's cached state and chats, and refreshes surviving repository views.

Previously, settlement decided whether to redirect to the primary checkout using the originating store's static repository path rather than the tab state at settle time. If the user opened another worktree (or the primary checkout itself) while the removal was still in flight, the repository's tab had already switched in place to the new checkout, yet settlement still redirected the tab to the primary checkout—yanking the user away from the worktree they deliberately opened, or issuing a redundant redirect when already on the primary checkout.

## Goals

- Preserve mid-delete in-place worktree navigation when removing a linked worktree completes.
- Avoid redundant redirects or tab swaps when the user has already opened the primary checkout or closed the tab mid-delete.
- Continue redirecting any surviving tab for the removed worktree—whether active or backgrounded—to the primary checkout, without stealing focus when backgrounded.
- Keep dead-tab cleanup, cached store disposal, chat relocation, and surviving-view refreshes consistent across both "Remove worktree" and "Remove worktree and delete branch".

## Non-goals

- Changing how worktrees share a single tab per repository or adding multi-tab support for sibling worktrees.
- Changing batch removal in Merged Branch Cleanup, which never removes the currently open checkout.
- Modifying worktree removal failure handling, running-agent warnings, or chat relocation rules (covered by `docs/specs/agent-chat-checkout-preservation.md`).

## Functional requirements

- **FR-1** — When a linked worktree removal completes and a repository tab for the removed worktree still exists as the active tab, the system must redirect that tab in place to the primary checkout and keep it active.
- **FR-2** — When a linked worktree removal completes and a repository tab for the removed worktree still exists in the background (another tab is active), the system must redirect that backgrounded tab in place to the primary checkout without changing the currently active tab.
- **FR-3** — When the user switches the repository's tab in place to another linked worktree before removal settles, the system must leave the tab on the newly opened worktree and must not redirect it to the primary checkout.
- **FR-4** — When the user opens the primary checkout before removal settles, the system must not perform a redundant redirect or tab swap.
- **FR-5** — When the user closes the removed worktree's tab before removal settles, the system must not reopen a tab for the primary checkout.
- **FR-6** — Regardless of whether a tab redirect occurred, settlement must complete cleanup for the removed worktree (relocating or clearing its chats, closing any dead tab if redirection failed, and discarding its cached repository store) and must refresh surviving repository stores for that repository—including any sibling worktree the user switched to mid-delete—without refreshing the discarded store.
- **FR-7** — Both "Remove worktree" and "Remove worktree and delete branch" (including when branch deletion fails after worktree removal succeeds) must follow FR-1 through FR-6 identically.

## Technical requirements

- **TR-1** — Settlement must decide whether to redirect by inspecting the live open tabs at settle time (using normalized path comparison matching existing cross-platform path rules) rather than relying on the originating store's static path.
- **TR-2** — In-place tab redirection to the primary checkout during settlement must be guarded across asynchronous repository inspection so that a user-initiated switch away from the removed worktree during inspection is not overwritten when inspection resolves.
- **TR-3** — Surviving-store refresh after settlement must identify surviving stores belonging to the same repository (including the primary checkout and any sibling worktree tab opened mid-delete) and must never invoke refresh on the removed worktree's discarded store.
- **TR-4** — Unit tests must cover all settlement outcomes for both "Remove worktree" and "Remove worktree and delete branch": active dead tab redirect, backgrounded dead tab redirect without focus steal, mid-delete switch to a sibling worktree, mid-delete switch to the primary checkout, mid-delete tab close, mid-inspection switch race, redirect failure fallback cleanup, and non-current worktree removal.

## Constraints

### Functional constraints

- **C-1** — Worktree removal settlement must operate entirely offline without network access.

### Technical constraints

- **C-2** — Must preserve existing tab persistence, worktree terminal evacuation, and Agent Chat relocation contracts across macOS, Linux, and Windows (including platform-appropriate path comparison).

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Unit test verifying active tab on worktree A is redirected in place to the primary checkout and remains active |
| FR-2 | Unit test verifying backgrounded tab on worktree A is redirected in place to the primary checkout while keeping the other active tab focused |
| FR-3 | Unit test verifying switching from worktree A to worktree B mid-delete leaves the tab on B with no redirect to the primary checkout |
| FR-4 | Unit test verifying switching from worktree A to the primary checkout mid-delete performs no redundant redirect or tab swap |
| FR-5 | Unit test verifying closing worktree A's tab mid-delete does not reopen a primary checkout tab |
| FR-6 | Unit tests verifying chat cleanup, store disposal, dead-tab close fallback on redirect failure, and surviving store refreshes (including sibling worktree B) without refreshing the removed store |
| FR-7 | Unit tests verifying both "Remove worktree" and "Remove worktree and delete branch" (success and branch-delete-error paths) honor mid-delete switches and active redirects identically |
| TR-1 | Unit tests covering live tab inspection and cross-platform path matching (trailing separators / Windows case) |
| TR-2 | Unit test verifying a switch from worktree A to worktree B while primary-checkout inspection is in flight does not overwrite tab B |
| TR-3 | Unit tests verifying surviving stores of the same repository are refreshed and the removed store is never refreshed |
| TR-4 | Passing workspace typecheck and desktop unit test suite |
