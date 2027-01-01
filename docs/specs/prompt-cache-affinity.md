---
status: complete
tags: ["#ai", "#providers", "#preferences", "#settings", "#bots", "#profiles"]
created: 2027-01-02
updated: 2027-01-02
related: [docs/specs/bots/ai-request-inspector.md, docs/specs/pi-model-catalog-refresh.md, docs/specs/ai-endpoint-model-fetch.md]
---

# Prompt-cache session affinity, compatibility fallback, and learned suppression

## Context

OpenAI-compatible inference gateways, routers, and proxy servers rely on session-affinity metadata (`prompt_cache_key` in the request body and session-routing HTTP headers such as `session_id`, `session-id`, `x-session-affinity`, `x-client-request-id`, or `x-session-id`) to route multi-turn session requests to the same replica or KV-cache slot and maximize prompt-cache hit rates. However, OpenAI-compatible proxies do not all accept the same fields or headers, and strict proxies may reject unknown affinity fields or headers with HTTP 400 or 422.

This spec defines per-provider prompt-cache affinity configuration (`auto`, `openai`, `openrouter`, `off`), capability-driven Preferences › AI UI gating, per-protocol compatibility merging, genuine `off` suppression for both OpenAI Chat Completions and OpenAI Responses APIs, omission for compaction and sessionless completions, strict single-retry affinity fallback on HTTP 400/422 rejections, bounded profile-scoped learned suppression persistence with configuration invalidation, and AI Request Inspector visibility (see [issue #244](https://github.com/danyo1399/opengit/issues/244)).

## Goals

- Allow each OpenAI-compatible AI provider (built-in or custom) to configure a prompt-cache affinity mode (`auto`, `openai`, `openrouter`, or `off`, defaulting to `auto`).
- Gate the Preferences › AI control by backend-reported catalog capability and custom wire protocol rather than hardcoded built-in provider IDs.
- Preserve built-in provider compatibility defaults in `auto` mode, enable affinity automatically for custom OpenAI-compatible endpoints in `auto` mode, merge explicit modes non-clobberingly per model API, and never attach OpenAI affinity compatibility keys to native Anthropic, Google/Gemini, Bedrock, or Mistral models.
- Genuinely suppress both `prompt_cache_key` and session-affinity headers when configured `off` (including on `openai-responses`), and omit affinity metadata on compaction requests and sessionless one-shot completions.
- Recover automatically when an endpoint rejects affinity metadata with HTTP 400/422 before any output is emitted by retrying once without affinity and persisting learned suppression per `(providerId, baseUrl, api, modelId)`.
- Surface affinity dispatch, suppression, and fallback status in the AI Request Inspector and exported JSON while preserving redaction, containment, CSP compliance, and legacy-row compatibility.

## Non-goals

- Adding OpenAI affinity compatibility keys to non-OpenAI native protocols (Anthropic Messages, Google Generative AI / Vertex, AWS Bedrock, Mistral Conversations).
- Retrying authentication, rate-limit, server, timeout, abort, unrelated 400/422, or mid-stream/post-output errors under affinity fallback.
- Persisting learned affinity suppression inside `bots.sqlite`.

## Functional requirements

- **FR-1** — Provider configuration must support an optional `promptCacheAffinity` setting accepting `'auto' | 'openai' | 'openrouter' | 'off'`, defaulting to `'auto'` when omitted or invalid and persisting cleanly across restarts.
- **FR-2** — Built-in catalog listings must expose a `supportsPromptCacheAffinity` boolean capability derived from whether the provider has models using supported OpenAI-compatible APIs (`openai-completions` or `openai-responses`). Preferences › AI must display the **Prompt-cache affinity** control for built-in providers solely from that capability and for custom providers solely when the selected protocol is `openai-completions` or `openai-responses`.
- **FR-3** — Affinity compatibility must be merged per model API without clobbering existing model compatibility settings:
  - In `auto` mode, built-in providers must preserve their curated catalog defaults while custom `openai-completions` and `openai-responses` providers must enable `prompt_cache_key` and session-affinity headers (using OpenRouter format for OpenRouter URLs and OpenAI format otherwise).
  - Explicit `openai` and `openrouter` modes must enable `prompt_cache_key` and the corresponding session-affinity header format on `openai-completions` and `openai-responses` models without adding unsupported `openai-completions`-only keys to `openai-responses` models.
  - Native Anthropic, Google/Gemini, Bedrock, and Mistral models must never receive OpenAI affinity compatibility keys regardless of provider setting.
- **FR-4** — When configured `off`, `openai-completions` requests must disable both `prompt_cache_key` and session-affinity headers, and `openai-responses` requests must suppress both `prompt_cache_key` and session-affinity headers (`session-id`, `x-client-request-id`, `x-session-id`, `session_id`, `x-session-affinity`) while preserving non-affinity custom headers.
- **FR-5** — Compaction summarization calls and one-shot completions without a session must omit prompt-cache affinity body keys and session-affinity headers.
- **FR-6** — When affinity metadata was sent on a session request, zero stream output and zero output tokens have been emitted, the request has not been aborted or timed out, and the provider rejects the request with HTTP 400 or 422 whose error message explicitly references an affinity field or header (`prompt_cache_key`, `session_id`, `session-id`, `x-session-affinity`, `x-client-request-id`, or `x-session-id`), the backend must retry the request **exactly once** without affinity metadata.
- **FR-7** — Affinity fallback must never retry on HTTP 401, 403, 404, 429, or 5xx responses, network failures, timeouts, aborts, post-stream/post-output errors, unrelated HTTP 400/422 errors, or requests where affinity metadata was not sent.
- **FR-8** — When strict affinity fallback triggers, the backend must persist a learned suppression entry keyed canonically by `(providerId, baseUrl, api, modelId)` inside the active profile's agent runtime directory so subsequent requests for that target skip affinity automatically without repeating the rejected attempt, including across restarts.
- **FR-9** — Learned suppression entries must be invalidated automatically when a provider's `baseUrl`, `api`, or explicit `promptCacheAffinity` setting changes, or when the provider is removed.
- **FR-10** — Full-capture bot exchanges must record sanitized affinity status (dispatched, omitted, disabled, learned-suppressed, fallback retry succeeded/failed, or unsupported) and surface it in the AI Request Inspector and Copy/Download JSON without leaking secrets or changing legacy-row behavior (see [ai-request-inspector.md](bots/ai-request-inspector.md)).

## Technical requirements

- **TR-1** — Learned suppression must be persisted in `<agentDir>/affinity-suppression.json` (never in `bots.sqlite` and never in `~/.pi/agent`) using serialized atomic writes (temp file plus rename), canonicalized base URLs (lowercase scheme/host, default port stripped, trailing slashes removed), bounded LRU capacity (default maximum 200 entries), and graceful degradation to an empty set if missing or malformed.
- **TR-2** — Stream wrapping for affinity fallback must be pull-aware so consumer iteration exerts 1-to-1 backpressure, must resolve `.result()` without deadlock both during `for await` terminal handling and when `.result()` is awaited directly, and must clean up inner iterators on early termination or abort without starting a second attempt after abort.
- **TR-3** — Affinity diagnostics persisted for full-capture bot exchanges must be validated against closed enums and allowlists (status, mode, format, reason, matched affinity token, HTTP 400/422 status, allowlisted affinity header names only), stored only within lazy-detail HTTP diagnostics, and excluded from exchange summaries, activity entries, metrics tables, and diagnostic logs.
- **TR-4** — Inspector rendering of affinity status must preserve Phase 1 redaction, drawer containment, legacy/unavailable states, and zero inline styles (zero CSP violations).
- **TR-5** — Automated unit, settings, renderer/UI, stream race/abort/backpressure, persistence/invalidation, and Electron E2E tests against local stand-in HTTP servers must verify all requirements above without depending on external network endpoints or credential files.

## Constraints

### Functional constraints

- **C-1** — Learned suppression and affinity diagnostics must remain strictly local to the active profile directory and must never be transmitted over the network.
- **C-2** — Idle cache-warming requests must remain isolated from bot exchange capture and affinity fallback mutations.

### Technical constraints

- **C-3** — Learned suppression must not introduce any schema changes or tables in `bots.sqlite`.
- **C-4** — Preferences UI must not hardcode built-in provider IDs to decide prompt-cache affinity visibility.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Settings unit tests verify validation, default `'auto'`, normalization, and merge preservation of `promptCacheAffinity` across built-in and custom providers. |
| FR-2, C-4 | Backend catalog unit tests verify `supportsPromptCacheAffinity` across OpenAI-compatible and non-OpenAI built-in providers; UI unit and Electron E2E tests verify Preferences gates visibility purely via `supportsPromptCacheAffinity` and custom protocol. |
| FR-3, FR-4, FR-5 | Unit and HTTP integration tests verify non-clobbering per-`model.api` compat merging, exclusion of native Anthropic/Google/Bedrock/Mistral models, genuine suppression of body and header affinity on `openai-completions` and `openai-responses` when `off`, and omission on compaction and one-shot `complete()`. |
| FR-6, FR-7, TR-2 | Unit, HTTP integration, and stream race/abort/backpressure tests verify exact-once retry on 400/422 affinity rejections, zero retry on 401/403/404/429/5xx/timeout/abort/post-stream/unrelated 400s, pull-driven backpressure, and deadlock-free `.result()` handling. |
| FR-8, FR-9, TR-1, C-1, C-3 | Persistence unit tests and Electron E2E verify `<agentDir>/affinity-suppression.json` atomic persistence, canonical keying, bounded LRU eviction, cross-restart auto-suppression, and invalidation when `baseUrl`, `api`, or explicit `promptCacheAffinity` changes without touching `bots.sqlite`. |
| FR-10, TR-3, TR-4, TR-5, C-2 | Unit, UI, and Electron E2E tests verify Inspector rendering, Copy/Download JSON inclusion, closed-allowlist sanitization, header/affinity-free summaries, legacy-row preservation, and zero CSP violations. |
