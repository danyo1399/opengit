---
status: implemented
tags: ["#database", "#sqlite", "#tools", "#query", "#maintenance", "#ux"]
created: 2026-12-23
updated: 2026-12-25
related: [docs/specs/app/sqlite-migrations.md]
---

# Database Querying and Maintenance Tool

## Context

Developers working in OpenGit frequently inspect, query, and maintain local databases (especially SQLite files stored alongside a repository) without wanting to switch out to a separate desktop IDE such as JetBrains DataGrip. Today, OpenGit only uses SQLite internally for profile-scoped app storage and offers no user-facing database browser, SQL console, data editor, or maintenance tooling.

This spec defines a DataGrip-inspired database workbench built as a first-class top-level tab in OpenGit. It ships with full SQLite support and establishes a driver-agnostic contract and connection model so PostgreSQL, MySQL, and other engines can be added later without redesigning the workspace UI or persistence contract.

## Goals

- Provide a top-level **Database** workspace tab with a resizable schema explorer, multi-tab SQL console, sortable/filterable/editable table data grid, table structure/DDL inspector, and database maintenance tools.
- Ship complete offline SQLite support (connecting to existing files, creating new databases, read-only connections, schema introspection, multi-statement querying, query plans, inline transactional editing, schema DDL, integrity checks, vacuum, analyze, WAL checkpointing, PRAGMA toggles, SQL script execution, and atomic backups).
- Design a clean driver registry and capability-driven connection model so future PostgreSQL and MySQL drivers slot in cleanly behind the same contract.
- Integrate with OpenGit's File Explorer so SQLite database files inside open repositories can be discovered and opened directly in the Database tool.

## Non-goals

- Network database drivers for PostgreSQL or MySQL in this first release (UI slots and connection types are prepared as planned/unsupported only).
- Visual ER diagram editor or drag-and-drop query builder.
- Full SQL language server (LSP) or schema-aware semantic autocomplete in v1.
- SSH tunneling, TLS certificate management, or cloud database credential vaults.
- Automatically migrating or altering a user database's journal mode or foreign-key settings on open.

## Functional requirements

- **FR-1** — OpenGit must expose a top-level closable **Database** tab reachable from the tab bar, application menu, command palette, and welcome screen, supporting closing via its tab close button, middle-click, tab context menu, and `Mod+W` (removing the tab from the tab bar and returning to the adjacent open tab or welcome screen), and must persist the active **Database** tab choice across restarts when repository tabs are open (clearing the persisted choice when the tab is closed).
- **FR-2** — Users must be able to create, edit, test, connect, disconnect, and delete named database connections scoped to the active OpenGit profile, with connection engine selection showing SQLite as supported and PostgreSQL/MySQL clearly marked as planned (not yet selectable for connection).
- **FR-3** — For SQLite connections, users must be able to open an existing database file, create a new database file on disk, optionally open the connection in read-only mode, configure a busy timeout, and assign an optional accent color.
- **FR-4** — Testing or connecting to a SQLite file path that does not exist must report an explicit error without silently creating an empty file; only explicit database creation may create a new file.
- **FR-5** — The Database Explorer must display connected databases as expandable trees grouped by schema, listing Tables (expandable to Columns, Indexes, Foreign Keys, and Triggers), Views, Indexes, and Triggers, with a text filter and a toggle for showing or hiding system objects.
- **FR-6** — Users must be able to scan open repositories to discover SQLite database files (skipping VCS and build/dependency directories) and open `.sqlite`, `.sqlite3`, `.db`, `.db3`, or `.s3db` files directly from the repository File Explorer context menu.
- **FR-7** — The SQL Console must support opening multiple console tabs, selecting the active connection, running a full script or the single statement at the cursor or selection (including via `Mod+Enter`), setting a row limit, displaying per-statement result sets or mutation summaries (affected rows and last insert row ID), showing execution duration and truncation indicators, and reporting errors without discarding results from earlier statements in a multi-statement script.
- **FR-8** — The SQL Console must support running `EXPLAIN QUERY PLAN` for a statement, formatting SQL offline deterministically, and executing an external `.sql` script file against the active connection.
- **FR-9** — Query execution must split multi-statement scripts accurately while respecting quoted strings, quoted/bracketed identifiers, line and block comments, and internal semicolons inside `CREATE TRIGGER ... BEGIN ... END;` bodies.
- **FR-10** — The tool must maintain a bounded per-profile query history (up to 200 most recent entries) that can be searched, loaded back into the console, and cleared, as well as named saved queries that can be created, loaded, and deleted.
- **FR-11** — The Table Data browser must display paginated rows with column names, declared types, and primary-key indicators; allow sorting by validated columns, applying and clearing a `WHERE` filter expression, choosing page size, and navigating between pages while showing total row counts and query duration.
- **FR-12** — On writable connections for editable tables (tables with a primary key or implicit rowid), the Table Data browser must support staging cell updates (including explicit `NULL` values), inserting new rows, marking rows for deletion, previewing the generated SQL before committing, reverting all staged edits, and committing all staged changes atomically inside a single transaction.
- **FR-13** — Read-only connections and non-editable tables/views must clearly indicate read-only status and must disable or reject all data and schema mutations.
- **FR-14** — Users must be able to inspect arbitrary cell values in a dedicated detail viewer (including full text, formatted JSON when applicable, and BLOB byte length with hex preview) and copy cell values or rows as JSON or SQL `INSERT` statements.
- **FR-15** — Query results and table data must be exportable to CSV (RFC 4180 escaping), JSON (with disambiguated duplicate column names), and SQL `INSERT` scripts written to a user-chosen file.
- **FR-16** — The Table Structure view must display columns (type, nullability, default value, primary key, hidden/generated status), indexes, foreign keys, triggers, and formatted DDL for any table or view.
- **FR-17** — Users must be able to perform schema maintenance on writable connections: create tables with a live DDL preview, add columns, create indexes, rename tables, truncate tables, and drop tables, views, indexes, or triggers (with confirmation for destructive actions).
- **FR-18** — The Database Maintenance view must display database statistics and metadata (engine version, file size, journal mode, page size, page count, freelist count, encoding, foreign-keys setting, user version, and object counts).
- **FR-19** — The Database Maintenance view must execute capability-gated maintenance actions (`vacuum`, `analyze`, `integrity-check`, `quick-check`, `foreign-key-check`, `wal-checkpoint`, journal mode toggles between `WAL` and `DELETE`, and foreign-keys toggles between `ON` and `OFF`) and record timestamped outputs in a log.
- **FR-20** — Users must be able to create an atomic single-file SQLite backup snapshot to a chosen destination path (refusing to overwrite the active source database file in place).
- **FR-21** — Result grids and exported JSON must accurately preserve duplicate column names across `JOIN` queries rather than collapsing values by column name.
- **FR-22** — All UI components must support OpenGit's dark and light themes seamlessly using existing design tokens.

## Technical requirements

- **TR-1** — Database engine operations must execute in the main process behind a driver registry interface that exposes engine metadata and capability flags (`schemas`, `createDatabaseFile`, `readOnlyMode`, `explain`, `maintenance`, `inlineEdit`, `transactions`) so additional engines can be registered without modifying renderer workflows.
- **TR-2** — All SQLite values crossing IPC must be JSON-serializable without data loss: binary BLOBs must carry byte length, a bounded hex preview (up to 32 bytes), and base64 payload only up to 64 KB; `bigint` values must serialize as tagged decimal strings; duplicate column names must be returned as positional row arrays.
- **TR-3** — Data mutations (`insert`, `update`, `delete`) must use parameterized statements for values, quote all SQL identifiers per engine rules, and validate sort and edited column names against introspected table metadata before building SQL.
- **TR-4** — Opening an existing user SQLite database must not silently alter `journal_mode` or `foreign_keys`; writable connections may set `busy_timeout` only.
- **TR-5** — Per-profile persistence for saved connections, query history (capped at 200 entries), and saved queries must use serialized atomic writes so concurrent updates cannot corrupt stored JSON files.
- **TR-6** — Query execution must bound returned rows per statement by the requested row limit (default 1 000 rows) and report truncation without buffering unbounded result sets in memory.
- **TR-7** — Active database connections must be closed cleanly when updated, deleted, disconnected, when the **Database** tab is closed, or when the application shuts down; stale or unsupported engine requests must fail with clear, descriptive errors.
- **TR-8** — Pure SQL parsing, formatting, quoting, export serialization, and cell-value helpers must contain zero Node or DOM dependencies so they are shared safely across main and renderer processes and testable in isolation.
- **TR-9** — Pure SQL/cell utilities, the SQLite driver (against real temporary SQLite files), the persistence/discovery service, and tab snapshot logic must be covered by unit tests, and the interactive Database workbench and File Explorer integration must be covered by an Electron E2E test against a real SQLite fixture.

## Constraints

### Functional constraints

- **C-1** — All SQLite querying, introspection, formatting, editing, exporting, and maintenance features must operate fully offline with no network access required.
- **C-2** — No account is required, and no database file contents, schema metadata, or query text may leave the local machine.
- **C-3** — Read-only connections must be enforced by the underlying SQLite engine and must reject all mutating queries, inline edits, schema changes, and mutating maintenance commands.

### Technical constraints

- **C-4** — Must run on Node 22+ and Electron using Node's built-in SQLite runtime (`node:sqlite`, with fallback compatible with existing SQLite helpers) without introducing new native dependencies.
- **C-5** — All data crossing Electron IPC must be strictly JSON-serializable.
- **C-6** — All file-path matching, repository discovery, and export/backup operations must work cross-platform on macOS, Linux, and Windows.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Unit test (tab snapshot/restore for `database` kind, including clearing persisted selection after close) and Electron E2E test (opens **Database** tab from tab bar and welcome screen, closes it via close button, middle-click, context menu, and `Mod+W`) |
| FR-2 | Unit test (driver registry lists SQLite supported and Postgres/MySQL unsupported; service CRUD) and Electron E2E test (creates and tests a connection in the dialog) |
| FR-3 | Unit test (driver creates new DB file, honors `readOnly`, `busyTimeoutMs`) and Electron E2E test (connection dialog fields and test connection) |
| FR-4 | Unit test (test/connect on missing path throws error and does not create file) |
| FR-5 | Unit test (introspection lists tables, views, indexes, triggers, system flag) and Electron E2E test (explorer displays tables, views, and expanded columns) |
| FR-6 | Unit test (repository discovery finds SQLite files and skips `.git`/`node_modules`) and Electron E2E test (File Explorer context menu opens SQLite file in Database tab) |
| FR-7 | Unit test (multi-statement execution, row limit truncation, DML summary, error preserves prior results) and Electron E2E test (runs JOIN query and verifies rows and timing) |
| FR-8 | Unit test (`explainQuery`, `formatSql`, `runSqlFile`) and Electron E2E test (runs Explain Query Plan in console) |
| FR-9 | Unit test (`splitSqlStatements` and `statementAtOffset` with quotes, comments, and `CREATE TRIGGER` bodies) |
| FR-10 | Unit test (history cap at 200, clear history, saved query CRUD) and Electron E2E test (verifies history entry and saves a query) |
| FR-11 | Unit test (`getTableData` paging, sorting, invalid sort rejection, WHERE filter) and Electron E2E test (filters, clears filter, sorts table data) |
| FR-12 | Unit test (`applyTableEdits` dry-run preview, commit transaction, rollback on error) and Electron E2E test (edits cell, previews SQL, commits, reloads; inserts and deletes row) |
| FR-13 | Unit test (read-only connection rejects mutations; WITHOUT ROWID table without PK is non-editable) |
| FR-14 | Unit test (cell value serialization/formatting for NULL, primitives, BLOB, BigInt) and manual/E2E verification of grid cell inspection and copy actions |
| FR-15 | Unit test (`serializeExport` for CSV, JSON, SQL INSERT; service `exportResults` writes file) |
| FR-16 | Unit test (`getTableStructure` columns, indexes, FKs, triggers, DDL) and Electron E2E test (opens Structure tab and inspects details) |
| FR-17 | Unit test (`createTable`, `addColumn`, `createIndex`, `renameTable`, `truncateTable`, `dropObject`) and Electron E2E test (creates a table via dialog and sees it in explorer) |
| FR-18 | Unit test (`getInfo` stats/metadata fields) and Electron E2E test (opens Maintenance tab and displays stats) |
| FR-19 | Unit test (all maintenance actions including FK violation detection and read-only guard) and Electron E2E test (runs Integrity Check and Vacuum) |
| FR-20 | Unit test (`backupToFile` creates valid snapshot and refuses overwriting active source path) |
| FR-21 | Unit test (JOIN query with duplicate column names preserves both values in positional rows and disambiguated JSON export) |
| FR-22 | Manual visual check in dark and light themes confirming design tokens are used consistently |
| TR-1 | Unit test (registry returns capabilities and rejects unsupported engines cleanly) |
| TR-2 | Unit test (BLOB preview/base64 threshold, BigInt tagging, positional arrays) |
| TR-3 | Unit test (parameterized edits, identifier quoting, rejection of invalid sort/edit column names) |
| TR-4 | Unit test (connecting to an existing DELETE-mode DB leaves `journal_mode` and `foreign_keys` unchanged) |
| TR-5 | Unit test (serialized atomic persistence of connections, history, and saved queries) |
| TR-6 | Unit test (`maxRows` caps returned rows and sets `truncated: true`) |
| TR-7 | Unit test (service closes sessions on update/delete/disconnect/shutdown) and Electron E2E test (closing the **Database** tab disconnects active sessions cleanly and allows reconnecting on reopen) |
| TR-8 | Module structure verified by typecheck and standalone unit tests importing shared SQL/cell helpers without Node/DOM |
| TR-9 | `pnpm typecheck`, `pnpm --filter opengit test`, and `pnpm --filter opengit e2e -- tests/database.e2e.ts` pass |

## Open questions

None.
