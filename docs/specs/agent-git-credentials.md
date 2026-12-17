---
status: implemented
tags: ["#agents", "#agent-chat", "#git", "#remote", "#credentials"]
created: 2026-12-18
updated: 2026-12-18
---

# In-app Git credentials for agent chat and CLI agents

## Context

opengit supplies HTTPS Git credentials from accounts signed in to Preferences (such as GitHub and Azure DevOps) to its own Git commands through per-process `GIT_CONFIG_*` environment variables and an inline credential helper. Because these variables are never written to the user's `.gitconfig` or OS keychain, machine-wide Git configuration remains untouched.

Previously, app-spawned agent paths — built-in terminal sessions (including CLI agents launched inside them) and the in-app agent chat's shell tool subprocesses — inherited the Electron main process environment rather than the core Git engine's environment defaults. When a user was signed in to opengit with an account that had repository access while having different or no global Git credentials configured on the machine, Git commands run by agents failed with authentication errors (tracked in [issue #45](https://github.com/danyo1399/opengit/issues/45)).

## Goals

- Provide built-in terminal sessions (and CLI agents running inside them) and in-app agent chat subprocesses with the same HTTPS Git credential grants that opengit's own Git commands receive.
- Keep host scoping and fallback behavior identical to opengit's Git engine: matching hosts use the signed-in account, and unmatched hosts fall through to the user's own Git credential helpers.
- Reflect sign-in, sign-out, token refresh, and credential withdrawal immediately in the main process environment and for newly spawned processes.
- Keep the user's `.gitconfig`, OS keychain, external shell environment, and other opengit profiles free of injected credentials.

## Non-goals

- SSH remotes (such as `git@host:...`), which depend on the user's SSH agent and keys.
- Live-updating the environment of already-running built-in terminal shells or CLI agents already executing inside them (for example via an IPC credential helper queried on demand).
- Authenticating standalone hosting CLIs (such as `gh`) beyond HTTPS Git operations handled through Git's credential configuration.
- Modifying the user's `.gitconfig`, OS keychain, or shell startup files.

## Functional requirements

- **FR-1** — When one or more accounts are signed in to opengit with active HTTPS Git credential grants, newly opened built-in terminal sessions (and CLI agents started inside them) must receive those credentials so HTTPS `git` operations targeting a matching host authenticate with the signed-in account even when machine-wide Git credentials differ or are absent.
- **FR-2** — When one or more accounts are signed in to opengit with active HTTPS Git credential grants, shell and Git tool subprocesses run by the in-app agent chat must receive those credentials so HTTPS `git` operations targeting a matching host authenticate with the signed-in account even when machine-wide Git credentials differ or are absent.
- **FR-3** — For HTTPS hosts (or path-scoped URLs) without a matching signed-in account grant, `git` commands run in built-in terminals and agent chat must fall through to the user's own Git credential helpers.
- **FR-4** — When a user signs out of an account or a token is withdrawn, all credentials belonging to that account must stop being granted to newly spawned built-in terminals and subsequent agent chat tool subprocesses, while remaining active grants from other signed-in accounts continue to apply.
- **FR-5** — Adding, refreshing, withdrawing, or removing credentials across multiple providers must preserve pre-existing `GIT_CONFIG_*` entries inherited from the launching environment without duplicating or shifting opengit's injected entries across updates, and removing all grants must restore the pre-existing `GIT_CONFIG_COUNT` value (or leave it unset if it was originally absent).
- **FR-6** — Built-in terminal sessions opened before a sign-in, sign-out, token refresh, or withdrawal keep the environment they received at spawn time; users must open a new terminal session to pick up updated credentials.
- **FR-7** — Launching another opengit profile in a new window or switching to another profile must not carry the active profile's injected Git credential variables into the other profile's process.

## Technical requirements

- **TR-1** — The credential manager must retain the active set of credential environment variables (with defined string values only, returning an empty mapping when no grants are active) and expose a read-only copy so callers that construct child process environments can merge them without mutating internal state.
- **TR-2** — Whenever credential grants are applied against the main process environment (on startup, sign-in, sign-out, token refresh, or token withdrawal), the main process environment must be updated in place: active entries must be written and removed entries must be deleted (or restored to their pre-injection values), never assigned the literal string `"undefined"`.
- **TR-3** — Recomputing credential configuration entries after prior injections must evaluate against the pre-injection baseline rather than already-mirrored entries so repeated updates do not accumulate stale `GIT_CONFIG_KEY_*` / `GIT_CONFIG_VALUE_*` indices.
- **TR-4** — Built-in terminal spawn environment construction must merge the active credential variables and any agent-status variables over the main process environment, and must omit keys whose value is `undefined` so the PTY backend never serializes unset variables as `"undefined"`.
- **TR-5** — The in-app agent chat's shell execution layer must inherit the current main process environment on each tool execution without scrubbing `GIT_CONFIG_*` or opengit credential variables.
- **TR-6** — Injected tokens for basic-auth grants must travel in environment variables read by the inline helper rather than appearing literally on the helper command line, matching existing Git credential injection security invariants.
- **TR-7** — Automated unit tests must cover active credential accessor behavior, main-process environment mirroring (sign-in, multi-provider coexistence, single-token withdrawal, sign-out cleanup, and preservation/restoration of pre-existing `GIT_CONFIG_*` entries), profile-launch credential stripping, built-in terminal spawn environment assembly (including `undefined` omission), and agent chat shell tool inheritance against real `git credential fill`.

## Constraints

### Functional constraints

- **C-1** — Only the Electron main process environment and child processes spawned from it are affected; the user's `.gitconfig`, OS keychain, and external terminal environments outside opengit must never be modified.
- **C-2** — Only HTTPS Git credentials are covered; SSH remotes remain governed by the user's SSH configuration and agent.
- **C-3** — Because credentials are delivered via process environment inheritance at spawn time, an already-running terminal PTY cannot observe subsequent sign-in or sign-out changes without being reopened.

### Technical constraints

- **C-4** — The PTY spawn library serializes own keys of the passed environment object whose value is `undefined` as `"undefined"`, so all `undefined` entries must be stripped before spawning a terminal.
- **C-5** — Must reuse the existing `GIT_CONFIG_*` inline helper mechanism across macOS, Linux, and Windows without introducing new external dependencies or altering persisted account storage formats.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Unit test verifying newly spawned built-in terminal environments include active credential variables, and real-`git` credential check confirming a matching HTTPS host resolves the signed-in account's credentials over a fallback helper |
| FR-2 | Automated test invoking the agent chat shell tool with real `git credential fill` confirming a matching HTTPS host returns the signed-in account's credentials while the main process holds the mirrored grant |
| FR-3 | Automated test with real `git credential fill` (including via the agent chat shell tool) confirming an unmatched HTTPS host falls back to the user's own credential helper |
| FR-4 | Unit test and real-`git` shell tool check confirming withdrawing one token removes only that grant while keeping another provider's grant, and signing out removes all injected variables from subsequent terminal spawns and agent chat tool calls |
| FR-5 | Unit test confirming repeated multi-provider updates keep indices anchored to the pre-existing `GIT_CONFIG_COUNT` and clearing all grants restores the original `GIT_CONFIG_COUNT` (or leaves it absent) |
| FR-6 | Documented staleness caveat matching spawn-time PTY environment semantics; unit test confirms a previously captured terminal environment snapshot is unaffected by later sign-in or sign-out while newly built environments reflect the change |
| FR-7 | Unit test verifying the stripped environment helper removes injected credentials and restores pre-existing `GIT_CONFIG_COUNT` without altering the current process's credentials, and code inspection/typecheck confirming profile launch and switch clear or strip credentials |
| TR-1 | Unit test confirming the accessor returns an empty object when no grants are active, omits `undefined` entries, and returns a defensive copy |
| TR-2 | Unit test confirming mirroring sets active keys and deletes removed keys (key absent from the environment object, not `"undefined"`) while isolated calls using a custom inherited object leave the main process environment untouched |
| TR-3 | Unit test confirming sequential updates across multiple providers against the main process environment produce exact expected `GIT_CONFIG_COUNT` with no stale duplicate indices |
| TR-4 | Unit test confirming terminal environment assembly merges base, credentials, and agent-status variables and omits any `undefined` keys |
| TR-5 | Automated test verifying the agent chat shell tool reads updated credentials from the live main process environment across sign-in and sign-out without scrubbing `GIT_CONFIG_*` or credential variables |
| TR-6 | Unit test confirming the credential helper command references the token variable rather than embedding the secret value |
| TR-7 | Passing desktop typecheck and unit test suite |
