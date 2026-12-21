---
status: implemented
tags: ["#agent-chat", "#ai", "#bots", "#preferences", "#settings", "#tools"]
created: 2026-12-21
updated: 2026-12-22
related: [docs/specs/bots/bots.md, docs/specs/agent-git-credentials.md, docs/specs/agent-chat-reasoning-effort.md]
---

# Windows Pi SDK shell tool configuration

## Context

On Windows, OpenGit's Pi SDK backend previously hardcoded `bash` as the active model-facing shell tool for both Agent chat and Bots, even though `@earendil-works/pi-coding-agent` includes a built-in Windows-only `powershell` tool (see [Pi's Windows documentation](https://docs.pi.dev/latest/windows#let-the-model-use-powershell)). Windows environments commonly have PowerShell installed (`pwsh.exe` or Windows PowerShell) while Git Bash may be absent or awkward for Windows-native workflows.

This spec (originating from issue #72) changes the Windows default shell tool for all Pi SDK coding sessions (Agent chat and Bots) to PowerShell and adds a profile-level preference on Windows to switch between PowerShell and Bash.

## Goals

- Default Pi SDK coding sessions (Agent chat and Bots) to `powershell` instead of `bash` on Windows.
- Give Windows users a profile-level setting in Preferences › AI to choose either `powershell` (default) or `bash` (mutually exclusive — never both active simultaneously).
- Apply configuration changes live to newly created sessions and idle open sessions on their next turn without restarting the app, while deferring mid-turn updates until settlement.
- Keep macOS and Linux strictly on `bash` (since the Pi SDK `powershell` tool is Windows-only) and hide the Windows-only selector there, while preserving stored cross-OS preference values.
- Keep existing approval gating, read-only blocking, tool summaries, Git credential environment inheritance, and activity auditing working identically for `powershell` and `bash`.

## Non-goals

- Adding a custom Bash executable (`shellPath`) override; when Bash is selected on Windows, discovery relies on the Pi SDK's built-in Git Bash / `PATH` resolution.
- Exposing `bash` and `powershell` simultaneously in the same coding session.
- Changing non-coding read-only AI tasks (commit explanations, conflict analysis, PR descriptions), which expose only read-only inspection tools and no shell tool.
- Adding per-session or per-bot shell tool overrides.

## Functional requirements

- **FR-1** — On Windows, when no explicit shell tool override is configured in the active profile, new Pi SDK coding sessions for both Agent chat and Bots must activate `powershell` instead of `bash` (exposing `read`, `powershell`, `edit`, and `write`, plus any session custom tools).
- **FR-2** — On Windows, Preferences › AI must provide a profile-level selector allowing the user to choose between PowerShell (default) and Bash (Git Bash), persisted in the active profile's settings. The hint must state that PowerShell uses `pwsh.exe` when available and falls back to Windows PowerShell, while Bash uses Git Bash or `bash.exe` on `PATH`.
- **FR-3** — `powershell` and `bash` must be mutually exclusive in every coding session: at no point may both shell tools be active simultaneously.
- **FR-4** — Changing the shell tool preference on Windows must take effect for newly created sessions and for idle live Agent chat and Bot sessions on the next turn without restarting the application.
- **FR-5** — Changing the shell tool preference while an Agent chat session or Bot session is actively streaming a turn (or compacting) must not mutate active tools mid-run; the updated shell tool must be deferred and applied once the run settles and before the next turn executes.
- **FR-6** — For Agent chat, changing the shell tool preference while a session is in read-only access mode must update the session's normal-mode tool configuration without activating `powershell` or `bash` while read-only mode remains active. Switching back out of read-only mode must activate the newly configured shell tool. (Bots always run in full access mode and have no read-only access mode.)
- **FR-7** — Resuming a persisted Windows session originally created with `bash` when the active profile now resolves to `powershell` (or vice versa) must activate the currently configured shell tool for subsequent turns while preserving historical tool items intact in the transcript.
- **FR-8** — On macOS and Linux, Pi SDK coding sessions must always activate `bash` regardless of any stored Windows shell tool value, and the Windows-only selector must not be rendered in Preferences › AI. Saving unrelated settings on macOS or Linux must preserve a valid stored Windows shell tool preference for cross-OS profiles.
- **FR-9** — Approval prompts (`ask` mode) and read-only blocking (`readonly` mode) in Agent chat, tool call summaries, per-session **Always allow** grants (keyed independently by exact tool name so approving `bash` does not approve `powershell` or vice versa), and activity auditing (including Bots' always-on full access runs) must behave identically for `powershell` and `bash`.
- **FR-10** — External Pi CLI status reporting must map the `powershell` tool name to `PowerShell` and format its activity detail with the `PowerShell` label (keeping `bash` formatted with `Bash`).

## Technical requirements

- **TR-1** — The profile AI settings contract must accept an optional Windows shell tool value restricted to `'powershell' | 'bash'`. Invalid values must be discarded during normalization and merging without error; valid values must be preserved across unrelated setting merges and across OS boundaries.
- **TR-2** — Platform-aware shell tool resolution must be a pure function taking the AI settings slice and platform identifier: on `win32` it must return the validated configured value or `'powershell'`; on every other platform it must always return `'bash'`.
- **TR-3** — Coding session creation and runtime tool synchronization must explicitly update the session's active tool list (and matching default tool selection for Agent chat) rather than relying solely on SDK defaults, so the model's advertised tools and system prompt reflect the active shell tool on every turn, including resumed and forked sessions.
- **TR-4** — Non-coding read-only AI tasks must never include `powershell` or `bash`.
- **TR-5** — The Bot tool registry must classify both `bash` and `powershell` as mutating sandbox tools that are audited on execution (and allowed without prompting under bots' always-on full access mode), while marking only the resolved active shell tool as enabled in normal mode. Runtime registry updates must keep both tools mutually exclusive.
- **TR-6** — Unit tests must cover settings validation/normalization/merging and cross-platform resolution, backend tool declaration and live/read-only synchronization on simulated `win32` and non-Windows platforms, Agent chat deferred mid-stream sync, resume behavior, approval isolation, Bot registry selection and live/deferred sync, non-coding read-only task isolation, and external Pi status hook formatting. Electron E2E tests must adapt to the active platform's effective shell tool and verify selector visibility and persistence behavior.

## Constraints

### Functional constraints

- **C-1** — Configuring, persisting, and applying the shell tool preference must work completely offline without network access.
- **C-2** — The setting must remain local to the user's machine under the active profile's settings storage.

### Technical constraints

- **C-3** — The Pi SDK's built-in `powershell` tool throws when executed on non-Windows platforms (`process.platform !== 'win32'`), so non-Windows resolution must never activate `powershell`.
- **C-4** — The shared settings resolution module must remain free of direct Node global dependencies so it compiles and runs identically in both main and renderer bundles.
- **C-5** — Existing profile settings files omitting the new field must load cleanly with no destructive migration.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Unit tests on simulated `win32` for both Agent chat and Bots verifying `['edit', 'powershell', 'read', 'write']` (plus custom tools) are active by default and `'bash'` is absent |
| FR-2 | Electron E2E test verifying Preferences › AI renders the Windows-only selector with PowerShell default and Bash option on Windows and persists changes in profile settings |
| FR-3 | Unit tests for backend and Bot registry verifying `powershell` and `bash` are never active together before or after switching |
| FR-4 | Unit tests verifying newly created sessions and idle live Agent chat and Bot sessions pick up shell tool changes on the next turn without restart |
| FR-5 | Unit tests holding an active streaming turn (and compaction for Bots) while changing the setting, confirming mid-flight tools are unchanged and the next turn uses the new shell tool |
| FR-6 | Unit test for Agent chat switching the shell tool while in read-only mode, confirming neither shell tool is exposed until switching back to full access, which then activates the updated shell tool |
| FR-7 | Unit test resuming a persisted `win32` session with historical `bash` transcript entries under default `powershell`, confirming next turn activates `powershell` while history remains intact |
| FR-8 | Unit tests confirming non-Windows resolution always returns `'bash'` while preserving stored `'powershell'` across normalization/merge, plus Electron E2E test confirming the selector is hidden on macOS/Linux |
| FR-9 | Unit tests verifying `powershell` approval gating in Agent chat `ask` mode, blocking in Agent chat `readonly` mode, tool summary formatting, and independent `'always'` approval isolation from `'bash'` |
| FR-10 | Unit test verifying Pi status hook extension and hook status parser map `powershell` to `PowerShell` |
| TR-1 | Unit tests covering valid, invalid, omitted, merged, and cross-OS preserved values |
| TR-2 | Unit tests covering `win32`, `darwin`, and `linux` resolution with default, `'powershell'`, `'bash'`, and invalid inputs |
| TR-3 | Unit tests confirming advertised tools and system prompt reflect the active shell tool on creation, live sync, resume, and fork |
| TR-4 | Unit test on simulated `win32` verifying read-only AI tasks expose neither `'bash'` nor `'powershell'` |
| TR-5 | Unit tests verifying Bot registry marks only the resolved shell tool active in normal mode, keeps both mutating/audited and allowed in full access mode, and switches cleanly on live update |
| TR-6 | Passing workspace typecheck, desktop unit suite, and updated Electron E2E tests |
