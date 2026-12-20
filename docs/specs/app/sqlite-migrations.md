---
status: implemented
tags: ["#app", "#sqlite", "#migrations", "#recovery", "#notifications"]
created: 2026-12-21
updated: 2026-12-21
related: [docs/specs/bots/bots.md]
---

# SQLite migration framework and recovery

## Context

Profile-scoped features store durable local state in separate SQLite databases (beginning with the Bots database). Without a shared migration framework, each database would re-implement connection configuration, schema versioning, pre-migration backups, newer-version protection, recovery from corrupt files, and user-facing error reporting — leading to inconsistent failure modes where an older app build silently opens a newer schema or a broken database causes repeated failures on every request.

This spec defines the shared SQLite migration, pre-migration snapshot, startup quarantine-and-restore, degraded-mode, and user-notification contract that all profile-scoped SQLite databases reuse independently.

## Goals

- Provide a reusable, database-agnostic SQLite migration framework for ordered, forward-only schema and script migrations.
- Guarantee per-migration atomicity so a failing migration rolls back cleanly and a later launch resumes from the last committed version.
- Protect users against silently opening a database created by a newer application version by leaving the file untouched and entering degraded mode.
- Automatically snapshot existing databases before risky migrations, quarantine corrupt or unrecoverable files (including WAL sidecars), and attempt a single non-destructive startup restore from the newest valid backup.
- Surface migration, auto-restore, and degraded-mode events in the Application activity log, the Notification Bell (plus OS notifications when enabled), and an inline degraded state in the owning feature with writes disabled.

## Non-goals

- Providing a user-facing backup product: snapshots are a migration safety net only (taken around migrations, retained on failure, at whole-database granularity).
- Providing a manual "Restore from backup…" UI (not practical across multiple independent per-feature databases).
- Protecting against database corruption occurring between migrations: runtime durability relies on WAL mode and busy timeouts.
- Coordinating multi-database transactions: each SQLite database opens, migrates, and recovers independently.
- Providing framework DSL or sugar for destructive DDL: destructive migrations remain plain SQL/script migrations explicitly marked destructive for backup triggering and review.

## Functional requirements

- **FR-1** — Pending migrations for a database must run exactly once in strictly ascending version order, allowing gaps between version numbers and skipping versions already applied.
- **FR-2** — When a migration fails, the database must roll back that migration cleanly so it remains consistent at the last committed version, and a subsequent launch must resume from that version rather than re-running earlier committed migrations.
- **FR-3** — When a database reports a schema version newer than the running build supports, the application must leave the database file completely untouched on disk, enter degraded mode with writes disabled, and inform the user to upgrade so re-launching the newer build recovers with no data loss.
- **FR-4** — When a database fails to open or migrate due to corruption or an unrecoverable error (other than a newer schema version), the application must quarantine the broken database file (never deleting it) along with its WAL/SHM sidecars, check for the newest valid backup snapshot compatible with the running build, copy that snapshot into place non-destructively, and retry open and migrate once.
- **FR-5** — If automatic restore succeeds, the application must record the restore in the Application activity log and alert the user in the Notification Bell (and via OS notification when enabled).
- **FR-6** — If no valid backup exists or the single restore retry fails, the application must enter degraded mode without entering a crash loop, preserving any valid backup intact, recording the failure in the Application activity log, and alerting the user in the Notification Bell (and via OS notification when enabled).
- **FR-7** — While a database is in degraded mode, the owning feature must block all write operations with a clear error instead of repeatedly retrying against the broken file, and display an inline degraded-mode error state explaining why the feature is unavailable (with a link to the Application activity log).
- **FR-8** — Database failure alerts must never be suppressed by OS notification engagement rules when system notifications are enabled.
- **FR-9** — Startup database alerts and degraded status must be preserved and surfaced to the renderer even if a database opens before the UI registers its live event listener.
- **FR-10** — All database migration, restore, and failure events must be recorded in the Application activity log (`application` scope).

## Technical requirements

- **TR-1** — The shared connection configuration must enable WAL journal mode, foreign-key enforcement, and a busy timeout (default 5,000 ms) outside any transaction.
- **TR-2** — The migration runner must reject invalid inputs before touching the database or disk: empty database names, non-integer or non-positive versions, versions exceeding signed 32-bit integer range (`2,147,483,647`), duplicate versions, or a maximum known version lower than the highest defined migration version.
- **TR-3** — Each migration's execution and its `PRAGMA user_version` update must commit together inside a single `BEGIN IMMEDIATE` transaction so WAL write locking respects the busy timeout. Post-migration hooks must execute outside the transaction after each applied migration commits.
- **TR-4** — Pre-migration snapshots must use bound `VACUUM INTO ?` outside any transaction (supporting paths with special characters such as apostrophes and external-content FTS5 tables), use collision-safe filenames scoped by database name, skip fresh databases at version `0`, and skip in-memory databases unless an explicit backup directory is provided.
- **TR-5** — Supported backup modes must include `none`, `destructive-only` (default: one snapshot before the chain if any pending migration is marked destructive), `always` (one snapshot before the chain when any migration is pending), and `before-each` (one snapshot before each pending migration). Successful chains must delete run snapshots by default (configurable to retain).
- **TR-6** — Failed migration chains with snapshots must keep those snapshots, write a JSON failure sidecar recording database name, starting version, last committed version, failed version, error message, and timestamp, and prune oldest failure snapshots (plus sidecars) for that database name beyond the retention limit (default `3`) without affecting other database names.
- **TR-7** — Any open database handle must be closed before quarantine or restore filesystem operations so file locks (including on Windows) are released. Stale `-wal` and `-shm` sidecars must be moved alongside the quarantined file (or removed if rename fails) so corrupt WAL frames are never replayed onto a restored snapshot.
- **TR-8** — Candidate backups selected for automatic restore must pass `PRAGMA integrity_check` (single row `'ok'`) and have `PRAGMA user_version` less than or equal to the maximum known version. Restore must copy the snapshot via temporary file and atomic rename rather than moving it, keeping the backup intact if the single retry fails.
- **TR-9** — The migration runner, backup/retention logic, quarantine/auto-restore orchestration, newer-version protection, degraded-mode write blocking, and alert deduplication/suppression must be covered by unit tests; v1-to-current profile upgrade, corrupt DB auto-restore from backup, newer-version untouched degraded mode, and unrecoverable corrupt DB degraded mode (with Notification Bell and OS notification) must be covered by Electron E2E tests.

## Constraints

### Functional constraints

- **C-1** — All databases, backup snapshots, quarantine files, and recovery operations must stay strictly local to the user's machine and isolated per opengit profile; no network access or account is required.
- **C-2** — Broken database files and newer-version database files must never be silently deleted or overwritten in place without preserving them.

### Technical constraints

- **C-3** — Must run on Node 22+ and Electron using Node's built-in `node:sqlite` (`DatabaseSync`) with a `better-sqlite3` runtime fallback, requiring no new native dependencies.
- **C-4** — Must work on macOS, Linux, and Windows (including releasing SQLite handles before renaming files on Windows).
- **C-5** — SQLite ignores `PRAGMA foreign_keys = OFF` inside a transaction; table-rebuild migrations requiring deferred FK enforcement must use `PRAGMA defer_foreign_keys = ON` inside the migration body.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Unit tests verifying unsorted, gapped migrations execute once in ascending order and subsequent runs are no-ops |
| FR-2 | Unit test simulating two launches where migration 2 fails midway, rolls back cleanly at version 1, and resumes cleanly on the next launch |
| FR-3 | Unit tests and Electron E2E test seeding a high `user_version` database, verifying no quarantine file is created, the version remains untouched, degraded banner displays, and creation is disabled |
| FR-4 | Unit tests and Electron E2E test seeding a corrupt database with stale WAL/SHM sidecars and a valid backup, verifying quarantine, sidecar isolation, non-destructive copy restore, and single retry |
| FR-5 | Unit tests and Electron E2E test verifying Application activity entry and Notification Bell alert after auto-restore |
| FR-6 | Unit tests (missing backup and deterministic retry failure preserving backup with single retry) and Electron E2E test (unrecoverable corrupt DB entering degraded mode with bell and OS alerts) |
| FR-7 | Unit tests verifying write RPCs reject in degraded mode without retrying open, and Electron E2E test verifying inline degraded banner with Activity log action and disabled write controls |
| FR-8 | Unit test verifying error-severity database alerts are never suppressed when OS notifications are enabled |
| FR-9 | Unit tests and Electron E2E tests verifying alerts raised during startup open are replayed into the Notification Bell after renderer bootstrap |
| FR-10 | Unit tests and Electron E2E test verifying migration and restore events appear under the `application` activity scope |
| TR-1 | Unit test verifying WAL mode, foreign keys, and busy timeout configuration |
| TR-2 | Unit tests verifying fail-fast rejection of invalid names, duplicates, non-positive/non-integer/overflow versions, and invalid maximum known version |
| TR-3 | Unit tests verifying per-migration `BEGIN IMMEDIATE` atomicity and post-commit hook execution outside the transaction |
| TR-4 | Unit tests verifying `VACUUM INTO ?` snapshot creation with apostrophes and FTS5 tables, and skipping on version 0 and in-memory databases |
| TR-5 | Unit tests covering `none`, `destructive-only`, `always`, `before-each`, collision-safe naming, and success cleanup toggle |
| TR-6 | Unit tests verifying `.failed.json` sidecar contents and per-database failure snapshot retention pruning without deleting unrelated DB backups |
| TR-7 | Unit tests verifying closed handle ordering and quarantine/removal of `-wal` and `-shm` sidecars |
| TR-8 | Unit tests verifying corrupt and higher-version backup skipping and non-destructive atomic copy restore |
| TR-9 | Passing desktop unit suite and Electron E2E migration/recovery suite |
