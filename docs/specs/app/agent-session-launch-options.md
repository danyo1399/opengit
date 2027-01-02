---
status: implemented
tags: ["#app", "#agents", "#agent-session", "#ai", "#settings"]
created: 2027-01-01
updated: 2027-01-03
related: [docs/specs/app/cli-sessions-view.md, docs/specs/bots/cli-agent-templates.md, docs/specs/toolbar-agent-session-button.md]
---

# Per-session CLI agent model and reasoning options

## Context

The **Start an Agent Session** dialog lets a user choose a coding agent, prompt, branch, and worktree, but it does not expose the model or reasoning level for that launch. The main-process runtime already knows how to pass these values to known agents; direct dialog launches currently inherit only the configured default model and have no way to request a reasoning level.

## Goals

- Let users override the model and reasoning level for one CLI agent session without changing Preferences.
- Preserve the existing configured-default behavior for quick starts and other callers that do not specify an override.
- Keep harness-specific capabilities and launch-command construction in the existing shared agent adapters.

## Non-goals

- Changing the default model or reasoning preferences.
- Adding model catalog fetching or changing resume-session behavior.
- Allowing bot callers to override the model or reasoning configuration of an assigned CLI Agent Template.

## Functional requirements

- **FR-1** — For a known coding agent, the session creation dialog must show an optional **Model** field initialized from that agent's configured default. Leaving it blank must explicitly request the agent's own default for that launch.
- **FR-2** — For a known agent that supports reasoning configuration, the dialog must show a **Reasoning level** control: a selector with an agent-default option and the agent's supported levels for enum-validated harnesses, or a free-form single-line text input with suggested variant tokens for model-suffix harnesses (such as OpenCode). For OpenCode, leaving the reasoning input blank must preserve any `#variant` suffix embedded in the model field (including prefilled Preferences defaults), entering an explicit variant must replace any embedded `#variant`, and entering `default` (case-insensitive) must clear the variant overlay.
- **FR-3** — Changing the selected agent must reset the model and reasoning fields to the newly selected agent's defaults and must hide reasoning configuration when the new agent does not support it. Custom-command agents must not show these known-agent options.
- **FR-4** — Submitting the dialog must pass the chosen values to the managed launch, apply them to the agent command, and record them in the launch configuration snapshot. Omitting the values from other launch callers must continue to inherit the configured default model.
- **FR-5** — The main process must reject invalid model or reasoning overrides before creating a worktree or terminal, including unsupported reasoning levels, malformed OpenCode `#variant` selectors (leading/trailing/multiple `#`), invalid variant tokens (whitespace, control characters, `#`, or disallowed punctuation), a blank effective OpenCode model paired with a non-`default` variant, overrides for custom-command agents, and non-empty per-launch overrides on templated launches. Bot callers must continue to be unable to supply raw harness or launch-configuration overrides.
- **FR-6** — Existing custom-command, quick-start, worktree, and session-entry-point behavior must remain unchanged when no per-session override is supplied.

## Technical requirements

- **TR-1** — `StartCliAgentInput` must accept optional owner-supplied `model` and `reasoningEffort` values. The runtime must distinguish an explicitly blank model from an omitted model so blank means agent default while omission retains Preferences inheritance (and for OpenCode, resolves an inherited Preferences default model before enforcing that non-`default` variants require a base model and rejecting malformed saved defaults before any side effects). Template-provided configuration remains authoritative; non-empty owner-supplied overrides on templated launches are rejected rather than silently ignored. Model identifiers—and composed OpenCode `provider/model#variant` selectors—are limited to 200 characters and validated by the same shared rules in the dialog and runtime.
- **TR-2** — Launch values must use the existing harness command builders and frozen launch-configuration capture; no database schema change or new persistence format is required. For OpenCode, a single shared selector/config helper must emit root base `model` and `agents.build.model` (`provider/model#variant`) in `OPENCODE_CONFIG_CONTENT` on launch and resume when an effective variant applies (alongside `plugins`, `instructions`, and `skills.paths`), while keeping compact model-only config (omitting `agents`) when no variant applies and recording normalized base `model` and `reasoningEffort` without duplicating `#variant` in launch snapshots.
- **TR-3** — Unit tests must cover override inheritance, validation, command construction, and launch snapshots; Electron coverage must verify the dialog controls, agent switching, and a launched agent receiving the selected values.

## Constraints

### Functional constraints

- **C-1** — Per-session overrides must work locally and offline without requiring an account or network access.
- **C-2** — Bot callers must not be able to bypass assigned-template authorization through the new owner-facing options.

### Technical constraints

- **C-3** — Must use the existing Electron, Node, shared-agent command builders, and cross-platform shell quoting without new dependencies.
- **C-4** — Existing saved sessions and launch-configuration records must remain readable without migration.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Electron test verifying the model field and configured default; runtime unit test verifying explicit blank behavior |
| FR-2 | Electron test verifying reasoning options for a supported agent |
| FR-3 | Electron test switching between agents with different capabilities and checking reset/hidden fields |
| FR-4 | Runtime unit tests and Electron launch test verifying command arguments and frozen configuration |
| FR-5 | Runtime unit tests verifying invalid-input rejection before side effects and existing bot-override rejection |
| FR-6 | Passing focused existing custom-command, worktree, branch, and dialog tests; runtime tests confirming omitted values retain Preferences inheritance |
| TR-1 | Runtime unit tests distinguishing omitted, blank, and supplied values, checking template precedence, and rejecting conflicting template overrides |
| TR-2 | Unit tests verifying existing command builders and launch snapshots without schema changes |
| TR-3 | Passing focused desktop unit tests and the Electron agent-session launch test |
