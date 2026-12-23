---
status: implemented
tags: ["#app", "#git", "#profiles", "#logging", "#retention"]
created: 2026-12-23
updated: 2026-12-23
---

# Diagnostic logging volume and retention

## Context

The desktop application writes a local diagnostic log capturing IPC calls, Git commands, network requests, renderer errors, and process failures so users and contributors can diagnose bugs offline. During active agent work and frequent repository polling, logging every routine read-only Git command with full metadata and repeated identical lines produced roughly 300 MB/day of logs, rotating 20 MB files every 7–10 minutes and accumulating over 670 MB on disk.

This spec defines how routine Git DEBUG logging is compacted and deduplicated while preserving full failure diagnostics, environment-level verbosity controls, and bounded on-disk retention across profiles.

## Goals

- Keep routine diagnostic log growth under 20 MB/hour when an agent is actively working.
- Omit verbose payload and metadata fields from routine DEBUG lines for high-frequency read-only Git commands.
- Collapse repeated identical Git DEBUG lines within a short rolling window into periodic summary lines.
- Cap diagnostic log disk usage by both total size and file count alongside the 7-day retention window.
- Preserve full failure diagnostics at WARN/ERROR level and keep `OPENGIT_LOG_LEVEL` behavior unchanged.

## Non-goals

- Changing how frequently the renderer or backend polls repositories or worktrees (tracked separately).
- Altering diagnostic log verbosity for HTTP requests, IPC calls, or non-Git process logging.
- Removing or throttling WARN or ERROR log lines or suppressing stdout previews on unexpected failures.
- Adding a user-facing settings UI for log retention or deduplication intervals.

## Functional requirements

- **FR-1** — Routine DEBUG log entries for high-frequency read-only Git commands (`rev-parse`, `symbolic-ref`, `status`, `rev-list`, `merge-base`, and `log -g` / `log --walk-reflogs`, including when preceded by global Git options) must record only the formatted command and exit code, omitting stdout previews, stderr, working directory, duration, and byte-count metadata.
- **FR-2** — Repeated identical Git DEBUG log entries occurring within the deduplication window must be suppressed after the first emission and reported as a summary stating the count of identical calls and the elapsed duration in seconds.
- **FR-3** — Unexpected Git command failures (failures where the caller did not permit failure) must bypass compact formatting and throttling, emitting immediately at WARN level with full command arguments (subject to line truncation bounds), working directory, exit code, duration, stdout byte count, stderr tail, and failure stdout preview when present.
- **FR-4** — Non-high-frequency Git commands at DEBUG level must continue to include full diagnostic metadata (working directory, exit code, duration, stdout byte count, stderr tail, and failure stdout preview when failure was permitted) and must deduplicate only when working directory, formatted command, and exit code all match.
- **FR-5** — The `OPENGIT_LOG_LEVEL` environment variable must continue to control the minimum emitted severity (`debug`, `info`, `warn`, `error`), defaulting to `debug` when unset or unrecognized.
- **FR-6** — Pending repeat summaries must be emitted when their deduplication window elapses and when logs are flushed before process exit.
- **FR-7** — Log retention must enforce a 7-calendar-day window, a per-profile size cap of 100 MiB, a directory-wide size cap of 100 MiB across profiles, and a per-profile file count cap (default 20 files), deleting the oldest eligible files first.

## Technical requirements

- **TR-1** — Individual log files must rotate to a numbered part when appending would exceed 20 MiB, and pruning must run both at startup and immediately after writing to a newly opened or rotated file so directory usage drops to the configured cap upon rotation.
- **TR-2** — Size and count pruning must never delete the running profile's active log file, and directory-wide pruning across profiles must protect the latest log file dated today for each other profile so concurrently running profiles do not lose active logs.
- **TR-3** — The Git DEBUG deduplication window must default to 30 seconds with a bounded key table (default 1,000 keys); evicting a key with suppressed occurrences must emit its pending summary rather than silently dropping the count.
- **TR-4** — Under sustained polling from one active agent (simulated at 120,000 high-frequency Git commands over one hour), total emitted diagnostic log volume must remain strictly below 20 MB/hour.
- **TR-5** — Every emitted diagnostic log line must remain single-line with credential redaction applied before writing to disk.
- **TR-6** — High-frequency command classification, compact versus full formatting, WARN bypass behavior, deduplication and rollover summaries, idle-gap handling, key eviction, shutdown flushing, the hourly volume budget, size/count/cross-profile retention rules, and rotation-time pruning must be covered by automated unit tests.

## Constraints

### Functional constraints

- **C-1** — Diagnostic logs must remain strictly local to the user's machine; no log data is transmitted over the network.
- **C-2** — Credentials, tokens, and secrets must never be written in plaintext to diagnostic log files.

### Technical constraints

- **C-3** — Must run on Node 22+ and Electron across macOS, Linux, and Windows without new native dependencies.
- **C-4** — Must preserve existing log filename conventions (`<prefix>-YYYY-MM-DD[.<part>].log`) and `OPENGIT_LOG_LEVEL` semantics without requiring migration of existing log directories.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Unit tests verifying high-frequency read-only Git commands (including with leading global flags) emit only command and exit code at DEBUG while excluding non-matching commands and pathspecs after `--` |
| FR-2 | Unit tests verifying the first occurrence emits immediately, repeats within the window are suppressed, and a summary line with call count and elapsed seconds is emitted on sweep or rollover |
| FR-3 | Unit tests verifying unexpected Git failures always emit immediately at WARN with full command arguments, metadata, stderr, and stdout preview, even when repeating rapidly |
| FR-4 | Unit tests verifying non-high-frequency DEBUG commands retain full metadata and keep distinct working directories separate during deduplication |
| FR-5 | Unit tests verifying `OPENGIT_LOG_LEVEL` parsing and fallback to `debug` |
| FR-6 | Unit tests verifying pending summaries emit on window sweep, after idle gaps, and on flush |
| FR-7 | Unit tests verifying 7-day retention, 100 MiB default total and directory caps, and file count pruning of oldest eligible files |
| TR-1 | Unit test rotating across multiple small parts and asserting directory usage never exceeds the configured total byte cap after each flush |
| TR-2 | Unit tests verifying the current profile's active file and each other profile's latest file for today are protected during cross-profile directory pruning |
| TR-3 | Unit test exceeding the key cap and asserting the evicted entry emits its pending summary count |
| TR-4 | Unit test simulating 120,000 high-frequency Git calls across one hour of virtual time and asserting formatted output is strictly below 20 MB |
| TR-5 | Unit tests verifying single-line formatting and credential redaction on emitted log lines |
| TR-6 | Passing desktop unit test suite covering all logging, throttling, volume, and retention behaviors |
