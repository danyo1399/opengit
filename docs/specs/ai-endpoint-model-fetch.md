---
status: implemented
tags: ["#ai", "#providers", "#preferences", "#ux"]
created: 2026-12-16
updated: 2026-12-16
---

# Fetch model IDs from an AI endpoint

## Context

Connecting a custom AI endpoint (OpenAI-compatible or Anthropic Messages) in Preferences › AI requires entering model IDs by hand. Model IDs are easy to misremember and differ between servers, local runtimes, and gateways, so users either guess or look them up outside the app.

Nearly every endpoint that speaks one of the supported wire formats exposes its model list over a conventional HTTP endpoint: `GET {baseUrl}/models` for the OpenAI-compatible forms and `GET {baseUrl}/v1/models` for the Anthropic form. The app can ask the endpoint directly instead of making the user remember an ID.

## Goals

- Let a user add a custom endpoint without knowing any of its model IDs.
- Offer a one-click **Fetch models** action on a configured custom endpoint that lists the models the endpoint serves and lets the user pick which to add.
- Never add fetched models automatically: gateways can list hundreds of models while a user typically wants only a handful, so nothing is added — and nothing is pre-selected — without the user choosing it.
- Use the endpoint's own credentials (the configured API key and custom headers) for the listing request, in the form its wire protocol uses.
- Report clearly what happened: how many models were added, that everything was already added, that the endpoint listed nothing, or what went wrong.

## Non-goals

- Auto-refreshing the model list in the background or on a schedule.
- Fetching richer model metadata (context window, pricing, capabilities) — the listing endpoint does not standardly provide it, and users can still edit each model row.
- Fetching models for built-in catalog providers, whose models already ship with the app's bundled catalog.
- Remembering the picker's selection or filter between fetches.

## Functional requirements

- **FR-1** — The add-custom-endpoint dialog's Model ID field is optional. An endpoint added without a model ID is saved with no models, and the provider card reports that at least one model is needed until one is added or fetched.
- **FR-2** — A custom endpoint with a base URL shows a **Fetch models** button beside **Add model** in its card. The button is disabled while a fetch is in flight.
- **FR-3** — Fetching performs `GET {baseUrl}/models` for the OpenAI-compatible protocols and `GET {baseUrl}/v1/models` for the Anthropic Messages protocol; a base URL that already ends in `/v1` is not versioned twice.
- **FR-4** — The request authenticates as the endpoint's wire protocol dictates: `Authorization: Bearer <key>` for the OpenAI-compatible forms, `x-api-key` plus an `anthropic-version` header for the Anthropic form; the provider's custom headers are sent along. Header merging is case-insensitive and never duplicates a header: a custom header of the same name replaces the derived one. Requests carry a bounded timeout.
- **FR-5** — Models are read from the response's `data` array by `id` (with `display_name` or `name` as an optional display name). Entries without a usable id are dropped and duplicate ids are kept once.
- **FR-6** — When the fetch finds models the provider does not have yet, a picker dialog lists them — none pre-selected — with a filter box that narrows the list by id or display name, so endpoints serving hundreds of models stay usable. "Add selected" requires at least one selection; cancelling adds nothing.
- **FR-7** — The selected models are added to the provider's model list without displacing models already added. A fetched model defaults to accepting images.
- **FR-8** — After a fetch, the card states the outcome: "Added N model(s).", "All N listed model(s) are already added.", "The endpoint listed no models.", or the failure reason (endpoint unreachable, non-2xx answer, non-JSON answer, missing base URL).

## Design

- The main-process `AiApi` gains `fetchModels(provider)`, implemented as a plain HTTP request in `apps/desktop/src/main/ai.ts` (no model call, no runtime involvement). `modelsEndpointUrl` and `parseFetchedModel` are exported for unit testing.
- The renderer's provider card opens the picker (a filter input plus one checkbox per not-yet-added model, built from the dialog form's existing field system) and merges the chosen models into the saved provider configuration; nothing about the pi backend changes, since fetched models become ordinary custom models.
- The merge reads the latest settings at both decision points (fetch resolution and picker submit) and matches the provider by id, not by its stale render-time snapshot or array index: edits made while the request or picker was open survive, and a provider removed mid-fetch is reported instead of written back at another provider's index.

## Tests

- `apps/desktop/tests/ai.unit.ts` — "fetching the model list from an endpoint": OpenAI listing with bearer auth and custom headers, Anthropic listing with its auth headers, base-URL versioning, de-duplication and malformed entries, error reporting for a failed listing and an unreachable endpoint.
- `apps/desktop/tests/ai.e2e.ts` — adding an endpoint with no model ID, fetching its models from the stand-in endpoint, the picker refusing an empty selection and then adding the chosen model, and selecting it as the default. The stand-in server (`apps/desktop/tests/harness.ts`) now also serves `GET …/models`.