---
status: implemented
tags: ["#remote", "#git", "#preferences", "#branches"]
created: 2026-12-15
updated: 2026-12-16
related: [docs/specs/tools/merged-branch-cleanup.md]
---

# Automatic fetch interval and prune on fetch

## Context

While a repository is open, opengit fetches from its remotes in the background so remote branches, pull-request states, and merge indicators stay current without user action. Two preferences shape this behavior:

- **Fetch automatically** (`autoFetch`) enables or disables the background fetch, and **Fetch every** (`autoFetchInterval`, in minutes) chooses how often it runs (3, 15, 30, 60, or 180 minutes). The offered options live in one shared list (`AUTO_FETCH_INTERVALS`) used by both the preference control and the validity check.
- **Prune on fetch** (`pruneOnFetch`) adds `--prune` to those fetches, deleting remote-tracking refs whose branches no longer exist on the server.

Without pruning, a branch deleted on the hosting server (for example when a pull request is merged with "delete branch") leaves a stale `origin/<branch>` tracking ref forever: the commit graph shows a phantom remote branch, and deleting it from the UI fails with `remote ref does not exist` because the push-deletion has nothing to delete on the server.

## Functional requirements

- **FR-1** — Automatic fetching is enabled by default (`autoFetch: true`) and runs every 3 minutes by default (`autoFetchInterval: 3`), so a freshly installed app keeps remote branches current without any configuration.
- **FR-2** — The fetches that consult `pruneOnFetch` are the background auto-fetch, the manual **Fetch**/**Sync** actions, and the repository-management view's fetch. When the preference is on, those runs add `--prune` so remote-tracking refs deleted on the server disappear from the local repository.
- **FR-3** — Fetches with an explicit refspec (fetching a new remote's branch after **Add remote**, pull-request head fetches, and **Pull**'s upstream fetch) never prune; they update only the refs they name.
- **FR-4** — Pruning removes only remote-tracking refs (`refs/remotes/<remote>/*`); it never deletes local branches, commits, or stashes, and undo of a tracked fetch restores the remote-tracking refs it moved or removed.
- **FR-5** — A stored interval that is not one of the offered options — for example the retired `5`-minute choice, or any value written by a future option change — is reset to the default (`3` minutes) when settings load and when updates are merged, so the scheduler never runs with an interval the user can no longer see in Preferences.

## Non-goals

- Changing the stored preference of users who already chose a valid interval or prune setting; defaults apply only when no value is stored or the stored interval is no longer an offered option.
- Making pruning unconditional (the **Prune on fetch** preference remains the escape hatch to keep stale refs).
- Cleaning up local merged branches, which is the responsibility of merged-branch cleanup (see related spec).

## Defaults

| Setting | Default | Rationale |
|---|---|---|
| `autoFetch` | `true` | Keeps remotes current with no setup. |
| `autoFetchInterval` | `3` minutes | An hour was too stale: merged-PR branch deletions lingered in the graph and in menus for up to an hour. The former `5`-minute option was replaced by `3`; stored `5` values reset to the default. |
| `pruneOnFetch` | `false` | Opt-in: pruning deletes refs, and some workflows keep stale tracking refs deliberately. Tracked for reconsideration as a default of `true`. |