---
status: implemented
tags: ["#bots", "#tools", "#search", "#git", "#navigation"]
created: 2026-12-21
updated: 2026-12-26
related: [docs/specs/bots/bots.md, docs/specs/bots/repository-metadata.md, docs/specs/repository-aliases.md]
---

# Bot repository search via `list_repositories`

## Context

Bots already inspect local repositories through the read-only `list_repositories` tool, which aggregates open/watched tabs, recent repositories, favorites, and workspace memberships with resolved display aliases. However, `list_repositories` previously returned every known repository (optionally including missing entries) with no way to narrow the list. Users with many known repositories force bots to pull the entire list into context just to locate a repository by name, alias, path, or state.

Extending `list_repositories` directly with an optional search query and combinable filter flags lets bots locate relevant local repositories while keeping the per-bot tool catalog compact and read-only.

## Goals

- Let bots search local repositories known to OpenGit by optional query matching against repository name, alias, and path using both substring and fuzzy matching.
- Let bots filter known repositories by combinable `open`, `favorite`, `recent`, `workspace`, and `missing` flags.
- Keep repository search inside the existing `list_repositories` tool under the `opengit-read` category with no approval prompt.
- Preserve existing default behavior, output format, and ordering when no query or filter flags are provided.

## Non-goals

- Adding a separate `search_repositories` tool to the bot tool catalog.
- Searching remote forge APIs (GitHub, GitLab, Azure DevOps, Bitbucket, Jira) for repositories not already known locally.
- Crawling the local filesystem outside repositories already recorded in open/watched tabs, recents, favorites, or workspaces.
- Introducing approval prompts or mutating behavior for repository listing or search.

## Functional requirements

- **FR-1** — The system must expose repository search and filtering through the existing `list_repositories` tool and must not register a separate `search_repositories` tool.
- **FR-2** — When `list_repositories` is invoked with no `query` and no filter flags, the system must preserve the existing default behavior: deduplicated known repositories excluding missing paths (unless `includeMissing` is true, or the path is currently watched), sorted by active, open, favorite, most recently opened, and name, with the existing text format.
- **FR-3** — When `query` is a non-empty string after trimming whitespace, the system must match repositories case-insensitively against their resolved name, display alias (when set), and path, supporting exact, prefix, substring, and subsequence fuzzy matches.
- **FR-4** — When matching a multi-word `query` that does not match a single field as a whole, the system must match repositories where every whitespace-separated token matches at least one of alias, name, or path via substring or fuzzy matching, and must exclude repositories where any token fails to match.
- **FR-5** — When `query` is supplied, the system must rank stronger matches ahead of weaker matches: exact before prefix, prefix before single-field substring, single-field substring before multi-word substring and fuzzy matches, and name or alias matches before path matches within the same match tier, breaking remaining ties with the default repository order.
- **FR-6** — The system must treat a whitespace-only `query` the same as omitting `query`.
- **FR-7** — The system must support optional combinable filter flags on `list_repositories` with logical AND semantics: `open` (true/false), `favorite` (true/false), `recent` (true/false), `workspace` (true for any workspace, false for no workspace, or a string matching a workspace name case-insensitively by substring or a workspace ID case-insensitively by exact match), and `missing` (true for missing-on-disk repositories only, false for existing repositories only).
- **FR-8** — When `missing` is explicitly set to `true`, the system must return only repositories whose paths do not exist on disk without requiring `includeMissing`; when `missing` is explicitly set to `false`, the system must return only existing repositories even if `includeMissing` is `true`; when `missing` is omitted, the existing `includeMissing` default behavior must apply.
- **FR-9** — When a search query or filter matches no repositories, `list_repositories` must return a non-error empty result (`count: 0`, empty repository list) with a message explaining that no repositories matched the specified search or filter criteria.

## Technical requirements

- **TR-1** — `list_repositories` must remain registered under the `opengit-read` permission category with `approval: 'none'`, read-only safe, and non-mutating across `readonly`, `ask`, and `full` bot access modes, and must not write mutating activity-log entries.
- **TR-2** — Query matching must reuse the application's shared case-insensitive subsequence fuzzy matching and scoring behavior, normalizing backslash path separators to forward slashes when matching against repository paths.
- **TR-3** — Structural filters (`missing`/`includeMissing`, `open`, `favorite`, `recent`, and `workspace`) must be applied before per-repository metadata inspection so filtered-out repositories do not trigger unnecessary repository inspection calls, while `query` matching must run after inspection so resolved repository names and configured aliases are available.
- **TR-4** — The tool output text must remain bounded by existing output line and byte limits with truncation when exceeded, and the per-entry text format must stay compatible with existing callers (including active/open, favorite, missing, and workspace annotations, alongside the enriched `default: <branch>` and bounded `pinned: <labels>` metadata specified in `docs/specs/bots/repository-metadata.md`).
- **TR-5** — Default behavior, absence of a separate `search_repositories` tool, substring and fuzzy matching across name/alias/path, multi-word queries, ranking order, backslash path matching, individual and combined filter flags, empty-match messaging, and tool-call summarization must be covered by desktop unit tests against fixture repository sets.

## Constraints

### Functional constraints

- **C-1** — Repository search and filtering must operate entirely locally and offline against repositories already known to the active OpenGit profile, without sending repository names or paths to external services.

### Technical constraints

- **C-2** — Must reuse the existing repository, tab, recent, favorite, workspace, and settings services with no new dependencies or persistence migrations, and work across macOS, Linux, and Windows path conventions.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Unit test confirming `search_repositories` is not registered while `list_repositories` exposes `query` and filter flags |
| FR-2 | Unit test confirming default (no query, no flags) output, missing exclusion, `includeMissing`, and ordering remain unchanged |
| FR-3 | Unit tests verifying case-insensitive exact, prefix, substring, and subsequence fuzzy matches against name, alias, and path |
| FR-4 | Unit test verifying multi-word queries match tokens across alias, name, and path and reject partial matches |
| FR-5 | Unit test verifying match tier ordering (exact > prefix > substring > fuzzy, name/alias > path within tier) and default tie-breaking |
| FR-6 | Unit test confirming whitespace-only `query` behaves identically to an omitted query |
| FR-7 | Unit tests verifying `open`, `favorite`, `recent`, `workspace` (boolean, name substring, ID, and blank string), and multi-flag combinations |
| FR-8 | Unit tests verifying `missing: true`, `missing: false` (overriding `includeMissing: true`), and omitted `missing` fallback |
| FR-9 | Unit test confirming non-error empty result with `count: 0` and clear no-match message |
| TR-1 | Unit test confirming `opengit-read`, no-approval policy in `readonly`/`ask`/`full`, and zero `bot` activity-log entries |
| TR-2 | Code review confirming reuse of shared fuzzy matching and unit test verifying backslash path normalization |
| TR-3 | Code review confirming structural filters precede repository inspection and query matching follows inspection |
| TR-4 | Unit test confirming default entry line format preservation and code review confirming bounded text truncation |
| TR-5 | Passing desktop unit tests covering all search, ranking, filter combination, and summary cases |
