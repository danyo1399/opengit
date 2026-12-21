---
status: implemented
tags: ["#ai", "#agent-chat", "#bots", "#preferences", "#providers", "#settings"]
created: 2026-12-21
updated: 2026-12-21
related: [docs/specs/agent-chat-reasoning-effort.md, docs/specs/ai-endpoint-model-fetch.md, docs/specs/bots/bots.md]
---

# Per-custom-model extended reasoning effort levels

## Context

Built-in AI catalog models inherit their supported reasoning effort levels (including `xhigh` / "Extra high" and `max` / "Max") from the bundled model catalog metadata. Custom models — both models defined on custom endpoints and user-added custom models under built-in providers — only recorded whether reasoning was enabled (`true` or `false`), with no way to opt into `xhigh` or `max`. As a result, custom models were unconditionally capped at `off` through `high` in the UI and clamped to `high` on the wire, and custom Anthropic Messages endpoints never switched from budget-based thinking to adaptive thinking with explicit effort output.

This spec adds explicit per-custom-model opt-in settings for `xhigh` and `max` reasoning effort so users can enable them on models whose endpoints support them while keeping existing custom models and strict endpoints unchanged.

## Goals

- Let users independently opt into `xhigh` ("Extra high") and `max` ("Max") reasoning effort per custom model in Preferences › AI.
- Surface opted-in extended levels in Agent chat and Bots selectors and transmit them without clamping on `openai-completions`, `openai-responses`, and `anthropic-messages` custom endpoints.
- Preserve existing backwards-compatible behavior (`off`..`high`, and budget-based thinking on `anthropic-messages`) for custom models that only enable reasoning without opting into `xhigh` or `max`.
- Keep built-in catalog models governed by their bundled catalog metadata.
- Refresh open Agent chat and Bots sessions live when custom model reasoning capabilities change, and upgrade stale session metadata on reopen.

## Non-goals

- Globally enabling `xhigh` or `max` on all custom reasoning models.
- Modifying reasoning capabilities of built-in catalog models.
- Configuring reasoning effort flags for external terminal-launched CLI coding agents.
- Auto-detecting extended reasoning effort support from endpoint model-listing calls.

## Functional requirements

- **FR-1** — When reasoning is enabled on a custom model in Preferences › AI (either on a custom endpoint or added under a built-in provider), the model row must display independent opt-in toggles for **Extra high** (`xhigh`) and **Max** (`max`).
- **FR-2** — When reasoning is disabled on a custom model, the **Extra high** and **Max** toggles must be hidden, and any previously saved custom reasoning levels for that model must be cleared.
- **FR-3** — When a custom model has reasoning enabled with no extended levels opted in, its supported reasoning levels must remain `off`, `minimal`, `low`, `medium`, and `high`, and requests sent to `anthropic-messages` endpoints must remain budget-based.
- **FR-4** — When a custom model opts into `xhigh` and/or `max`, both Agent chat and Bots reasoning effort selectors must list **Reasoning: Extra high** and/or **Reasoning: Max** respectively.
- **FR-5** — When a request uses a custom model with `xhigh` or `max` opted in, the backend must transmit the requested level without clamping it to `high`:
  - `openai-completions` must transmit `reasoning_effort`.
  - `openai-responses` must transmit `reasoning.effort`.
  - `anthropic-messages` must enable adaptive thinking and transmit `output_config.effort`.
- **FR-6** — When a request asks for `xhigh` or `max` on a custom model that has not opted into that level, the backend must clamp the transmitted effort to the closest supported level (e.g., `high`, or `xhigh` when `max` is requested on an `xhigh`-only model).
- **FR-7** — Switching between a custom model with extended effort enabled and a model with fewer supported levels (or disabling extended effort in Preferences › AI) must clamp the runtime reasoning effort and selector display without overwriting the stored profile Agent chat reasoning effort or per-bot reasoning effort; switching back or re-enabling must restore the saved level.
- **FR-8** — Changing a custom model's extended reasoning toggles in Preferences › AI must refresh open Agent chat and Bots selectors and active idle sessions without requiring an application restart.
- **FR-9** — Reopening a persisted Agent chat session whose stored model metadata predates enabling `xhigh` or `max` must reflect the model's current live capabilities instead of the stale snapshot.

## Technical requirements

- **TR-1** — The custom model configuration schema must accept an optional ordered list of reasoning effort levels (`reasoningLevels`). Normalization must validate each entry against the known reasoning effort enum, deduplicate entries, sort them in canonical effort order (`off` → `max`), and omit the field when reasoning is not `true`, when empty/invalid, or when identical to the default `off`..`high` set.
- **TR-2** — Settings updates applied through runtime merging must sanitize custom model `reasoningLevels` without dropping in-progress empty-ID draft model rows during keystroke-by-keystroke editing in Preferences › AI.
- **TR-3** — When registering a custom model (on a custom endpoint or added under a built-in provider) with the AI runtime, the backend must synthesize a `thinkingLevelMap` only when reasoning is `true` and non-default levels are configured: opted-in `xhigh`/`max` entries map to themselves, and excluded `off`..`high` entries map to `null`. When a custom model uses the `anthropic-messages` protocol and enables `xhigh` or `max`, adaptive thinking must be forced for that model so effort levels are sent via `output_config.effort`; otherwise adaptive thinking must not be forced so budget-based thinking remains unchanged.
- **TR-4** — Built-in catalog model registration must remain unchanged so catalog-defined reasoning maps and compatibility flags are preserved even when a built-in provider has custom overrides or additional custom models.
- **TR-5** — Unit tests must cover `reasoningLevels` normalization and `thinkingLevelMap` synthesis (including backwards compatibility, deduplication, canonical ordering, independent `xhigh`/`max`, and custom subsets), mock-HTTP wire assertions for `openai-completions`, `openai-responses`, and `anthropic-messages` (both adaptive and budget-based), runtime clamping preservation, live settings refresh, and stale session metadata hydration for Agent chat and Bots. Electron E2E tests must cover Preferences › AI toggling and clearing (on both custom endpoints and custom models under built-in providers), restart persistence, Agent chat and Bots selector visibility, wire transmission of `xhigh`/`max`, and runtime clamping without overwriting saved preferences.

## Constraints

### Functional constraints

- **C-1** — Configuring and persisting per-custom-model reasoning levels must work completely offline without network access.
- **C-2** — Custom model reasoning level settings must remain local to the active profile on the user's machine.

### Technical constraints

- **C-3** — Must use the existing profile settings persistence and AI runtime integration across macOS, Linux, and Windows without introducing native dependencies.
- **C-4** — Existing profile settings files containing custom models with only `reasoning: true` must load and behave identically without migration errors.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Electron E2E test checking Reasoning on both a custom endpoint model and a custom model under a built-in provider reveals independent Extra high and Max toggles |
| FR-2 | Unit tests and Electron E2E test verifying unchecking Reasoning hides the extended toggles and clears saved `reasoningLevels` |
| FR-3 | Unit tests verifying reasoning-only custom models expose `off`..`high`, clamp `xhigh`/`max` to `high`, and keep budget-based thinking on `anthropic-messages` |
| FR-4 | Electron E2E test verifying both Agent chat and Bots selectors list Extra high and Max after enabling and restarting |
| FR-5 | Mock-HTTP unit tests verifying `openai-completions` sends `reasoning_effort`, `openai-responses` sends `reasoning.effort`, and `anthropic-messages` sends adaptive thinking with `output_config.effort` (plus Electron E2E test verifying `xhigh` and `max` on the wire in Agent chat) |
| FR-6 | Mock-HTTP unit tests verifying `xhigh`-only clamps `max` to `xhigh` and reasoning-only clamps `xhigh`/`max` to `high` |
| FR-7 | Unit tests and Electron E2E test switching between extended and high-capped models (and disabling via settings sync), confirming runtime clamping preserves stored Agent chat and per-bot reasoning preferences |
| FR-8 | Unit tests verifying live settings sync updates open Agent chat and Bots sessions and selectors without restart |
| FR-9 | Unit test reopening a session whose persisted metadata lacked `xhigh`/`max` and verifying it exposes the live model's updated levels |
| TR-1 | Unit tests verifying validation, deduplication, canonical ordering, and omission for disabled, empty, invalid, and default-set cases |
| TR-2 | Unit test verifying settings merging sanitizes `reasoningLevels` while preserving empty-ID draft model rows |
| TR-3 | Unit tests verifying synthesized `thinkingLevelMap` entries and conditional adaptive thinking on `anthropic-messages` |
| TR-4 | Unit test verifying built-in catalog models preserve their bundled `thinkingLevelMap` alongside user-added custom models |
| TR-5 | Passing workspace typecheck, affected desktop unit tests, and Electron E2E tests |
