---
status: implemented
tags: ["#agent-chat", "#ai", "#preferences", "#profiles", "#settings"]
created: 2026-12-21
updated: 2026-12-21
related: [docs/specs/agent-chat-checkout-preservation.md, docs/specs/bots/bots.md]
---

# Profile-level Agent chat reasoning effort

## Context

Agent chat reasoning effort was previously tracked per session alongside an optional `"Last effort used"` indirection stored separately from profile settings. Because the default preference fell back to the global default reasoning effort (medium when unset), draft selections were discarded on new chats, tab switches, or restarts before sending, and following up in an older session could overwrite the remembered effort, users could not reliably persist their preferred Agent chat reasoning level across new chats.

This spec makes Agent chat reasoning effort a single profile-level setting persisted in the active profile's settings, matching how Agent chat tool access is stored and synced.

## Goals

- Persist Agent chat's reasoning effort directly at the profile level so changing it in a draft or active chat immediately applies across new chats, other repository tabs in the same profile, and app restarts.
- Keep Agent chat reasoning effort bidirectional and in sync with the Agent chat reasoning effort preference in Preferences › AI.
- Keep non-chat AI tasks and Bots isolated on the profile's default reasoning effort (and per-bot overrides for Bots).
- Clamp reasoning effort at runtime to the active model's supported capabilities without overwriting the stored profile preference.
- Maintain backwards compatibility when loading legacy persisted settings and chat session records.

## Non-goals

- Changing how Bots store or inherit reasoning effort (per-bot overrides continue to fall back to the profile's default reasoning effort).
- Changing how the Agent chat model preference works (including its `"Last model used"` option).
- Changing reasoning effort behavior for non-chat AI tasks (commit messages, explanations, stash messages, pull request descriptions, and merge conflict resolution).
- Adding per-session or per-repository reasoning effort overrides in Agent chat.

## Functional requirements

- **FR-1** — Changing the reasoning effort selector in Agent chat (whether in an empty draft chat or an active session) must immediately persist the selected level as the active profile's Agent chat reasoning effort setting.
- **FR-2** — When no explicit Agent chat reasoning effort is saved for the active profile, Agent chat must fall back to the profile's default reasoning effort, and then to `medium` when that is also unset.
- **FR-3** — Starting a new chat, opening another repository tab in the same profile, or restarting the application must use the active profile's effective Agent chat reasoning effort instead of resetting to `medium`.
- **FR-4** — Changing the active profile's Agent chat reasoning effort (from Agent chat or from Preferences › AI) must immediately sync to all idle open or reopened Agent chat sessions in the same profile.
- **FR-5** — When a live Agent chat session is actively streaming a turn, changing the profile's Agent chat reasoning effort must not interrupt or alter the in-flight turn; the updated level must apply once the turn settles and for subsequent turns.
- **FR-6** — Changing Agent chat reasoning effort must not modify the profile's default reasoning effort and must not affect non-chat AI tasks or Bots (including Bots that inherit the profile default reasoning effort).
- **FR-7** — When the active model supports fewer reasoning levels than the stored profile setting or does not support reasoning at all, the system must clamp the effective effort at runtime and in the selector display without overwriting the stored profile setting; switching back to a model supporting the stored level must restore it.
- **FR-8** — Preferences › AI must expose Agent chat reasoning effort with `"Same as default"` and explicit reasoning effort levels, must stay bidirectionally in sync with the Agent chat selector, and must not offer `"Last effort used"`.
- **FR-9** — Separate profiles must store and restore independent Agent chat reasoning effort levels, and detached read-only Agent chat sessions must keep the reasoning selector disabled.

## Technical requirements

- **TR-1** — The Agent chat reasoning effort setting contract must accept an explicit reasoning effort level or `null`/omitted (meaning inherit the default reasoning effort). Invalid or legacy `'last'` values must normalize cleanly to `null`/omitted without error.
- **TR-2** — The effective Agent chat reasoning effort resolution contract must evaluate explicit Agent chat reasoning effort, then default reasoning effort, then `medium`.
- **TR-3** — Agent chat session creation, hydration, and forking must always supply the active profile's effective Agent chat reasoning effort to the AI backend explicitly. When a backend chat session is created without an explicit reasoning effort (as used by Bots inheriting the profile default), the backend must fall back to the default reasoning effort rather than the Agent chat reasoning effort.
- **TR-4** — Per-session reasoning effort API operations, per-session reasoning effort fields on session summary/detail/list contracts, and the separate default-reasoning-effort broadcast event must be retired in favor of profile settings synchronization. Legacy persisted chat session index and state records containing retired reasoning effort fields must continue to load without error, and subsequent writes must omit those retired fields.
- **TR-5** — Unit tests must cover settings normalization (including legacy `'last'`), fallback resolution, profile persistence across draft/committed/reopened/restarted sessions, idle-session immediate sync, deferred sync during streaming turns, runtime clamping without overwriting the stored setting, legacy session storage loading, non-chat AI task isolation, and Bot fallback isolation. Electron E2E tests must verify draft/committed persistence across new chats and restarts, non-reasoning model toggling, bidirectional sync with Preferences › AI without `"Last effort used"`, and independent persistence across two profiles.

## Constraints

### Functional constraints

- **C-1** — Persisting and applying Agent chat reasoning effort must work completely offline without network access.
- **C-2** — Profile reasoning effort settings must remain local to the user's machine under the active profile's data directory.

### Technical constraints

- **C-3** — Must run on Node 22+ and Electron across macOS, Linux, and Windows using the existing profile settings persistence and broadcast mechanisms without introducing native dependencies.
- **C-4** — Must load existing profile settings and chat session persistence files created by earlier versions without requiring a destructive migration.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Electron E2E test selecting a reasoning level in both a draft chat and a committed session and verifying immediate persistence in the active profile's settings |
| FR-2 | Unit tests verifying fallback from unset Agent chat reasoning effort to default reasoning effort and then to `medium` |
| FR-3 | Electron E2E test selecting a non-default level, starting a new chat, and restarting the app to confirm the saved level is retained |
| FR-4 | Unit tests verifying settings synchronization immediately updates idle draft and idle committed live sessions |
| FR-5 | Unit test holding an active streaming turn while changing Agent chat reasoning effort, verifying the in-flight request keeps its original effort and the next turn uses the new effort |
| FR-6 | Unit tests verifying non-chat completions/tasks and Bots with no per-bot override continue using the default reasoning effort when Agent chat reasoning effort differs |
| FR-7 | Unit tests and Electron E2E test switching to a model with fewer supported levels or a non-reasoning model and back, confirming runtime clamping preserves the stored setting |
| FR-8 | Electron E2E test verifying Preferences › AI offers no `"Last effort used"` option, reflects changes from Agent chat, pushes changes to Agent chat, and persists across restarts |
| FR-9 | Electron E2E test using two separate profile data directories verifying independent levels, plus unit/E2E checks confirming detached sessions remain read-only with the selector disabled |
| TR-1 | Unit tests verifying valid, invalid, `null`, and legacy `'last'` normalization |
| TR-2 | Unit tests verifying effective Agent chat reasoning effort precedence |
| TR-3 | Unit tests verifying explicit Agent chat effort propagation on session creation/hydration/forking and default-effort fallback when omitted |
| TR-4 | Workspace typecheck and unit tests loading legacy persisted index/state files containing retired reasoning fields and confirming subsequent writes omit them |
| TR-5 | Passing workspace typecheck, desktop unit suite, and updated Electron E2E tests |
