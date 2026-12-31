---
status: implemented
tags: ["#agents", "#bots", "#mcp", "#migrations", "#security", "#skills", "#tools"]
created: 2026-12-30
updated: 2027-01-01
related: [docs/specs/bots/bots.md, docs/specs/bots/cli-agent-management.md, docs/specs/bots/cli-agent-backed-bots.md, docs/specs/bots/skill-library.md, docs/specs/workflows.md, docs/specs/app/remote-web.md, docs/specs/app/sqlite-migrations.md]
---

# Profile-scoped CLI Agent Templates and Per-Bot Launch Allowlists

## Context

Managed CLI coding agents previously launched from bot tools by raw harness identifier or custom command while inheriting per-harness defaults from Preferences. Any bot could invoke any installed harness or arbitrary custom command, mutate or stop any session in the profile, or trigger forced worktree cleanup affecting user-launched or other bots' sessions. Managed CLI agents also lacked a safe, harness-verified way to attach supplemental system instructions, managed profile skills, or strictly isolated profile MCP servers.

This specification introduces owner-managed, profile-scoped **CLI Agent Templates** and main-process per-bot allowlist enforcement across launches, session lifecycle mutations, durable watches, workflows, and worktree cleanup, using a tri-state per-bot assignment model (`inherit`, `include`, `exclude`) paired with a per-template profile-wide **Assign to all bots** toggle.

## Goals

- Provide owner-managed, profile-scoped CLI Agent Templates with bot-facing guidance (`about`), harness selection, required model, optional reasoning effort, optional capability-gated system-prompt addition, managed Skill Library skills, and strictly isolated profile MCP servers.
- Support both explicit per-bot assignment and profile-wide **Assign to all bots** inheritance using a tri-state per-bot override model (`inherit`, `include`, `exclude`).
- Restrict bots to discovering and launching managed CLI agents exclusively from their effectively assigned templates, with server-side enforcement across all mutating session, watch, workflow, and worktree cleanup operations.
- Inject prompt additions, materialized managed skills (with attachments and scripts), and strictly isolated MCP configurations per session under owner-only profile runtime directories without mutating repository files or global user configuration.
- Preserve immutable template revisions and redacted provenance snapshots across edits, renames, deletions, and owner/bot resumes.
- Keep desktop human Start Agent Session launches and CLI-agent-backed bot backend configuration unchanged.

## Non-goals

- Requiring desktop human Start Agent Session launches to use templates (owner desktop launches continue supporting raw harnesses and custom commands).
- Configuring a CLI-backed bot's own backend/harness/model via templates.
- Supporting external-folder skills as template skill targets in v1 (managed profile Skill Library skills only).
- Per-call bot overrides for harness, custom command, model, reasoning effort, system prompt, skills, MCP servers, or `allowAllTools`.
- Per-template `allowAllTools` configuration (inherited from per-harness Preferences in v1) or per-template MCP tool filtering.
- Verifying at runtime whether a configured model identifier resolves to a local provider (owners choose genuinely local models/routes where required).
- Allowing additive MCP injection on harnesses that cannot strictly exclude global user MCP servers, or supporting OAuth-authenticated MCP servers and Pi `!command` MCP values in templates in v1.
- Remote Web authoring of templates or assignments (Remote Web displays assigned template summaries read-only; bot enforcement remains identical server-side).
- Sandboxing out-of-band shell tools or inter-bot delegation (`message_bot`/teams), or restricting profile-wide read-only session inspection tools (which still redact secrets and omit prompt/skill/MCP config bodies).

## Verified Harness Capability Matrix

Shared harness definitions declare one authoritative capability matrix driving Preferences UI, validation, runtime preflight, harness adapters, and tests:

| Harness | Model | Reasoning effort | System prompt addition | Managed skills | Strict profile MCP |
| --- | --- | --- | --- | --- | --- |
| Claude Code (`claude`) | Required | Supported (`low`, `medium`, `high`, `xhigh`, `max`) | Supported (session-scoped `0600` append file; coexists with status hooks) | Supported (session-scoped plugin directory with skill bundles) | Supported (session-scoped `0600` config with strict global-MCP exclusion; `stdio` and non-OAuth `http`) |
| pi (`pi`) | Required | Supported (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`) | Supported (session-scoped `0600` append file) | Supported (session-scoped skill directory) | Unsupported (cannot strictly exclude global user MCP without overriding user auth/config dir) |
| OpenCode (`opencode`) | Required | Unsupported | Supported (session-scoped `0600` instructions file merged into per-session config alongside status plugin and model on launch and resume) | Supported (session-scoped skills directory merged into per-session config on launch and resume) | Unsupported (session config layers additively over global user MCP configuration) |
| Codex (`codex`) | Required | Supported (`low`, `medium`, `high`, `xhigh`; global flag placement before `resume`) | Unsupported (no verified file-based native append mechanism) | Unsupported | Unsupported (additive overrides cannot exclude global user MCP; secrets must never pass in argv) |
| Antigravity CLI (`antigravity`) | Required | Supported (`none`, `low`, `medium`, `high`, `xhigh`, `max`) | Unsupported (worktree `.agents/plugins/` staging prohibited) | Unsupported (worktree `.agents/plugins/` staging prohibited) | Unsupported (worktree `.agents/plugins/` staging prohibited) |
| Cursor (`cursor`) | Required | Unsupported | Unsupported | Unsupported | Unsupported |
| GitHub Copilot (`copilot`) | Required | Unsupported | Unsupported | Unsupported | Unsupported |

## Functional requirements

- **FR-1** — Owners must be able to create, list, edit, and delete profile-scoped CLI Agent Templates in **Preferences › CLI Agent Templates** (owner-only desktop UI and IPC; no bot tool may create, edit, delete, or reassign templates). Each template must store an immutable ID, a profile-unique normalized case-insensitive name, bot-facing guidance (`about`), a known harness ID (never custom commands), a required single-line model identifier, optional capability-validated reasoning effort (omitted means harness default), optional capability-gated system-prompt addition (append semantics only, UTF-8 without NUL bytes, ≤ 32 KiB), optional managed Skill Library skill IDs, optional profile MCP server names, and a profile-wide `assignToAllBots` boolean (default `false`). Editing a template must create a new immutable revision affecting only future launches while retaining historical revisions for inspection and resume.
- **FR-2** — Template assignment must use a tri-state per-bot override model (`inherit`, `include`, `exclude`) combined with the template's `assignToAllBots` toggle: `effectiveAssigned = (override === 'include') || (assignToAllBots && override !== 'exclude')`. When `assignToAllBots` is enabled, all existing and newly created top-level bots and sub-bots inherit assignment unless explicitly excluded; newly created bots start with zero explicit override rows and never inherit explicit parent assignments. Where no template is effectively assigned, bots cannot launch managed CLI agents (no legacy unrestricted fallback). Bot tools (`create_bot`, `update_bot`, `run_workflow`) must reject any template-assignment mutation fields without partial mutation.
- **FR-3** — Bots must discover assigned templates via a read-only `list_cli_agent_templates` tool returning only effectively assigned templates with ID, name, `about`, harness, model, reasoning effort, availability, and safe capability counts (never prompt bodies, skill bodies/attachments, MCP configs/secrets, local paths, or internal override internals). `list_cli_agents` guidance must direct bots to `list_cli_agent_templates`. `start_cli_agent` for bot callers must require an assigned `template` selector resolved deterministically (exact immutable ID first, then trimmed case-insensitive unique name), rejecting raw harness, custom command, and per-call overrides with `invalid_input` and providing actionable zero-assignment/preflight errors.
- **FR-4** — The shared main-process runtime and watch service must require an explicit trusted caller descriptor (`owner` vs `bot` with `botId` and optional `actorBotId`) on every mutating lifecycle method (`start`, `send`, `resume`, `stop`, `removeWorktree`) and watch registration. For bot callers, `send_cli_agent_message`, `resume_cli_agent`, `watch_cli_agent`, and `stop_cli_agent` must operate only on sessions launched by that bot under a template currently effectively assigned to it; user-launched, other-bot, legacy untemplated, and unassigned-template sessions must be denied. `remove_cli_worktree` and `stop_cli_agent({ removeWorktree: true })` (with `force: false` or `force: true`) must verify bot ownership and active effective template assignment for every live and resumable session in the target worktree before stopping any process or mutating Git/files.
- **FR-5** — Workflow authorization across all mutating `cli-agents` tools must keep strictly user-authored workspace workflows (`authorKind: 'user'`, `runAsBotId: null`, no triggering bot) owner-exempt, enforce bot rules on bot-authored or `runAsBotId`-bound workflows (failing closed when a bot-authored workflow has no resolved bot), and enforce the effective template intersection (`actorBotId ∩ runAsBotId`) when a root bot invokes a direct sub-bot's workflow.
- **FR-6** — Revoking effective assignment (disabling `assignToAllBots`, adding an explicit `exclude`, or clearing an explicit `include`) must immediately prevent new launches and lifecycle/watch/cleanup actions for affected bots and immediately cancel active `cli_agent_watches` on sessions under that `(botId, templateId)` with zero future wakes (`cancel_cli_agent_watch` remains idempotent; re-enabling assignment does not resurrect cancelled watches). Deleting a template must be blocked while `assignToAllBots` is enabled or any explicit `include` exists unless the owner explicitly confirms unassign-and-delete, retaining historical revisions and session records intact.
- **FR-7** — Launch and resume must atomically preflight DB health, harness availability, capabilities, model/effort, managed skills (including attachments/scripts and duplicate-name checks), and profile MCP servers (rejecting missing, disabled, missing/invalid-secret, OAuth, Pi `!command`, and unsupported-transport servers) before creating worktrees, spawning PTYs, or recording sessions, leaving zero partial artifacts on failure. Persisted launch snapshots must record immutable redacted provenance (template ID/name, revision ID/number, effective config hash, model, effort, prompt SHA-256 hash/bytes, skill IDs/names/fingerprints, MCP server names) without prompt/skill bodies or MCP credentials.
- **FR-8** — Resuming a templated session must reproduce its frozen template revision (model, effort, prompt addition, skills, MCP servers) across edits, renames, and template deletions, and pass frozen model/effort and composed per-harness config on resume. Owner resume of a bot-launched templated session must preserve original `origin: 'bot'`, `launchedByBotId`, template provenance, and frozen revision.
- **FR-9** — System-prompt additions, materialized managed skills (with attachments and scripts), and strictly isolated MCP configs must be materialized strictly under `<profileDataDir>/cli-agent-runtime/sessions/<cliAgentId>/` (`0700` dirs, `0600` config/prompt files, `0700` scripts on POSIX), never in system temp dirs, repository worktrees, or global user config; cleaned up on session end/disposal/failure, recreated on resume, and swept on startup for orphaned ended/crashed sessions.
- **FR-10** — Skill Library delete-impact dialogs and profile MCP delete/disable/incompatible-update confirmation flows must warn owners with the names of affected CLI Agent Templates. Desktop owner Create/Edit Bot and Edit Sub-bot dialogs must expose tri-state Inherit/Include/Exclude controls; CLI session details must display safe template provenance; Remote Web must display assigned templates read-only without authoring controls.

## Technical requirements

- **TR-1** — Persist `cli_agent_templates`, immutable `cli_agent_template_revisions`, and `bot_cli_agent_templates` (`mode IN ('include', 'exclude')`) in `opengit.sqlite` via forward-only non-destructive migration v14 (no `bots.sqlite` migration, no cross-DB foreign keys), wire `onBotDeleted(botId)` override cleanup, and fail closed when `opengit.sqlite` is degraded (or when `bots.sqlite` is degraded for skill-bearing templates).
- **TR-2** — Maintain shared pure validators, normalizers, capability definitions, tri-state effective assignment evaluation, OAuth/`!command` compatibility checks, and deterministic ID-before-name selector resolution reused across UI, IPC, Remote Web sanitization, and bot tools.
- **TR-3** — Enforce trusted caller identity (`owner` vs `bot` with optional `actorBotId`) inside the shared main-process runtime and watch services so Desktop IPC, Pi-backed bots, CLI-backed bots via the local MCP bridge, and durable workflows share identical authorization, schema, and secret redaction.
- **TR-4** — Resolve MCP `${secret:NAME}` placeholders strictly in memory to literal values for generated `0600` per-session MCP files without placing secrets in process `argv`, logs, snapshots, transcripts, or tool output, and compose per-harness config cleanly (OpenCode unified `OPENCODE_CONFIG_CONTENT` on launch and resume, Claude `--settings` + `--mcp-config` + `--strict-mcp-config`, Codex global flag placement before `resume`).
- **TR-5** — Register `list_cli_agent_templates` in category `'cli-agents'` (`scope: 'bot'`, `readOnlySafe: true`, `mutating: false`, `approval: 'none'`) and keep mutating CLI agent tools audited under `scope: 'bot'` with redacted template metadata only.
- **TR-6** — Automated unit, migration, integration, Electron E2E, and Remote Web tests must cover template CRUD/validation/revisions/delete-blockers, skill/MCP delete-impact warnings, tri-state `assignToAllBots`/include/exclude/new-bot inheritance, bot tool contract/override rejection/MCP bridge parity, trusted caller enforcement across all lifecycle methods/watches/revocation cancellation, workflow owner-exempt/fail-closed/`actorBotId ∩ runAsBotId` intersection rules, cross-session worktree cleanup refusal even with `force: true`, atomic preflight zero-side-effect failures, frozen snapshot & owner-resume provenance preservation, capability-gated prompt/skill/MCP injection and strict isolation, startup orphan sweep, CSP compliance, and migrated existing bot/workflow E2E suites.

## Constraints

### Functional constraints

- **C-1** — Template configurations, materialized session artifacts, and secret resolution remain strictly local to the active profile on the user's machine.
- **C-2** — Template launch/resume must never modify repository working-tree files or global user harness/MCP/skill configuration.

### Technical constraints

- **C-3** — Must run on Node 22+ and Electron across macOS, Linux, and Windows with no new runtime dependencies and forward-only `opengit.sqlite` migration v14.
- **C-4** — Desktop and Remote Web UIs must remain strictly compliant with `style-src 'self'` CSP (zero inline `style` attributes).

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1, FR-2, TR-1, TR-2 | Unit, migration (v13→v14), and E2E tests covering template CRUD, profile-unique normalized names, stable IDs, immutable revisions, tri-state `assignToAllBots`/inherit/include/exclude semantics, new-bot inheritance without explicit parent inheritance, `onBotDeleted` cleanup, degraded-DB fail-closed behavior, and rejection of bot assignment mutations on `create_bot`/`update_bot` |
| FR-3, FR-4, FR-5, FR-6, TR-3, TR-5 | Unit, MCP-bridge parity, and E2E tests verifying `list_cli_agent_templates` sanitized output, `list_cli_agents` guidance, raw/override rejection (`invalid_input`), deterministic ID-before-name selector resolution, trusted caller enforcement across `start`/`send`/`resume`/`stop`/`removeWorktree`/`watch`, immediate active-watch cancellation on revocation, workflow owner-exempt/fail-closed/`actorBotId ∩ runAsBotId` intersection enforcement, and cross-session worktree cleanup refusal even with `force: true` |
| FR-7, FR-8, FR-9, TR-4 | Unit, adapter, and integration tests verifying atomic preflight (zero worktrees/PTYs/DB rows/temp files on failure), frozen snapshot/resume semantics across template edit/rename/delete, owner resume preserving `origin: 'bot'`/`launchedByBotId`/revision, composed OpenCode/Claude/Codex/pi/Antigravity launch and resume commands, `0700`/`0600` profile session directories, strict MCP global exclusion, OAuth/`!command` rejection, secret redaction, cleanup on exit, and startup orphan sweep |
| FR-10, TR-6 | Desktop Electron E2E, Remote Web E2E, and unit tests verifying Preferences template editor capability gating/validation/delete-blocked flow, bot Create/Edit tri-state picker, Skill Library and MCP delete/disable/update template warnings, CLI Sessions provenance display, Remote Web read-only display, CSP compliance, and migrated existing bot/workflow E2E suites |
