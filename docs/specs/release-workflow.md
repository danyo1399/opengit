---
status: implemented
tags: ["#ci", "#release", "#github-actions"]
created: 2026-12-15
updated: 2026-12-15
related: []
---

# GitHub release workflow

## Context

Desktop releases are produced by a GitHub Actions workflow that runs whenever a version tag (`v1.2.3` or `v1.2.3-rc.1`-style) is pushed. The tag is the single source of truth for the release version; the workflow verifies the tag, typechecks and tests, builds signed installers for macOS, Windows, and Linux (including a Flatpak bundle), and publishes a GitHub release with the artifacts and checksums.

Because the workflow only triggers on tag pushes, a failed run (for example when the tagged commit is not yet reachable from an allowed release branch) could only be retried with `gh run rerun`, which is less discoverable and cannot target a different tag. A manual dispatch entry point makes the pipeline runnable directly from the Actions tab against any already-pushed tag.

## Goals

- Run the full release pipeline automatically when a version tag is pushed, with the version derived from the tag.
- Allow maintainers to trigger the same pipeline manually from the Actions tab by selecting an existing pushed tag.
- Keep the same verification guarantees (version shape, branch placement) regardless of the trigger.
- Publish the GitHub release for the resolved tag with generated notes, marked as prerelease when the tag carries a prerelease suffix.

## Non-goals

- Creating tags from the workflow; a dispatched tag must already exist on the remote.
- Supporting dispatch with an arbitrary branch or commit instead of a version tag.
- Changing build, signing, notarization, or publish behavior.

## Functional requirements

- **FR-1** — The workflow must run on pushes of tags matching `v<major>.<minor>.<patch>` and `v<major>.<minor>.<patch>-<prerelease>`, deriving the release tag from `GITHUB_REF_NAME`.
- **FR-2** — The workflow must be manually dispatchable (`workflow_dispatch`) with a single required `tag` input naming an existing version tag; the input description must state that the tag must already be pushed.
- **FR-3** — The verify job must resolve the release tag to a commit SHA: on tag push from the checked-out tag ref, on manual dispatch from the `tag` input after confirming the tag exists among the fetched refs (failing with an error otherwise).
- **FR-4** — The resolved tag must still be validated as a version string (`^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$`), with a `-` suffix marking the release as a prerelease, regardless of trigger.
- **FR-5** — The resolved tag's commit must be an ancestor of `origin/main` for stable tags, and of `origin/main` or any `origin/release/*` branch for prereleases; otherwise the workflow must fail with an error naming the tag, the commit, and the allowed refs.
- **FR-6** — The publish job must create the GitHub release for the resolved tag (not the trigger ref), using the tag name, generated notes, and `--verify-tag`, adding `--prerelease` when applicable.
- **FR-7** — Concurrency must group runs by resolved tag (manual dispatch) or by ref (tag push), without cancelling in-progress releases.

## Technical requirements

- **TR-1** — Workflow inputs and resolved tag/sha must be passed to shell steps through environment variables or `GITHUB_OUTPUT`, never interpolated directly into script bodies.
- **TR-2** — The verify job must check out with full history and tags (`fetch-depth: 0`) so a dispatched tag resolves without a separate fetch step.

## Constraints

### Functional constraints

- **C-1** — Manual dispatch cannot create the GitHub release for a tag that does not exist on the remote; tags must be pushed before dispatching.

### Technical constraints

- **C-2** — macOS release builds require the repository secrets `CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_API_KEY`, `APPLE_API_KEY_ID`, and `APPLE_API_ISSUER`; the build job must fail fast when any are missing.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1, FR-2 | Workflow `on:` block: tag push patterns plus `workflow_dispatch` with required `tag` input |
| FR-3 | Verify job "Resolve the release tag" step (input resolution with existence check, push-time fallback to the tag ref) |
| FR-4 | Verify job "Read the version from the tag" step regex and prerelease detection |
| FR-5 | Verify job "Check the tagged commit is on a release branch" step ancestor checks against `origin/main` / `origin/release/*` |
| FR-6 | Publish job creates the release for the resolved tag output of the verify job |
| FR-7 | `concurrency.group` uses `inputs.tag` when dispatching, `github.ref` otherwise |
| TR-1, TR-2 | Workflow step definitions (env-passed inputs, `fetch-depth: 0`, `actionlint` clean) |