# opengit

An open source Git client with a graphical interface, built on Electron for
macOS, Windows and Linux: a colourful, interactive commit graph, a commit panel with
hunk and line staging, a merge tool, interactive rebase, undo, a fuzzy finder,
a built-in terminal with agent sessions, the Launchpad, pull requests and issues on
GitHub, GitLab and Azure DevOps, pull requests on Bitbucket, and Jira work items and
Trello cards.

**Only macOS on Apple silicon has been built and run.** Nothing has been exercised
on Windows or Linux: no build, no test, no screenshot. The packaging is configured
for all three, but that is configuration, not a result.

![The repository view](docs/screenshots/repo-view.png)

## Running it

You need Node 22 or newer, pnpm, and `git` on your `PATH`.

```sh
pnpm install
pnpm dev        # live-reloading development build
pnpm build      # production build into apps/desktop/out
pnpm start      # run the production build
```

To get an app you can put in `/Applications`:

```sh
pnpm package    # apps/desktop/release/<platform>/opengit.app: the app as a folder
pnpm dist       # installers: on macOS a dmg and a zip for Apple silicon;
                # on Linux an AppImage and a deb, on Windows an installer and a zip (configured, never built)
```

To build and install a separate local copy on macOS alongside the GitHub Release app (defaulting to `/Applications/opengit Dev.app` with an orange icon, isolated settings/data folder, no `opengit://` protocol hijack, and auto-updates disabled):

```sh
pnpm install:local                       # installs /Applications/opengit Dev.app
pnpm install:local -- --name "opengit Canary" --user  # custom name in ~/Applications
pnpm install:local -- --no-install       # build into apps/desktop/release-local/ only
pnpm install:local -- --open             # launch after installing
```

On macOS, local `pnpm package` and `pnpm dist` builds sign the app with an available signing certificate in your keychain when present, and fall back to a bundle-bound ad-hoc signature otherwise (or when `CSC_IDENTITY_AUTO_DISCOVERY=false`), which is required for macOS notifications.

GitHub Releases (`.github/workflows/release.yml`) sign and notarize the macOS build with a Developer ID Application certificate and an App Store Connect API key using the `CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_API_KEY`, `APPLE_API_KEY_ID`, and `APPLE_API_ISSUER` secrets.

## Branching

This repository uses Git Flow: `develop` is the default branch, where `feature/` branches start
and finish, while `main` holds only what has been released and is never committed to directly.

A `release/` branch is cut from `develop`, where release candidates are tagged and published as
`v<version>-rc.<n>` (`rc.1`, `rc.2`, …) while `develop` moves on. Finishing a release merges it
into `main` and `develop` and tags `main` as `v<version>`. A `hotfix/` branch starts on `main`
and finishes into both `main` and `develop`.

CI runs on pull requests and on pushes to `main`, `develop`, `release/*` and `hotfix/*`.
`release.yml` publishes a stable release only for a version tag whose commit is on `main`, and
a prerelease for one on `main` or a `release/*` branch.

## What it does

**Working with changes**

- Stage, unstage and discard whole files, single hunks or the lines picked in the diff,
  next to changes that are left as they are.
- Side-by-side and inline diffs with syntax highlighting and word-level highlights.
- Discard files, with an undo that brings back tracked changes.
- Amend the last commit; commit and push, or commit and pull, in one go.
- View any file as it is in the working tree or at any commit, its history and its blame.
- Edit a file in the app, from a diff's **Edit this file**, the file's menu or **Edit a file…**
  in the fuzzy finder, and save with `⌘S` / `Ctrl+S`. Its line endings and encoding are kept,
  unsaved edits are marked and survive switching views, and a file changed on disk in the
  meantime is asked about.
- Markdown files open rendered: tables, task lists, fenced code coloured as in a file,
  links to other files of the repository and images beside the document. **Source** shows the
  text instead.
- Filter the file lists by words of their paths. The bulk actions take the files shown.
- Read files whatever their encoding, UTF-8, UTF-16 or Windows-1252, and save them back in
  it or in another chosen in the file view.
- Ignore a file, every file with its extension, or its whole folder. The rule is written
  to the `.gitignore` at the root; for a file git already tracks, you choose whether to
  stop tracking it as well. The file itself always stays on disk.

![A commit's changes, side by side and with word-level highlights](docs/screenshots/commit-view.png)

**Branches and history**

- A virtualised commit graph with curved lanes, branch, remote, tag and stash
  labels, a working-directory row, and a search box. It scrolls smoothly through
  thousands of commits.
- Right-click or drag and drop: drag a branch onto another to merge, rebase or
  fast-forward; drag a commit onto a branch to cherry-pick or move the branch.
- Interactive rebase: reorder, squash, fixup, reword, stop to edit, or drop commits.
- A branch's menu, in the left panel or on its label in the graph, has the branch's actions and
  its tip commit's: edit the commit's message, drop it or move it down, revert it, reset to it,
  branch, tag or make a worktree from it, save it as a patch or apply a patch file, and push the
  branch and start a pull request of it in one go.
- Merge with a preview of the conflicts git expects, then resolve them in a
  three-way merge tool. Cherry-pick and revert, with the same conflict flow.
- Stashes, annotated and lightweight tags, remotes and linked worktrees.
- Squash the commits at the tip of a branch into one from their menu; the combined message
  is put in the commit panel to edit before amending. Deeper down, an interactive rebase does it.
- Submodules: add one, initialize it, update it to the recorded commit, open it in a tab.
- Hide a branch, tag, remote or stash to take its own commits out of the graph, or solo
  the few you want to see alone. Shared history stays, the repository is not touched,
  and the choice is kept for the repository.
- Undo and redo for commits, checkouts, merges, rebases, pulls, fetches and more.

| Resolving a conflict in the merge tool | Planning an interactive rebase |
| --- | --- |
| ![The merge tool](docs/screenshots/merge-tool.png) | ![The interactive rebase editor](docs/screenshots/interactive-rebase.png) |

**Around the repositories**

- The Launchpad: which of your repositories need attention, the pull requests
  waiting for your review, your own open ones, and the issues assigned to you, across
  GitHub, GitLab, Azure DevOps and Bitbucket alike.
- GitHub sign-in in **Preferences › GitHub**, two ways. **Sign in with GitHub** uses GitHub's device flow:
  opengit shows a code, opens github.com/login/device in your browser and puts the code on your clipboard, and
  once you approve it there opengit holds the token (scopes `repo`, `read:org`, `workflow`). **Sign in with a token**
  takes a personal access token you paste, for github.com or for a GitHub Enterprise Server, which needs one.
  The token is encrypted with the OS keychain through Electron's `safeStorage`, as the AI key is, in
  `github-accounts.json` in the profile's data folder; without a keychain it is kept in plain text, and Preferences
  says so. Sign out there to forget it; it stays valid on GitHub until you revoke it there. The device flow needs
  an OAuth App's client ID (with device flow enabled), set as `GITHUB_OAUTH_CLIENT_ID` in
  `apps/desktop/src/main/githubClient.ts` or given at run time as `OPENGIT_GITHUB_CLIENT_ID`; a build without one
  offers the token only.
- Git credentials from that sign-in: opengit's own git commands (fetch, pull, push, clone, submodules, LFS) are
  given the token for HTTPS remotes on the host it was signed in to, through a credential helper set in each
  command's environment (`GIT_CONFIG_COUNT`), which for that host replaces the helpers of your own configuration.
  Nothing is written to your `.gitconfig` or keychain, and git in a terminal, the built-in one included, goes on
  using your own credentials. Other hosts are left to your own helpers.
- GitHub pull requests with that token, through GitHub's API, or, for a host not signed in to in Preferences,
  through your own [`gh`](https://cli.github.com) login, which opengit then leaves to `gh`:
  list them, check out their branches (one from a fork too, or one whose branch is gone), and open new ones.
  The list takes GitHub's search syntax as a filter: `author:me label:bug is:merged`.
- GitHub Issues the same way: an **Issues** section listing those assigned to you or all of them,
  narrowed by GitHub's search syntax. Each opens in the app with its text and comments, and a branch can be
  made for it, named from its number and title. Comment on it, close or reopen it there, or open a new issue.
- GitLab through your own [`glab`](https://gitlab.com/gitlab-cli) login, on gitlab.com and on a server of your own
  that `glab` is signed in to: merge requests in the same panel, called what GitLab calls them, with the filter in
  the syntax of GitLab's own filter bar (`Label = bug`, `assignee:@me`, `Status = merged`); and GitLab issues in the
  same **Issues** section, with all that can be done with GitHub's there. opengit never handles a token here either.
- Azure DevOps through your own [`az`](https://learn.microsoft.com/cli/azure/what-is-azure-cli) with its Azure DevOps
  extension: pull requests in the same panel, narrowed as its list is (`status=completed`, `source=dev`), and work
  items in the **Issues** section, asked for in WIQL (`state=Done`, or a query of your own). A work item's
  description, kept as HTML, is shown as Markdown. A work item is moved to another state from those its
  type allows, as each project names its own.
- Bitbucket Cloud through its REST API, with the API token git already keeps for pushing over HTTPS: opengit asks
  git for it, uses it for the call at hand and keeps nothing. Pull requests in the same panel, with the filter in
  the API's own query language (`state = "MERGED"`, `destination.branch.name = "main"`, `author = me`). No issues:
  Bitbucket's API no longer has them. If you push over SSH, store a token for git first
  (`git credential approve`), with the scope `read:pullrequest:bitbucket`.
- Jira through your own [`acli`](https://developer.atlassian.com/cloud/acli/) login, wherever that tool is
  installed: a **Jira** section listing the work items assigned to you, or what a query in JQL brings. Each opens
  in the app by its key with its description and the discussion under it; comment on it, make a branch for it
  (named for its key and summary), or make a new work item in a project.
- Trello through its REST API, with your own API key and token given to the app as
  `TRELLO_API_KEY` and `TRELLO_TOKEN` in its environment (nothing is stored): a
  **Trello** section listing the open cards you are on, or what a search brings. Each
  opens in the app with its description and the comments under it; comment on it,
  archive it and bring it back, move it to another list of its board, make a branch
  for it, or make a new card in a board's first list.
- Fork a repository on GitHub from its remote's menu, the same way: the fork
  becomes `origin` and the repository it came from `upstream`.
- GitHub Enterprise Server, signed in to with a token in Preferences or with `gh`: a remote on such a server
  counts as GitHub, and is asked of there, with the account signed in on that server.
- GitHub Actions: the recent runs of the current branch's workflows, with how each ended,
  opened on GitHub by a click.
- The fuzzy finder (`⌘P` / `Ctrl+P`): jump to any branch, tag, commit, changed file or command.
- Workspaces that open several repositories together, and tabs for each.
- A built-in terminal with several shells, running in the repository. What you
  change there shows up in the interface at once. An external terminal or editor
  can be opened at the repository too, with your preferred app.
- Agent sessions: name a task and pick an agent, and opengit gives it a worktree
  of its own on a new branch named after the task, runs a setup command there
  such as `pnpm install`, and starts the agent in the terminal. The work at hand
  stays untouched, and the worktree list shows where an agent is running.
  Claude Code, Cursor, Codex, Antigravity CLI, OpenCode and GitHub Copilot are
  found when they are installed; any other command can be given instead.
- The **Agents** view of the left panel: every checkout of the repository on one list,
  with the agent sessions running in each, what they have changed, and how far the branch
  is ahead or behind. Start a session in a new worktree or in a checkout from its card,
  show a session's terminal, and remove a worktree when its agent is done.
- What a session is doing, where the agent can say: Claude Code is given hooks of the app's
  (a settings file beside your own), and its row shows it as it works: starting, on a task,
  the tool it is using, waiting for your permission, done, ended.
- Favorite repositories, kept above the recent ones and reached by number from the keyboard.
- Links of the form `opengit://repo?url=<address>&commit=<id>`, copied from the menus of a
  commit, a branch or a tag. Opening one shows what it names in the repository's copy, offers
  to clone it, or asks which copy to use.
- An activity log, in a tab of its own: every operation on the repository, and what the app did,
  with the time, how long it took, and what went wrong.
- A status bar along the bottom of the window, with the activity log, the keyboard shortcuts,
  the zoom (50% to 300%, kept for the next start) and the version.
- A diagnostic log on disk, for tracking down a bug: see [Diagnostic logs](#diagnostic-logs).
- Profiles, each a set of preferences, recent repositories, favorites and open tabs of its own, with
  a name and an email it can keep in your global `.gitconfig`. Make and switch them from the
  profile button at the top right or from Preferences › Profiles; switching restarts the app.
- A dark and a light theme, and preferences for the graph, diffs, git and tools.

**Optional**

- Git hooks: see which are installed, enable or disable them, edit their scripts.
- Commit signing with a GPG or an SSH key, set up in the preferences; a signed
  commit shows whether its signature holds.
- Gitflow: feature, release and hotfix branches off `develop` and `main`, started
  and finished from the left panel, with the names git-flow keeps.
- Git LFS: install it in a repository, and fetch, pull and push large files.
- SSH keys: generate one and copy its public key.
- AI assistance with an OpenAI-compatible endpoint (OpenAI, Ollama, LM Studio…)
  or Anthropic's Messages API: commit messages, commit explanations, pull request descriptions,
  and, in the merge tool, **Suggest a resolution**, which puts the whole file a
  model writes into the result for you to read, edit and save. Without a
  provider, commit and stash messages come from a local heuristic that works
  offline.

## Keyboard shortcuts

| Keys | Action |
| --- | --- |
| `⌘P` / `Ctrl+P` | Fuzzy finder |
| `⌘Z` / `Ctrl+Z`, `⌘⇧Z` / `Ctrl+Shift+Z` | Undo, redo |
| `⌘Enter` / `Ctrl+Enter` | Commit |
| `⌘F` / `Ctrl+F` | Search the commit history |
| `⌘S` / `Ctrl+S` | Save the file being edited |
| `⌘T` / `Ctrl+T`, `⌘W` / `Ctrl+W` | New tab, close tab |
| `⌘1`…`⌘9` / `Ctrl+1`…`Ctrl+9` | Switch to tab |
| `⌃⌘1`…`⌃⌘9` / `Ctrl+Alt+1`…`Ctrl+Alt+9` | Switch to favorite repository |
| `⌘O` / `Ctrl+O` | Open a repository |
| `⌘⇧L` / `Ctrl+Shift+L` | Launchpad |
| `⌘,` / `Ctrl+,` | Preferences |
| `⌘`` ` / `Ctrl+`` ` | Show or hide the terminal |
| `↑` `↓`, `⇧↑` `⇧↓` | Move and extend the selection in the graph |
| `Esc` | Back to the commit graph |

## How it is built

```
packages/core        @opengit/core: the git engine and the pure algorithms
  src/types.ts         the contract every part shares
  src/git/*.ts         thin, carefully parsed wrappers around the git command line
  src/graph, diff, merge, ...   pure code: lane layout, patch building, conflict parsing
apps/desktop         opengit, the Electron app
  src/main             the main process: IPC, settings, file watching, the git services, AI,
                       the diagnostic log (log.ts, logFile.ts)
  src/shared           the typed API both processes agree on
  src/preload          the only bridge exposed to the renderer
  src/renderer/src     the React interface
    state              stores and every git action the interface can start
    components         the commit graph, diff view, merge tool, code viewer
    views, panels, shell, ui
```

- The terminal is the one place with native code: it starts shells through
[node-pty](https://github.com/microsoft/node-pty). On macOS and Windows that
comes as a prebuilt binary; on Linux it is compiled when the packages are
installed, which needs `python3`, `make` and a C++ compiler.

- Markdown is rendered by [react-markdown](https://github.com/remarkjs/react-markdown)
with [remark-gfm](https://github.com/remarkjs/remark-gfm), which build the page's
elements themselves: whatever HTML a file contains is shown as text, never run.

The renderer has no Node access. It calls a typed API
  (`apps/desktop/src/shared/api.ts`) over a single IPC channel; the main process
  runs the matching functions.
- The engine uses the `git` on your `PATH` (the one you configure in the app),
  so hooks, credential helpers, LFS and aliases behave exactly as in a terminal.
  It reads machine-readable output (`--porcelain=v2 -z`, `--format` with record
  separators) rather than parsing what git prints to people.
- File watchers refresh the interface when anything changes on disk, including
  changes made in a terminal or by another tool.

## Tests

```sh
pnpm test       # unit tests: the engine against real throwaway repositories, and the pure algorithms
pnpm e2e        # end-to-end: drives the real app in Electron against throwaway repositories
```

The tests never touch your repositories or your git configuration: every
repository they create is temporary, with its own identity and no global
configuration. Nothing in them reaches the network, except an opt-in check of
the GitHub integration against the real service, which reads a public
repository through your own `gh` login. The GitHub, GitLab, Azure DevOps and
Atlassian command-line tools are stood in for by scripts that answer what the
real ones do, and Bitbucket's API, GitHub's API and sign-in, and a git server over
HTTP that wants GitHub's token, by servers on the machine, so the tests show
that opengit asks rightly and reads rightly; what those services themselves
answer has not been checked, as there was no account to reach them through.
Nothing a test opens reaches the system: under test the app writes down the
address it would have opened. All of it has been run on one system only, macOS
on Apple silicon. The opt-in check:

```sh
OPENGIT_LIVE_GITHUB=1 pnpm --filter opengit e2e tests/live-github.e2e.ts
```

What opengit has, and what tests stand behind each, is listed in
[docs/features.md](docs/features.md).

The screenshots in this file are taken from the real app by a test that builds a
small project for the purpose. It rewrites files in `docs/screenshots/`, so it
too only runs when asked to:

```sh
OPENGIT_SCREENSHOTS=1 pnpm --filter opengit e2e tests/screenshots.e2e.ts
```

Two of the end-to-end tests run against the app as it is packaged, and only when
that has been built:

```sh
pnpm --filter opengit package   # builds release/mac-arm64/opengit.app
```

## Diagnostic logs

opengit writes a detailed log to disk, meant to be read by you or by a coding agent
when something goes wrong. It is separate from the activity log, which is for
the user and kept in memory only.

**Where:** `<data folder>/logs/`, the data folder being Electron's `userData`:

| System | Folder |
| --- | --- |
| macOS | `~/Library/Application Support/opengit/logs/` |
| Linux | `~/.config/opengit/logs/` |
| Windows | `%APPDATA%\opengit\logs\` |

Under tests, or with `OPENGIT_USER_DATA_DIR` set, it is `$OPENGIT_USER_DATA_DIR/logs/`.

**Files:** one a day, `opengit-YYYY-MM-DD.log` for the default profile and
`opengit.<profile>-YYYY-MM-DD.log` for another, so that copies running side by
side in different profiles never write to the same file. When a file reaches
20 MB the day goes on in `…-YYYY-MM-DD.1.log`, `.2.log` and so on. Files from
before the last seven days (today among them) are removed, and so are a profile's
oldest once its files pass 500 MB together.

**Lines:** one event a line, which grep can find. After the time and level comes
the part of the app it is from, then a message, then the details as JSON:

```
2026-11-29T18:40:59.240+13:00 DEBUG [rpc] → #12 git.deleteBranch {"args":["/path/to/repo","no-such-branch"]}
2026-11-29T18:40:59.256+13:00 WARN  [git] git branch -d no-such-branch (failed) {"cwd":"/path/to/repo","exit":1,"durationMs":16,"stdoutBytes":0,"stderr":"error: branch 'no-such-branch' not found"}
2026-11-29T18:40:59.256+13:00 WARN  [rpc] ← #12 git.deleteBranch failed: error: branch 'no-such-branch' not found {"durationMs":16,"args":[…],"error":{"name":"GitError",…,"stack":"…"}}
```

What is written, under each part's name:

| Part | What |
| --- | --- |
| `app`, `process` | each start (version, Electron, platform, profile, data folder, git found), quitting, an exception or rejected promise nothing caught, a helper process that died |
| `rpc` | every call the interface makes of the main process: `→ #n` with its arguments, `← #n` with how long it took and the shape of the answer, or what went wrong with the whole error; and every event sent to the windows. Not the keys typed in a terminal |
| `git` | every git command: its arguments, folder, exit code, time, size of the output and git's stderr. A failure the app did not expect is a `WARN`, with the start of stdout too |
| `http` | every request over the network (GitHub, Bitbucket, Trello, the AI provider): address, status, time, and the start of the answer when it is an error |
| `github`, `gitlab`, `azure`, `jira`, `bitbucket` | every run of `gh`, `glab`, `az`, `acli` and `git credential`, as for git |
| `repos`, `terminal`, `chat`, `ai-backend`, `settings`, `store` | repositories opened and watched and what changed on disk, terminals started and ended, agent chat sessions and AI backend activity, settings files that could not be read |
| `window:n`, `console:n` | a page loading, failing to load or hanging, a renderer that crashed, and the page's console warnings and errors |
| `renderer:n:…` | from the page itself: errors nothing caught (with their stack), parts of the interface that failed to draw, operations that failed, and every error and warning shown to the user (`toast`) |

To find out why something failed, look for the `WARN` and `ERROR` lines near the
time it happened, then follow the call's `#n` back to its `→` line and the git
commands between the two.

Tokens, passwords, keys and credentials in addresses are replaced by `[redacted]`,
wherever they appear. Paths, branch names, commit messages and git's output are
written as they are, so a log can still say a good deal about your work: look
through it before you share it.

`OPENGIT_LOG_LEVEL` (`debug`, `info`, `warn` or `error`) sets how much is written;
the default is `debug`, everything. `OPENGIT_LOG_STDERR=1` also prints every line
to the terminal the app was started from, which is handy with `pnpm dev`.

## Notes

- Only macOS has been exercised. Windows and Linux are configured targets, not
  verified ones.

## License

MIT. The terms are in [LICENSE](LICENSE). Third-party attributions and licenses (including the BSD-2-Clause `coolname` port and dictionary data) are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
