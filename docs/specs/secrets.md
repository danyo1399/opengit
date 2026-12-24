---
status: implemented
tags: ["#credentials", "#preferences", "#profiles", "#secrets", "#security"]
created: 2026-12-25
updated: 2026-12-25
related: [docs/specs/bots/bots.md, docs/specs/app/diagnostic-logging.md]
---

# Profile-level managed secrets store

## Context

Users configure integrations such as MCP servers that require API tokens or other sensitive credentials in environment variables or HTTP headers. Storing those credentials directly inside configuration files leaves plaintext secrets on disk and risks exposing them to models, bots, transcripts, or diagnostic logs.

A profile-level managed secrets store lets users create and maintain named secrets per profile, reference them from configuration values using `${secret:NAME}` placeholders, and resolve them only in memory at consumption time without ever sending saved values back to the renderer, models, bots, or logs.

## Goals

- Provide a profile-scoped managed secrets store persisted in the active profile's data directory so separate profiles remain isolated.
- Encrypt secret values using the OS keychain when available, with a documented plaintext fallback and visible UI warning when the keychain is unavailable.
- Enforce immutable, validated secret names and write-only secret values that are never displayed or returned over IPC after save.
- Provide in-memory `${secret:NAME}` placeholder resolution and configuration reference lookup for consumers (starting with MCP server configurations in #98), leaving native `${VAR}` and `!command` syntax untouched.
- Expose a Preferences › Secrets management surface and a reusable secret-picker / missing-reference indicator primitive for configuration editors.

## Non-goals

- Migrating existing AI provider keys or GitHub, Jira, or Azure DevOps account tokens into this store.
- Exposing secret management or secret-reading tools to bots or models.
- Refusing to save secrets when OS keychain encryption is unavailable (plaintext fallback with warning matches existing credential storage behaviour).
- Renaming secrets in place in v1 (users delete and recreate to rename).
- Implementing MCP server management or bot MCP session wiring itself (tracked separately in #98).

## Functional requirements

- **FR-1** — Secrets must be scoped to the active profile so secrets created in one profile are neither visible nor resolvable from another profile.
- **FR-2** — Secret names must be non-empty, match `[A-Za-z0-9_-]+`, preserve case (case-sensitive lookups and references), and reject duplicates case-insensitively.
- **FR-3** — Secret names must be immutable after creation; users must be able to create a secret (name, value, optional description), replace its value, update its description without changing its value, and delete it.
- **FR-4** — Secret values must be write-only after save: neither the UI nor any IPC response may display, pre-fill, or return a previously stored secret value.
- **FR-5** — Preferences must include a Secrets section listing every secret in the active profile with its name, description, last-updated time, encryption/storage status, masked value indicator, and usage/reference count, along with actions to add a secret, copy its `${secret:NAME}` placeholder, replace its value, edit its description, and delete it.
- **FR-6** — When OS keychain encryption is unavailable, saving a secret must still succeed using plaintext storage, and Preferences › Secrets must display a visible warning banner explaining that secrets are stored in plaintext. If keychain encryption becomes available later while any previously saved secret remains stored in plaintext, Preferences › Secrets must warn the user and indicate that replacing the value re-encrypts it.
- **FR-7** — Deleting a secret that is referenced by one or more configurations must be permitted after displaying a confirmation warning listing each affected consumer and location; consumers must then surface a missing-secret error rather than silently substituting an empty value.
- **FR-8** — Placeholder resolution must replace every `${secret:NAME}` occurrence in configuration strings (such as MCP server `env` and `headers` string values) in memory using exact case-sensitive name matching, while leaving native `${VAR}` and `!command` expressions untouched and never writing resolved values back to disk.
- **FR-9** — When placeholder resolution encounters a missing secret, an invalid `${secret:...}` reference, or an undecryptable secret, resolution must fail with an error identifying only the secret name or invalid reference and must never include any resolved secret value or raw surrounding payload in the error message or logs.
- **FR-10** — Secret values must never be exposed to bots, language models, chat transcripts, activity logs, or diagnostic logs.
- **FR-11** — Reusable configuration value editors that accept secret placeholders must be able to insert `${secret:NAME}` via a "Use secret…" picker and indicate when any referenced `${secret:NAME}` does not exist in the active profile's store.

## Technical requirements

- **TR-1** — Secrets must be persisted in `secrets.json` inside the active profile's data directory using atomic writes, a serialized write queue, and owner-only (`0600`) file permissions. Missing or malformed `secrets.json` files must fail safely to an empty store without crashing the application.
- **TR-2** — When OS keychain encryption is available, values must be encrypted before writing to disk and stored as base64 ciphertext alongside plain metadata (`name`, `description`, `createdAt`, `updatedAt`, `encrypted`). When encryption is unavailable, plaintext fallback must be explicitly flagged in the stored entry and exposed in metadata so the UI can warn accurately.
- **TR-3** — If a stored encrypted secret cannot be decrypted on read, the store must retain its metadata entry, flag it with a decrypt error so the user can replace its value, and fail placeholder resolution for that secret without leaking ciphertext or partial data.
- **TR-4** — The desktop IPC contract must expose metadata-only secret management methods (`list`, `set`, `replaceValue`, `updateDescription`, `delete`, `findReferences`) and a metadata-only change broadcast event (`secrets:changed`). Secret resolution APIs must remain main-process-only and must never be callable over IPC.
- **TR-5** — IPC calls that transmit secret values from the renderer (`secrets.set` and `secrets.replaceValue`) must never have their arguments logged to diagnostic logs, and activity log entries for secret operations must record only secret names, never values.
- **TR-6** — Reference lookup must support pluggable reference finders and scan profile MCP configuration (`agent-runtime/mcp.json` `env` and `headers` values) when present so consumers and delete warnings report real references.
- **TR-7** — Placeholder substitution must treat secret values as literal text (preserving `$` replacement sequences such as `$&`, `$$`, or `$1` verbatim) and must validate all referenced secrets before substituting so partial resolution cannot leak into errors.
- **TR-8** — Unit tests must cover encryption round-trip, plaintext fallback and warning flags, decrypt failure handling, name validation and case-insensitive duplicate rejection, immutable name / replace-value / description-update / delete semantics, placeholder resolution (including `$`-containing values, Pi-native `${VAR}` / `!command` preservation, missing-secret errors with zero leakage, and in-memory MCP entry resolution without mutating disk configs), reference lookup, missing-reference detection, and IPC serialization never returning stored values. Electron E2E tests must cover Preferences › Secrets add/replace/edit-description/delete flows, DOM and log non-exposure of saved values, mocked keychain-unavailable plaintext warning banner, delete reference warning with referencing MCP config, restart persistence, and profile isolation.

## Constraints

### Functional constraints

- **C-1** — Managing secrets and resolving placeholders must work completely offline with no network access or external account.
- **C-2** — Secret data must remain solely on the user's machine inside the active profile's data directory and must never be written into any repository working tree.

### Technical constraints

- **C-3** — Must run on Node 22+ and Electron across macOS, Linux, and Windows using Electron's built-in `safeStorage` with no new runtime dependencies.
- **C-4** — Must not modify or migrate existing storage formats for AI provider keys or GitHub, Jira, or Azure DevOps account tokens.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Unit test (separate storage directories) and Electron E2E test (secret in default profile is absent in another profile and persists across restart) |
| FR-2 | Unit test (character-set validation, empty rejection, case-sensitive lookup, case-insensitive duplicate rejection) and Electron E2E test (duplicate rejection in UI) |
| FR-3 | Unit test (`set`, `replaceValue`, `updateDescription`, `delete` preserving timestamps/immutability) and Electron E2E test (create, replace value, edit description, delete in Preferences › Secrets) |
| FR-4 | Unit test (IPC responses and broadcast payloads contain zero secret values) and Electron E2E test (saved value absent from DOM, IPC list response, and diagnostic logs) |
| FR-5 | Electron E2E test (Preferences › Secrets lists metadata, masked indicator, updated time, reference count, placeholder copy, and CRUD controls) |
| FR-6 | Unit test (plaintext fallback flag and re-encryption on `replaceValue`) and Electron E2E test (mocked unavailable keychain displays plaintext warning banner and plaintext indicator) |
| FR-7 | Unit test (reference lookup and deletion of referenced secret causing missing-secret error) and Electron E2E test (deleting secret referenced by MCP config displays warning listing affected server and field) |
| FR-8 | Unit test (placeholder substitution in strings and MCP `env`/`headers`, preserving `${VAR}` and `!command`, leaving on-disk config unmodified, and delivering resolved values to a child process / HTTP consumer) |
| FR-9 | Unit test (missing secret, invalid syntax, and decrypt error messages omit resolved values and surrounding payloads) |
| FR-10 | Unit test (RPC/activity log scrubbing and absence of bot secret-reading tools) and Electron E2E test (saved secret value absent from diagnostic log files on disk) |
| FR-11 | Unit test (missing-reference helper and picker insertion helper) |
| TR-1 | Unit test (atomic persistence, `0600` mode on POSIX, missing/corrupt JSON recovery) |
| TR-2 | Unit test (`secrets.json` ciphertext vs plaintext format and warning flags) |
| TR-3 | Unit test (decrypt failure retains metadata with `decryptError` and fails resolution safely) |
| TR-4 | Workspace typecheck and unit test verifying IPC surface omits values and resolution methods |
| TR-5 | Unit test (`rpc` unlogged methods and `activity` descriptions omit secret values) and Electron E2E test (log file scan) |
| TR-6 | Unit test (pluggable reference finders and `agent-runtime/mcp.json` scanning) and Electron E2E test (MCP config references surfaced in UI) |
| TR-7 | Unit test (`$` sequences preserved literally; multi-placeholder error with one valid and one missing secret leaks neither) |
| TR-8 | Passing workspace typecheck, unit test suite, Electron build, and Electron E2E test suite |
