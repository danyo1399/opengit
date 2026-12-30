# Features and what stands behind them

What opengit has, feature by feature, and what stands behind each: the tests
that drive it, and what no test shows.

## How to read this

| Mark | Meaning |
| --- | --- |
| **Tested** | An automated test drives the real thing: the app in Electron against a throwaway repository (`apps/desktop/tests/*.e2e.ts`), or the engine against real git (`packages/core/tests/*.test.ts`). |
| **Built, unverified** | It is in the interface, but no test drives it end to end. Where a unit test covers part of it, that is named. |

Some of what is tested reaches outside the computer, and the tests do not: the
GitHub, GitLab and Azure DevOps command-line tools, Atlassian's for Jira, and
an AI endpoint are stood in for by scripts that answer what the real ones
would, each written from what the tool documents or from what the service was
seen to answer; the APIs of Bitbucket and Trello, which the app calls over
HTTP itself, by a server on the machine. Those tests show that opengit asks the right thing and
reads the answer rightly, not that the service answers at all. The opt-in live
test below is what reaches GitHub itself; nothing reaches the others. And
nothing a test opens reaches the system: under test the app writes down the
address it would have opened, and the test reads that.

Everything was run on macOS on Apple silicon only. The end-to-end tests
create their own repositories with their own identity, so none of them
touches your own.

## Start here

| Feature | State | Evidence and notes |
| --- | --- | --- |
| Interface guide | **Tested** | `smoke`, `shell`, `repo`, `toolbar-overflow`, `commit-graph-pane`: tabs (with an application-level **Bots** launcher and busy/unread badge in the right-hand tab-bar strip), toolbar (with six top-right utility actions collapsing into a **More** menu when narrow), left panel, commit panel, and show/hide commit graph pane (`opengit.graph-hidden`, right-pane fill priority **Chat → Files → Commit details** with preserved saved widths, toolbar/`Mod+Alt+G`/View menu/Command Palette/graph-background controls, active/maximized terminal handling, and consumable graph-search reveal; `apps/desktop/tests/commit-graph-pane.unit.ts`). `repository` "the repositories open last time": they are reopened for as long as the setting is on, those the app was started with included. The commit graph colours lanes by column index with tip and follower shades for branches and tags (`packages/core/tests/graph.test.ts`, `apps/desktop/tests/graph-ref-labels.unit.ts`, `gallery-graph`). |
| Profiles | **Tested** | `profiles` (3 tests): a profile is made from the profile's button with a name, an author and an email, and written down with the repositories open at the time, which are opened the first time the app runs in it; choosing another restarts the app for real, and it comes back in that profile's own data folder; `packaged` "switching profiles restarts the packaged app in the other profile" follows a switch in the packaged app itself, which comes back as the same executable with the profile on its command line; each keeps its own theme, recent repositories and open tabs; a profile is changed from its page, and removed with its folder, while the one in use and the default one stay; one that no longer exists brings the app up in the default profile; with "Keep my .gitconfig updated" on, the profile's name and email are in the global `.gitconfig` before anything commits, and a commit made in the app is theirs. The names, the ids and the arguments of the restart: `apps/desktop/tests/profiles.unit.ts` (9). Several profiles need no subscription; a profile is shown by its initials, not by an avatar fetched for its email; nothing is kept per profile of integrations, as GitHub is reached through the user's own `gh` login, which the app does not store. |
| Integrations | | See [Git providers](#git-providers). |
| Command palette | **Tested** | The fuzzy finder (`⌘P`): `workflows` "the fuzzy finder jumps to a branch", `markdown` "Edit a file…" from it. |
| Keyboard shortcuts | **Tested** | `shell` (undo and redo in a text field), `terminal` (the terminal's keystroke, where the shell has every other key), `favorites` (favorites by number). |
| Preferences | **Tested** | `shell` (a graph setting), `tools` (hooks, LFS and SSH sections), `notifications` and `remote-web-push` (dedicated **Preferences › Notifications** section with default-off `System notifications` synced with the Notification Bell popover, provenance-based **Notification categories** filtering defaulting to user-initiated replies/completions including manual routines, explicit `notify_user` bot notifications including live Remote Web Push gating, and always-on warnings/errors while suppressing scheduled routine and bot-to-bot/automated/bot-launched CLI agent successes by default, Web Push readiness, VAPID contact subject, and live enlisted devices, plus cross-link from **Preferences › Remote Access**; unit coverage in `apps/desktop/tests/notifications.unit.ts`, `apps/desktop/tests/notifications-store.unit.ts`, `apps/desktop/tests/notifications-preferences.unit.ts`, `apps/desktop/tests/bots-window.unit.ts`, and `apps/desktop/tests/bot-notify-user.unit.ts`). |
| Themes | **Tested** | `shell` "switches between the dark and light themes". |

## Working with files

| Feature | State | Evidence and notes |
| --- | --- | --- |
| Add and delete files | **Tested** | `editing` "creates a file and opens it for editing", "deletes a file from its menu…". |
| Filter files | **Tested** | `file-filter`: every word of the filter must occur in a path, in any case; the counts and the bulk actions follow the files shown. |
| Cherry-pick | **Tested** | `diffs` "reverts a commit from its menu and cherry-picks one onto the branch", `workflows` "goes on cherry-picking when one of the selected commits has nothing to apply". |
| Committing | **Tested** | `repo` "commits staged changes and can undo the commit", `repository` "replaces the last commit, message and all, and undo brings the original back", `workflows` "commits and pushes in one go from the commit panel", and "commits and pulls in one go from the commit panel, bringing in what the remote received elsewhere". |
| Detached HEAD | **Tested** | `diffs` "checks out a commit, then returns to the branch". |
| Diff, file history, blame | **Tested** | `diffs`: "shows a file at a commit, who wrote each line, and its history", "switches the diff between side-by-side and inline", "keeps Windows line endings when staging a hunk". |
| Edit files | **Tested** | `editing` (9 tests): edit from a diff or the file's menu, save with `⌘S`, unsaved edits kept across views, asked about before staging, refused for files that are not UTF-8, a file changed on disk in the meantime is asked about. |
| Edit files: Markdown preview | **Tested** | `markdown`, `agent-chat`, `bots-origin-markdown`: YAML frontmatter cards (with invalid-YAML fallback), Mermaid diagrams (with theme sync, Source toggle, and error fallback), headings, lists, task lists, tables, fenced code coloured as its language, links to other files of the repository, external `http(s)` links routed through a centralized main-process opener shared with window-open requests (strict `http:`/`https:` allowlist aligned between renderer and main, control-character rejection, canonicalized URLs, single-launch platform handoff with macOS `{ activate: true }` and rejection-only `/usr/bin/open` or detached Linux `xdg-open` fallback while keeping Windows shell-only, sanitized diagnostics/RPC/activity logs omitting query strings/fragments/userinfo, and consistent error-toast reporting across Markdown and non-Markdown external-link callers; `apps/desktop/tests/external-links.unit.ts`), local `file://` links (percent-decoded with `#L...` fragments stripped, opened via the OS handler with error toasts on failure, while keeping unsafe/unsupported schemes stripped and inert), right-click link context menus (open, copy link URL / path, reveal in file manager, composed cleanly above message actions in Bot and Agent chat transcripts; `apps/desktop/tests/markdown-links.unit.ts`), images beside the file, a missing image said to be, the source a switch away. |
| Edit files: choose the encoding | **Tested** | `editing`: a file in Windows-1252 is known for that, edited, and saved back in it with the same bytes; a UTF-16 file with its mark and Windows line endings is read, edited and saved as UTF-16, then as UTF-8 once that is chosen. The encodings themselves against how Node writes them: `packages/core/tests/encoding.test.ts` (6). |
| Edit files: "Edit File" from the command palette | **Tested** | `markdown` '"Edit a file…" in the fuzzy finder opens the file picked for editing'. |

## Working with commits

| Feature | State | Evidence and notes |
| --- | --- | --- |
| Stage and unstage files | **Tested** | `diffs`: a hunk, a file, and part of an untracked file. |
| Stage selected lines | **Tested** | `diffs`: a picked line staged, picked lines unstaged next to a change that stays staged, a picked line discarded, and a pick kept while the diff is read again and reads the same, as it is when the repository is read over for a reason of its own. What reads the same: `sameDiff` in `apps/desktop/tests/renderer-utils.unit.ts`. Engine: `packages/core/tests/diff-patch.test.ts` takes every selection out of the index and out of the working tree, in three histories, one of a file ending without a newline. |
| Discard changes | **Tested** | `diffs` "discards a file change and undoes it", "stages one hunk, then discards the other", "discards all unstaged changes while keeping staged changes, and undoes it", "discards only matching unstaged files under a filter, and discards both staged and unstaged changes via Discard all changes with undo". |
| Ignore files | **Tested** | `ignore` (3 tests): the file, its extension or its folder; a tracked file asks whether to stop tracking it; a conflicted file gets the rule only. Engine: `packages/core/tests/ignore.test.ts` (13). |
| Squash | **Tested** | `squash`: the commits at the tip of the branch combined into one with both messages, which are then edited and amended; both undone. Only a consecutive line ending at the tip can be squashed this way, as the combined message is edited by amending that commit; deeper down, the interactive rebase does it (`workflows`). Which selections qualify: `apps/desktop/tests/squash.unit.ts`. |
| Stash | **Tested** | `workflows` "stashes uncommitted changes and pops them back"; `repository` on a stash that cannot be applied, and one that no longer fits. |
| Search commits | **Tested** | `workflows` "searches the commit history from the box above the graph"; `packages/core/tests/log.test.ts` for the engine's search. |
| Undo and redo | **Tested** | `history`: back through two actions in reverse order, each undone once, and forward again. Others each undo something of their own: a commit (`repo`), an amend (`repository`), a discard (`diffs`), a dropped commit (`workflows`), a squash and the message amended over it (`squash`), a deleted tag (`workflows`). |

## Working with repositories

| Feature | State | Evidence and notes |
| --- | --- | --- |
| Open, clone, initialize | **Tested** | `repository` (3 tests), from the welcome screen. |
| Activity log | **Tested** | `activity`, `activity-view-state`: opened from the status bar; each operation on the repository is listed as it happens with the time, what it was on and how long it took; a call that fails is listed with what went wrong; the application's own doings in their own log; the filter, Errors only toggle, row expansion, copy and clearing; with the extended setting on, the calls that only read are listed too. View state (selected scope, repository, bot filter, filter text, Errors only, expanded entry, per-log scroll offset and live-follow anchor, and open AI Request Inspector state) persists across tab switches within the active profile session without yanking scroll on live appends when scrolled up, reconciles stale selections gracefully, cleans up on clear/close, and resets cleanly on profile switch. Unit coverage: `apps/desktop/tests/activity.unit.ts` (6), `apps/desktop/tests/activity-store.unit.ts` (8). |
| Background jobs | **Tested** | `jobs` (4 tests): durable SQLite-backed background jobs service (`opengit.sqlite` schema v9 `jobs` table with nullable `created_by_kind`/`created_by_bot_id`/`created_by_name` provenance columns and creator indexes, preserving v8 data and deriving legacy rows) built on the shared durable queue core (`apps/desktop/tests/jobs.unit.ts`, `apps/desktop/tests/opengit-db.unit.ts`), plus the live **Background jobs** tab opened from the View menu next to Activity log (`Running`, `Queued`, and `Recent` sections, `All · Queued · Running · Failed` filter chips, **Show internal jobs** toggle defaulting off to hide internal `workflow.advance` slices with a hidden-internal empty-state hint and non-internal `bot.command`/`routine.fire` jobs visible by default, job descriptions, creator provenance `Created by <bot>` / `Created by you` / `Created by system` with long-name tooltips and deleted-bot/legacy fallbacks, descriptive workflow targets with unique run suffixes, readable redacted workflow failure summaries with warning-tone distinction, waiting reasons for scheduled/mutex jobs, and live Cancel/Retry actions over `jobs:changed`), with cross-restart queued survival, orphaned running job recovery, and graceful shutdown requeue. |
| Main-process event bus | **Tested** | `events` (2 tests): typed dot-namespaced main-process publish/subscribe event bus with wildcard patterns, per-topic ordered async delivery, subscriber error isolation with secret redaction, `once`/`waitFor`, bounded `recent()` inspection, opt-in SQLite durable topics and persistent `event_cursors` (`opengit.sqlite` schema v5) with restart catch-up, at-least-once cursor advancement, retention pruning, and a single explicit whitelist renderer bridge preserving existing `AppEvents` payloads (`repo:changed`, `bots:list`, `events:batch`, `jobs:changed`, etc.). Unit and bridge coverage: `apps/desktop/tests/events.unit.ts` (16 tests). |
| Status bar | **Tested** | `status-bar` (2 tests): the activity log, the keyboard shortcuts and the about box opened from it, and the version shown; the zoom picked from its menu, which rises above the bar with the current zoom checked, stepped with `⌘=` and `⌘-`, reset from the View menu, and kept for the next start. |
| Diagnostic log | **Tested** | `logging`: a call, the git command it ran and its answer, a call that fails with git's own words, and a line from the page are written to the day's file in the profile's data folder, a secret in it kept out. The files, their days, parts and the week they are kept, and what is kept out of a line: `apps/desktop/tests/log.unit.ts`. |
| Favorite repositories | **Tested** | `favorites`: starred above the recents, opened by click and by `⌃⌘1`…`⌃⌘9`, kept for next time, removed again. |
| Branch, merge, rebase | **Tested** | `repo`, `diffs`, `workflows`: checkout, create, rename, delete, fast-forward, a merge conflict resolved and one aborted, a rebase stopped on a conflict and carried on. |
| Fork | **Tested** | `github`, with a stand-in for the CLI: offered for a remote on GitHub and not for another; asked as `gh repo fork <repository> --remote` from inside the repository, so that the fork becomes `origin` and the remote before it `upstream`; both are then listed. A fork made on GitHub itself is not exercised, as it would leave a repository behind under the user's account. |
| Git hooks | **Tested** | `tools`: a hook added in the app is run by git and refuses a commit; switched off and on; edited. Engine: `packages/core/tests/hooks.test.ts`. |
| Hide and solo | **Tested** | `hide-solo` (3 tests): hide a branch, a whole remote or all tags; solo; show again from the mark, the menu, the section header or the graph; kept for the repository; a rule for a deleted branch is dropped. Logic: `apps/desktop/tests/ref-visibility.unit.ts` (9), and git's `--exclude` against real git in `packages/core/tests/log.test.ts` (3). |
| Interactive rebase | **Tested** | `workflows`, each of the six things a plan can do with a commit: "rebases interactively: squashes the last two commits into one", "…a fixup folds a commit into the one above it and drops its message", "…a reword gives a commit a new message and nothing else changes, and undo brings the old one back", "…stops at a commit so it can be amended, then goes on with what was made of it" (paused with the commit in the working tree, as the banner says, and not a failure; amended through the commit panel, then continued), and "drops a commit with an interactive rebase, then undoes it". |
| Deep linking | **Tested** | `links`: the link to a commit, a branch and a tag is copied from its menu; a link opens the repository it names, found among those opened before by its address however the address was spelled, on the commit, the branch's tip or the tag; a repository never opened brings up the clone dialog with the address filled in; with several copies, a choice of which. The links themselves: `apps/desktop/tests/links.unit.ts` (5). The app declares the `opengit` scheme and takes links from the system's URL event and from a second launch; only the launch itself can be driven by a test, so a click on a link in another program is not exercised. |
| Push, pull, fetch | **Tested** | `workflows`: "pushes a commit, then pulls one the remote received elsewhere", "offers a force push when the remote has moved on", "pulls a remote branch into the current one from its menu", and the toolbar's Fetch. |
| Pull requests: the list | **Tested** | `github`, with a stand-in for the CLI: the panel's list with a draft, one waiting for the user's review and one that conflicts; the Launchpad's sections. What the real `gh` returns: the opt-in live test. The same panel serves GitLab and Azure DevOps: `gitlab`, `azure`. |
| Branch menu | **Tested** | `branch-menu`: a branch label offers the branch's own actions and those of the commit at its tip; a commit message edited, a commit moved down from its row and the tip dropped, each replaying the commits above it; the tip saved as a patch, and a patch file applied to the working tree. `github` "pushes a branch from its label in the graph and starts a pull request of it": pushed, with an upstream, before the form opens from the branch as the remote names it. Which commits can be rewritten: `apps/desktop/tests/rewrite.unit.ts`. |
| Pull requests: creating one | **Tested** | `github`, `gitlab`, `azure`, `bitbucket`: the form is filled in from the branch and gone through with, and what each service is asked is checked flag by flag, or field by field, with a stand-in answering. Going through with it for the first time found that no base branch was ever submitted, on every service, as the form showed its first choice without holding it; that is fixed and is what the tests now look for. No test creates one on a real service: that would leave a pull request behind, which is not the tests' to do. |
| GitHub Issues | **Tested** | An **Issues** section in the left panel: the open issues assigned to you, or all of them, narrowed by GitHub's own search syntax for issues (`is:closed` becomes the state asked for); one opened in the app with its state, labels, assignee, its text rendered and the comments under it; a branch made for it, named from its number and title; a comment added, an issue closed, reopened, created, and permanently deleted (with confirmation from the issue view or context menus via GitHub's GraphQL `deleteIssue` mutation, including `gh api graphql` fallback). `github` with a stand-in for the CLI, which keeps what was done to an issue. What GitHub itself returns: the opt-in live test (2 tests, read-only). A comment, a closing, a reopening, a new issue or a deletion is made on GitHub for real by no test, as each would mutate a repository. The reading of a filter and the naming of a branch: `apps/desktop/tests/file-filter.unit.ts`; issue deletion: `apps/desktop/tests/github-auth.unit.ts` and `apps/desktop/tests/issue-delete.unit.ts`. |
| Checking a pull request out | **Tested** | `github`, `gitlab`, `bitbucket`, and `azure` in part: from its menu, as it is on the remote. Where its branch is on no remote, as for one from a fork or one whose branch is since deleted, fetched from the ref the service keeps for the change itself (GitHub's `pull/N/head`, GitLab's `merge-requests/N/head`) into the place its branch's remote-tracking ref would be, then checked out. The fetch is answered by a stand-in for the service's git server on the machine, which git is told to reach through as through a proxy, so that no request leaves the computer and the remote still shows the service's address. Not on Azure DevOps or Bitbucket, which keep no such ref for a change from a fork: there a branch must be on a remote. |
| Pull request filter syntax | **Tested** | `github`, with a stand-in for the CLI: a filter in GitHub's search syntax narrows the list and is handed on as typed; `is:merged` becomes the state asked for. `gitlab`: the filter is in the syntax of GitLab's own filter bar (`Label = bug`, `assignee:@me`, `Status = merged`), each attribute becoming the option `glab` takes for it, and what that bar filters by but the tool has no option for is said so under the list rather than dropped. `azure`: by what its list filters by, named as its tool names them (`status=completed`, `source=dev`, `target=main`); other words are looked for in titles. `bitbucket`: the filter is the API's own query language as typed (`state = "MERGED"`, `destination.branch.name = "main"`, `author = me`); other words are looked for in titles, and a comparison on a field the service does not define is too, as it would have the whole query refused. The reading of a filter: `apps/desktop/tests/file-filter.unit.ts`, `apps/desktop/tests/gitlab.unit.ts`, `apps/desktop/tests/azure.unit.ts`, `apps/desktop/tests/bitbucket.unit.ts`. |
| Submodules | **Tested** | `tools`: listed, initialized, opened in a tab, added from its address, and updated to the commit the parent records. Engine: `packages/core/tests/submodule.test.ts`. Not built: a prompt to initialize them after cloning (the clone dialog has a box for it), and automatic updates. |
| GitLab Issues | **Tested** | In the same **Issues** section, for a repository on GitLab: those assigned to you, or all of them, narrowed by GitLab's own filter syntax (`Status = closed` becomes the state asked for); one opened in the app with its description and the comments under it, GitLab's own bookkeeping notes left out; a comment added, an issue closed, reopened, created, and deleted (with confirmation via `glab api --method DELETE`, unit-tested in `apps/desktop/tests/gitlab.unit.ts` and `apps/desktop/tests/issue-delete.unit.ts`), and a branch made for it. `gitlab` with a stand-in for the CLI (2 tests). **Not checked against a real GitLab**, for the reason given under GitLab below. |
| Tags | **Tested** | `workflows`: created from the commit view, pushed to the remote, deleted, and the deletion undone. |
| Terminal | **Tested** | `terminal` (3 tests): runs in the repository, several shells, shown and hidden from the keyboard. |
| Worktrees | **Tested** | `workflows` "adds a linked worktree and opens it in a tab"; `agents` and `hide-solo` work in them too. |

## Workspaces

**Tested** — `tools` "groups repositories and opens them together", and removes one again.

## Launchpad

**Tested** — every recent repository by the service it is hosted on, and each
of those asked for what its repositories have, with stand-ins for the CLI
tools and for Bitbucket's API: `github` "the Launchpad gathers the
repositories, the pull requests and the issues", `gitlab` "the Launchpad
gathers the repository, its merge requests and its issues", `azure` "the
Launchpad gathers the repository, its pull requests and its work items", and
`bitbucket` "the Launchpad gathers the repository and its pull requests, and
lists no issues, as the API has none": the pull requests waiting for the
user's review, the user's own, and the issues assigned to them, the most
recently changed first whichever service they are on. A service that cannot be
used for its repositories says why once, and the others are still listed. A
service without issues, as Bitbucket, has no section of issues. The only part
that reaches GitHub itself is the opt-in live test.

## AI assistance

A custom endpoint's model IDs need not be remembered: the add-endpoint dialog
accepts an empty Model ID, and the endpoint card's **Fetch models** asks the
server for its list (`GET …/models` in each wire form, with the endpoint's own
key and headers). Endpoints can serve hundreds of models and only a handful is
usually wanted, so the fetch opens a picker instead of adding anything: the
listed models appear with a filter box, nothing pre-checked, and only the
selected ones are added. `ai` adds an endpoint with no model ID, fetches the
list from the stand-in endpoint, has the picker refuse an empty selection and
then adds the chosen model as the default; the request shape and its failure
handling: `apps/desktop/tests/ai.unit.ts`.

Built-in Pi SDK providers restore their last cached catalog from the active
profile's `agent-runtime/models-store.json` at startup (including offline,
without touching `~/.pi/agent`) and refresh configured built-in provider
catalogs in the background through Pi's `ModelRuntime` with bounded timeouts
while keeping custom-provider discovery unchanged. **Preferences › AI** exposes
a manual **Refresh catalog** action that forces a fresh catalog check alongside
non-blocking refresh status, retains the previous cached or bundled catalog on
failure or timeout, updates Preferences, Agent chat, and Bots live, and
preserves provider overrides (`baseUrl`, custom HTTP headers), user-added
models, and custom endpoints across refreshes and restarts
(`apps/desktop/tests/pi-model-catalog-refresh.unit.ts`, `apps/desktop/tests/ai.e2e.ts`).

**Tested** — in both forms the app speaks, the OpenAI-compatible endpoint and
Anthropic's Messages API, against a stand-in for each: `ai` has the commit
message written from the staged changes, the commit made with it, and the
commit explained; `github` "offers a description of a new pull request written
by the AI endpoint from the commits and the change … and creates it with
that", asked with the branch's commits over its base and the latest change,
and put in the form to be edited before the pull request is created with it;
and `workflows` "suggests how to resolve a conflicted file from the AI
endpoint … to be read, edited and saved as the resolution", where the merge
tool's **Suggest a resolution** puts the whole file the model writes into the
result, and the user reads, edits and saves it. Each runs twice, once through
each form. The stand-in for Anthropic's form is strict: it answers only a
Message as the service's reference has one, `POST /v1/messages` with an
`anthropic-version` header, the key in `x-api-key` or as `Authorization:
Bearer`, a `model`, a `max_tokens`, a `system` string and one user message,
and it refuses a request in the other form's shape, as a system prompt among
the messages; each test checks that nothing was refused. Its answer carries
the text in a block of type `text` after one of another type, and only the
text is read. Driving it settled the headers by the reference: the key in
both forms it has documented for the Messages API. Driving the merge
suggestion for the first time found that every answer was trimmed as a
message is, so a proposed file lost its last line ending before it was saved;
a file is now returned as it was written, ending as the file being resolved
ends (`apps/desktop/tests/ai.unit.ts`). The offline suggestions are
unit-tested (`apps/desktop/tests/main-utils.unit.ts`). Not driven by any
test: nothing in this section — but no real endpoint has been reached, as
that takes an account.

An agent chat session can be forked: its row's **Fork session…** copies the
session's history into a new one in the checkout chosen in the dialog, named
after the session it came from or as typed, and opens that checkout with the
copy shown; the session it came from stays as it was. `agent-chat` "forks a
session into another workspace with its history, leaving the source where it
was" drives it through the interface. The copy itself is a new session file
rooted in the target checkout and linked to the one it came from, with the
source file untouched, and a run in progress or a checkout whose folder is
gone is refused: `apps/desktop/tests/ai.unit.ts` and
`apps/desktop/tests/agentChat.unit.ts`.

A folder in the working-tree File Explorer can start a folder-scoped built-in
Agent Chat via **Start a new agent chat here**: each invocation opens a fresh,
empty, uncommitted draft rooted at that folder's absolute path (without
changing the repository tab, branch, or worktree, auto-sending, or attaching
folder context, and keeping **Add to chat** independent). Checkout ownership
(`checkoutPath`) is tracked separately from execution `cwd`, so folder sessions
appear in the owning repository's session list with a relative-folder badge and
header tooltip without leaking nested submodule or nested linked-worktree
sessions, repository-relative attachments resolve against `checkoutPath`
without double-prefixing, Markdown relative file links resolve against session
`cwd` first then the repository root, ignored folders and valid in-repo
directory symlinks are allowed while `.git` and checkout-escaping paths are
rejected, worktree removal relocates folder sessions with original folder
metadata, and sessions whose folder later disappears open read-only with a
**Fork** action (`apps/desktop/tests/agent-chat-folder-cwd.unit.ts` and
`apps/desktop/tests/agent-chat-folder-cwd.e2e.ts`).

**Bots** (**Tested**): persistent, profile-scoped AI assistants hosted in a
dedicated, singleton, responsive Desktop **Bots** window (`Bots — opengit` for
a single profile, `Bots — <profile>` when multiple profiles exist; `360 px`
minimum width, profile-scoped persisted bounds clamped to active displays,
independent primary/Bots close lifecycle, wide `>= 768 px` resizable sidebar +
detail split with empty detail placeholder and right-pane Skill Library vs
narrow `< 768 px` single-column list ↔ detail navigation, overlay-first
`Cmd/Ctrl+W`, focused-window menu dispatch, profile-wide theme/zoom sync,
primary-window recreation for cross-window navigation and `opengit://` deep
links, and main-process focused-window OS notification suppression/deep-link
routing; `bots-window`, `apps/desktop/tests/bots-window.unit.ts`), launched
from the primary tab bar's **Bots** button (with busy/unread badge), the
Welcome view's **Open Bots window** launcher, the Application/**View** menus,
and the Command Palette (no repository or Welcome side panels). Bot chat hides thinking traces and
non-interactive tool-call chips by default for a clean conversation view while
keeping working indicators, abort controls, pending approval cards, denied
approvals, and failed approval results visible; a per-bot persisted **Show
thinking & tool calls** toggle in the bot header and menu reveals the full persisted
thinking blocks and tool-call chips independently of Agent Chat's minimal view.
Each profile stores bot metadata,
per-bot trace-visibility settings, transcripts, external-content FTS5 search indexes,
and per-bot knowledge (rules and skills) in `bots.sqlite` (WAL mode, cascading `bot_messages`,
`bot_knowledge`, and `bot_attachments`) alongside per-bot home folders under `bots/<botId>/{AGENTS.md, chat-history.jsonl}` (no `pi/` directory).
`AGENTS.md` is atomically generated from SQLite on create and update (write-first
so a failed write aborts the update), serving as the bot's sole instruction
source (loaded home-only with no ancestor/global discovery) with its identity
intro (including optional custom section context in YAML frontmatter `section`
and intro text, inherited by sub-bots from their root parent, omitted when
Ungrouped, never rendering `Pinned`, and atomically refreshed with content-diff
and failure isolation when moving bots, renaming sections, or deleting
sections), home-folder note, `## About` heading describing the bot (with legacy `## Profile` parse compatibility and startup refresh, backed by schema v19 `bots.about`), `## About the user` heading describing the profile user (`AppSettings.userContext`: optional trimmed display name omitted when blank, required IANA timezone defaulting to the resolved system timezone or `UTC` and stored per profile, and optional free-form plain-text/Markdown `aboutMe` block up to 4,000 characters rendered after the timezone bullet when non-empty and omitted without extra blank lines when blank, shared by all bots including sub-bots without rendering current time or UTC offsets), and bot-facing `## Chat history`
reference to `chat-history.jsonl` (without duplicating those in the app-added
system prompt), while keeping frontmatter unchanged. Sessions are created lazily
on the first message at the single fixed `<botHome>/chat-history.jsonl` path
using the bot ID as session ID with `cwd` set to the bot home folder; existing
bots with legacy `agents.md` or DB-recorded `pi/*_<botId>.jsonl` files lazily
migrate per bot on first access (with legacy fallback if migration fails).
Messages support Teams/WhatsApp-style quote replies persisted in the
payload JSON and sent as model context, and the UI transcript survives restarts
even if `chat-history.jsonl` is removed. Long-lived sessions rely directly on Pi SDK's built-in near-full auto-compaction (`enabled: true`, `16,384` reserve tokens, `20,000`-token verbatim recent tail, matching Agent Chat; **Edit bot** and **Edit sub-bot** expose editable Name, About, Appearance, Model/CLI, and MCP controls plus a read-only **Bot ID** row with one-click **Copy** beneath Name without compaction overrides — `apps/desktop/tests/bot-edit-id.unit.ts`, `bots`, `bots-sub-bot-detail`), tabbed profile-level bot preferences in **Preferences › Bots** (**About me** for `AppSettings.userContext` name, searchable/validated IANA timezone, and multiline 4,000-character **About you** textarea with character counter, secrets hint, blur-save, Escape-revert, over-limit rejection, and best-effort content-diffed `AGENTS.md` refresh across all bots; **Idle compaction** for `AppSettings.bots`: default 60 min idle threshold where `0` disables, 100,000-token floor, proactive idle compaction enabled by default with live timer sync and no restart required, plus lazy compact-on-resume fallback, evaluated against a dedicated persisted per-bot idle-compaction anchor (`bots.sqlite` schema v26 `bots.idle_compaction_anchor_at`, backfilled from `last_message_at` and surviving idle live-session disposal and app restarts) that only user-origin turns, interactive direct/channel bot-origin turns, and successful compactions reset — excluding automated system-origin wakes (routines, background-job completions, CLI-agent watch wakes, and channel-settle notifications) so frequent automated wakes cannot starve idle compaction while still updating UI activity timestamps and capping compaction to at most once per threshold interval with per-anchor failed-attempt guards and CLI-backed bot exemption — alongside durable facts/preferences summary instructions, prompt queueing behind compaction, and non-blocking failure fallback without rewriting `AGENTS.md`; and **Diagnostics** for local full AI exchange capture and independent lightweight AI usage/cost metrics recording), plus a manual **Compact now…**
bot-menu action (with optional focus instructions and `compaction_start` /
`compaction_end` notices) that appends compaction entries to the same `chat-history.jsonl` file while keeping
SQLite history intact; SQLite FTS5 BM25 and structured-filter retrieval tools
(`bot_search_history` with optional `role`, `kind` excluding `thinking`, exact case-insensitive `toolName` backed by schema v13 `bot_messages.tool_name`, inclusive ISO 8601 `from`/`to` local-date or timestamp bounds, optional `query` newest-first filter mode, attachment `created_at` date filtering, and message-level attachment suppression; plus `bot_read_message`) run without prompting
to recover pre-compaction messages and tool outputs (excluding thinking); and
agent-driven rule tools (`add_rule` with upsert deduplication and
500-entry LRU pruning scoped to rules, `list_rules` with `#id` output, bot-scoped
in-place `update_rule(id, content)` preserving `#id`, `created_at`, and
`source_message_id` while updating `updated_at`/`last_used_at` and FTS5,
rejecting missing/invalid/cross-bot IDs, empty content, and duplicate-content
collisions naming the conflicting `#id` without partial mutation, treating same
normalized content as an idempotent no-op without rewriting `AGENTS.md`, and
running under `retrieval` as `mutating: true`, `readOnlySafe: false`,
`approval: 'none'` with `scope: 'bot'` auditing and shared MCP bridge exposure,
and bot-scoped `remove_rule`) render saved rules in stable `updated_at DESC, id DESC` order
(capped at 50 items and 4,000 tokens with a truncation note) into each bot's
`AGENTS.md` `## Rules` section and refresh the file best-effort on rule
changes (`apps/desktop/tests/bots-rules.e2e.ts`, `apps/desktop/tests/remote-web-rules.e2e.ts`), while skill tools (`list_skills`, `get_skill` with first-class `scripts` list and attachment
manifest pointing to `run_skill_script` / `bot_read_attachment`, `add_skill` with shared Agent Skills slug, single-line ≤1,000-char
description normalization/validation, content validation, upsert-by-name, and atomic bot-managed `attachmentIds`/`removeAttachmentIds` linking/removal, `remove_skill` with cascade file cleanup, and sandbox tool `run_skill_script` for executing `.sh`/`.bash`, `.ps1`, `.py`, and `.js`/`.mjs`/`.cjs` skill scripts via literal argv inside a staged temporary workspace with controlled environment, 30s default / 120s max timeout, 64 KiB per-stream output cap, read-only blocking, workflow ineligibility, and bot-scoped activity auditing) store reusable
skills whose concise descriptions render verbatim into each bot's `AGENTS.md`
`## Skills` catalog (`updated_at DESC, id DESC`, capped at 50 skills / 4,000
estimated tokens with whole-line inclusion and an overflow note, refreshing
best-effort on UI, Remote Web, and bot skill metadata/content mutations while skipping `AGENTS.md` rewrites on attachment-only updates, keeping full
instructions and optional skill-owned attachments in `bot_attachments.knowledge_id`
on demand via `get_skill` with cascade file cleanup, visibly distinguishing script attachments with runtime badges in the Knowledge skill detail and editor views, and retaining legacy >1,000-char
descriptions with an editor warning until shortened); users can search, filter (`All · Rules · Skills`),
open skills in a rendered GFM Markdown detail view (via clickable/keyboard-accessible
skill rows or the `…` **View** action, showing description, linked attachments,
safe Markdown rendering, **Back to Knowledge** preserving list filter/search/expanded
state, **Edit** returning to rendered detail on save, and confirmed **Remove**,
while rules stay compact rows), author/edit skills with attachments in a
full-height editor (remaining-height instructions textarea with pinned validation
and Save/Cancel footer), jump to bot-created source messages, and remove items from the unified Bots pane **Knowledge** panel. Bots also support per-bot durable long-form Markdown **Memory** documents (`bot_knowledge` with `kind = 'memory'`, NFKC/whitespace-normalized per-bot title uniqueness, optional summaries, `bots.sqlite` schema v30 normalized `bot_knowledge_tags` and `bot_knowledge_tag_links` tables with cascading deletes and cross-bot/non-memory link rejection, explicit-join tag filtering separate from FTS5, shared code-aware `[[Title]]` / `[[Title|Display Label]]` wikilink scanning/rendering skipping fenced/inline code, Bash `[[ ... ]]`, and JS arrays, atomic cross-document wikilink rewriting on rename, six dedicated retrieval tools `save_memory` / `list_memories` / `get_memory` / `remove_memory` / `list_memory_tags` / `manage_memory_tags` available identically to Pi and CLI-backed bots under self/owned-direct-sub-bot authorization without injecting memory content into `AGENTS.md` or rewriting `AGENTS.md` on memory mutations, and full Desktop + Remote Web **Memories** filter, Memory/Tag CRUD, tag filtering, unresolved-link state, internal wikilink navigation, and synchronized `bots:knowledge` broadcasts; `apps/desktop/tests/bot-memory-documents.unit.ts`, `apps/desktop/tests/bots-memory-documents.e2e.ts`, `apps/desktop/tests/remote-web-memory-documents.e2e.ts`). Reusable skills can also be authored in a profile-level **Skill Library** (`bots.sqlite` schema v27: `profile_skills`, profile-owned `profile_skill_attachments` stored outside per-bot directories with SHA-256 deduplication and ref-counted cleanup, `profile_skill_sources`, `profile_external_skills`, and per-bot tri-state `bot_skill_inclusions`) and included by reference in any bot or sub-bot across Desktop and Remote Web, with per-skill **Include in all bots** (applying automatically to existing and future bots/sub-bots with per-bot `inherit`/`include`/`exclude` overrides and preserving explicit choices on flag-off), atomic effective-name collision blocking across local/library/external namespaces, one-way **Copy to Skill Library** and **Duplicate to bot**, delete-impact counts/detachment, **New conversation** and bot-deletion preservation, read-only **External skill sources** (auto-registering `~/.agents/skills` when present plus user-added folders, opt-in inclusion with trust warnings, bounded recursive file manifests, real-path containment, binary non-inlining, folder-preserving temporary staging supporting scripts/shebangs/executables without mutating source files, degraded-DB read-only viewing, and Pi's native skills loader kept disabled via `noSkills: true`), source-aware collision-safe skill analytics (`Local` / `Library` / `External` badges and deleted/missing snapshots), passive next-turn stale-skill notices (`bots.sqlite` schema v29 `bot_loaded_skills`, shared content+manifest fingerprinting, self-only `get_skill` load tracking, self `add_skill`/`remove_skill` exemption vs owner-targeted sub-bot notifications, external disk-ahead DB cache refresh with strictly DB-only turn checks, unified Pi and CLI `<turn-instructions>` user-message compact capped notices (parsed by AI Request Inspector while keeping Pi's system prompt immutable across turns for prompt-cache stability, with zero wakes/metrics/transcript rows), deferred acknowledgment with retry on failure/abort and mid-turn `get_skill` refresh suppression, and atomic clearing on New conversation, successful Pi/CLI compaction, and bot deletion; `apps/desktop/tests/bot-stale-skill-notices.unit.ts`), and sanitized Remote Web REST/SSE (`bots:skill-library`) parity (`apps/desktop/tests/bot-skill-library.unit.ts`, `apps/desktop/tests/bots-skill-library.e2e.ts`, `apps/desktop/tests/remote-web-skill-library.e2e.ts`). Bot tools run on a formal tool registry
(`BotToolRegistry`) with permission categories (`sandbox`, `retrieval`,
`communication`, `opengit-read`, `opengit-action`, `agent-management`), default
approval policies, shared `BotToolContext` (`{ botId, profileIdentity, emit,
signal }`), SQLite-persisted per-tool per-bot `"always"` approvals
(`bot_tool_approvals`), per-bot tool call audit rows in `bot_messages`, and
`scope: 'bot'` activity-log auditing for mutating actions (viewable under the Activity log's **Bots** scope).
Bots can send explicit, asynchronous direct bot-to-bot messages headless via `message_bot(botId, text, attachments?, quotedMessageId?)` and `respond_to_message(text?, attachments?, quotedMessageId?, noResponse?)` (`communication` category; never appending channel events): top-level bots may direct-message their own direct sub-bots or other top-level peer bots across channels, while sub-bots may direct-message their channel owner or any external top-level peer bot (rejecting sibling sub-bots with a `post_channel_message` hint and foreign sub-bots as generic not-found), and top-level bots may reply via `respond_to_message` to an active inbound direct message from an existing foreign sub-bot without gaining discovery or unsolicited `message_bot` access. Successful direct sends (delivered or queued, across both Pi-backed and CLI-backed bots, excluding `post_channel_message`, `respond_to_message({ noResponse: true })`, and failed/blocked calls) also persist first-class structured outgoing direct-message rows (`outgoing_bot_message`) in the sender bot's `bot_messages` transcript (without requiring a schema migration, without backfilling legacy tool rows, and without altering Pi/CLI model context or communication guards), rendered in Desktop Bot chat, Remote Web Bot chat, and the read-only channel participant transcript drawer as right-aligned sent-message bubbles (visually distinct from human user bubbles) with recipient avatar and live-resolved **To \<Recipient\>** header (with snapshot/ID fallback), full untruncated Markdown text, jumpable sender-local quote blocks, sender-local attachment previews/chips (sanitized over Remote Web), timestamp, delivery status (**Delivered** vs **Queued behind active run**), copy/pin/quote actions (with mutating actions suppressed in the read-only drawer), always-visible rendering independent of **Show thinking & tool calls**, suppression of the linked generic tool chip while preserving the originating tool row in SQLite/FTS/metrics/inspector and keeping failed/unlinked/legacy tool rows visible, full FTS/search/`bot_search_history`/`bot_read_message`/pin/`quotedMessageId` support, and **New conversation** clearing (`apps/desktop/tests/bot-outgoing-direct-messages.unit.ts`, `apps/desktop/tests/bots-outgoing-direct-messages.e2e.ts`). Direct bot-origin turns record `origin` and chain metadata in `bot_messages`, expose the recipient bot's persisted local `message #<id>` in the bot-origin inbound prompt wrapper across direct, queued, and steered deliveries, optionally attach a server-built, sanitized, bounded (≤240 char) quote of an earlier quotable message from the sender bot's own transcript (validated pre-delivery without waking the target or consuming budget on invalid/foreign/non-quotable IDs, carrying sender-local `sourceBotId` and quoted author bot ID/name snapshot with live-name resolution and snapshot fallback, resolving relative prompt attribution to the user / receiving bot / other bot, and rendering cross-bot quote attribution in Desktop and Remote Web transcripts without broken jump actions for sender-local IDs while preserving same-transcript user quote jumps), wake target bots lazily without an open chat pane with per-bot serialization, render Teams-style `"from <BotName>"` attribution with sender avatars and distinct muted system-origin cards whose bodies (for both incoming bot-origin messages and non-routine system-origin messages such as CLI agent watch wakes, coalesced watches, background-job completion wakes, and channel-settle notifications) render Markdown on Desktop (including the read-only channel participant transcript drawer) and Remote Web reusing the existing Markdown renderers, link handling/sanitization, code-block copy, preserved line breaks on plain multi-line messages, and raw-Markdown message Copy while keeping human user messages, routine-trigger bodies, and status notices plain text (`apps/desktop/tests/bot-origin-markdown.unit.ts`, `apps/desktop/tests/bots-origin-markdown.e2e.ts`), surface unread badges and notifications, enforce mandatory loop guards (profile-configurable hop depth cap defaulting to 5 with `0` = unlimited in **Preferences › Bots › Communication** and live settings sync, two-bot multi-turn continuations `A → B → A → B` allowed within hop/budget caps on both direct and channel messaging while stopping multi-bot forwarding rings, per-post channel fan-out cap defaulting to 10 woken recipients, atomic N-recipient call/token debits against rolling hourly per-bot budgets, and active-turn prompt guidance), and enforce a pending response obligation via Pi SDK's `agent_before_settle` (and CLI-backed `beforeSettle`) boundary hook with bounded reminder retries (max 2, exempting aborted/errored/shutting-down turns, routine/system wakes, user prompts, and direct `respond_to_message` replies) for both direct **requests** (`message_bot`, requiring explicit `respond_to_message` reply or `{ noResponse: true }` and creating a sender `direct_wait` task, whereas direct **replies** via `respond_to_message` carry backward-compatible `directKind: 'reply'` and structured `replyTo` correlation with optional response context and no reminders or reciprocal `direct_wait`) and channel **messages** (`post_channel_message` / `respond_to_channel_message` deliveries, requiring every woken recipient to call `respond_to_channel_message({ text?, attachments? })` or `{ noResponse: true }` and creating an independent per-recipient `channel_wait` task; plain assistant text never auto-publishes or satisfies the obligation) with zero automatic replies or `sub-bot-settle` notifications for direct turns or routine wakes (supporting persistent monitoring sub-bots whose routine runs settle silently when clean and alert their parent via `message_bot` on failure). Built on top of the tool platform,
OpenGit registers 13 default-allowed `opengit-read` tools (`list_repositories` — supporting optional substring/fuzzy `query` matching across name, alias, and path plus combinable `open`, `favorite`, `recent`, `workspace`, and `missing` filters, and enriched with effective default branch and bounded pinned-ref labels,
`get_repository_info` — returning full OpenGit and Git repository metadata including identity/layout, effective default branch honoring `opengit.defaultBranch` with source and stale-override state, profile-scoped main-store pinned refs and worktrees, membership flags, workspaces, conflict-prevention and Live Server settings, Gitflow configuration, and credential-redacted remotes,
`git_status` — enriched with effective default branch resolution, `git_show_commit`, `git_list_branches` — enriched with `[default]` and `[pinned]` markers using full ref names, `git_list_tags`,
`git_search_history`, `view_issue` — including `Available states:` when Azure DevOps or Jira workflow states/transitions are present, `list_issues`, `list_pull_requests` — listing GitHub pull requests by `open`/`closed`/`merged` state and optional GitHub search filter syntax, `view_pull_request`, `list_workflow_runs` — listing recent GitHub Actions workflow runs with optional branch filtering, and `view_workflow_run` — inspecting one GitHub Actions workflow run with its jobs, steps, timing, runner, and URLs, all reusing OpenGit's existing GitHub API and auth/host handling) and 15
mutating `opengit-action` tools (`create_issue`, `comment_on_issue`,
`label_issue`, `update_issue` — PATCH updates across GitHub, GitLab, Azure DevOps, and Jira, `transition_issue` — validated Azure DevOps process state and Jira workflow transition updates audited with old-to-new state diffs, `delete_issue`, `create_pull_request`,
`comment_on_pull_request`, `review_pull_request`, `set_pull_request_state`,
`mark_pull_request_ready_for_review`, `merge_pull_request`, `git_stage`, `git_commit`,
`open_file_in_editor`) reusing the main-process repository, git, app, and forge
services (GitHub, GitLab, Azure DevOps, and Jira, with PR lifecycle management GitHub-only in v1); bots always run in full
access mode (no per-bot tool access selector; all default tool categories
including sandbox, `opengit-action`, and `agent-management` execute without
prompting and do not inherit the global Agent chat access setting), while
retaining `bot_tool_approvals` persistence for any tool that explicitly opts
into `approval: 'required'`, bot commits inherit
the active profile's
`GIT_CONFIG_GLOBAL` identity, and tool chips/approval cards display the
originating bot name. Bots can also create and monitor sub-bots inside flat, event-sourced **Bot Channels** (`bots.sqlite` schema v24 `bot_channel_events` and `bot_channel_cursors`, migrating nested sub-bot trees flat to their top-level channel owner and seeding `channel.created`/`bot.joined` events and caught-up cursors without backfilling old transcripts): each top-level bot owns one flat channel containing itself and its direct sub-bots (sub-bots are rejected server-side from calling `create_bot`, hidden from the Desktop and Remote Web Bots lists, section counts/order, and pinning, and surfaced via the Desktop and Remote Web read-only **Channel** sub-view with participant roster (showing owner and live direct sub-bots by default with active/waiting/idle status and live-only participant counts, hiding left/deleted participants behind a view-local, default-off **Show deleted bots** toggle shown only when deleted participants exist and resetting on channel switch while preserving `bot.left` events and historical mention attribution), chronological live-updating event stream, pagination, search, message/lifecycle filters, click-to-open read-only participant transcript drawer (Desktop-only in v1; reusing the shared Bot chat transcript row UI and live/paginated `botStore` transcript pipeline to show the participant's full transcript with origin-bot bubbles, Markdown, thinking blocks, collapsible tool cards with on-demand full raw JSON argument and output loading (persisted up to a 262,144-character per-field safety cap across Pi built-ins, custom tools, MCP tools, and CLI/Antigravity-normalized calls while keeping bounded 600/512-character transport previews, explicit safety-cap truncation counts and legacy missing-raw-args notes, header diagnostic Copy and section Input/Output Copy actions, and an accessible CSP-safe Full view modal without the 240px scroll cap across Desktop, the read-only Channel drawer, and Remote Web; `apps/desktop/tests/bot-tool-call-details.unit.ts`, `apps/desktop/tests/bots-tool-call-details.e2e.ts`), attachment/image preview, copy actions, display-only pin/approval state, and cleared-transcript sync without a composer or mutating pin/quote/approval controls; `apps/desktop/tests/bot-transcript-shared.unit.ts`, `apps/desktop/tests/bots-channels.e2e.ts`), per-sub-bot transcript/stop/new-conversation/delete actions, and root row/header channel entry points with activity indicators). Channel members (owner and direct sub-bots) collaborate in the shared channel stream via `post_channel_message({ text?, attachments?, replyToSeq? })` (no recipient property; removed `botId`/`mention`/`recipientBotId` rejected) and `respond_to_channel_message({ text?, attachments? } | { noResponse: true })` (no `replyToSeq`; implicitly replies to the triggering channel event `seq`): body `@handle` mentions (0, 1, or N, deduplicated by canonical bot ID preserving first-appearance order, self-mention rejected, ambiguous handles rejected with candidate `@<id>` handles, scope-first security offering `Use message_bot` for visible external top-level peers and zero leakage for foreign sub-bots, rename-safe `{ botId, nameAtSend }` storage projected live with `nameAtSend` fallback, and `bot.renamed` appended on renames without mutating history) and optional `replyToSeq` (referencing an existing same-channel `message.posted` event, waking its active non-self author deduplicated alongside body mentions while preserving pagination-safe reply author/preview snapshots even for self/deleted targets, sanitized over Remote Web) run through atomic pre-post validation with rollback-safe fan-out attachment preparation; zero-recipient posts record `message.posted` with metadata-only attachments and zero wakes/waits, while every woken recipient (including replied-to author and FYI mentions) receives an independent per-recipient `channel_wait` task (`bots.sqlite` schema v31 widening `idx_bot_wait_tasks_channel_event_unique` to `(owner_bot_id, channel_id, channel_seq, target_bot_id)` and storing `response_channel_seq`) and a mandatory `respond_to_channel_message` obligation enforced via bounded `beforeSettle` reminders on both Pi and CLI backends (exempting `{ noResponse: true }` from hop/budget caps; plain assistant text never auto-publishes or satisfies the obligation; private direct parent ↔ sub-bot and top-level peer messaging remains separate via `message_bot` / `respond_to_message`), inspect and discover visible bots via `list_bots` (`channel`, `children`, `descendants`, `peers`, `all`, strictly scoped to the same channel for sub-bots, with optional `search` over name/full stored `about`/ID and `section` matching custom section name/ID or `Ungrouped` with pinned retention and sub-bot root inheritance, returning `botKind`, `parentBotId`, live `parentBotName`, `section`, `sectionId`, and 500-char `about` preview with `aboutTruncated` while keeping private rules/skills/routines/workflows/tasks/attachments unsearchable and excluded), retrieve full public profiles and live status via read-only `get_bot(botId)` (sharing `list_bots` visibility boundaries with indistinguishable not-found/not-visible errors, full untruncated `about`, live `section`/`sectionId`, `botKind`/`parentBotId`/live `parentBotName`, caller-relative `relationship`, additive `handle`/`nameHandle`/`handles`/`nameHandleShadowed`/`nameHandleAmbiguous` metadata, and safe status/model fields across Pi and CLI MCP bridge sessions while excluding all private configuration and emitting zero mutations or audit records), address bots across all bot-targeting tools, policy pre-checks, communication guards, and channel mentions via a unified `@handle` layer (`@<canonical-id>` stable/rename-proof across coolname and legacy `bot-<10 hex>` IDs, dynamic `@<name-slug>` via shared NFKD/lowercase/hyphen slugification with empty-slug `nameHandle: null` fallback, bare ID/slug compatibility, canonical-ID-beats-slug precedence, non-self-first resolution on non-self scopes preventing self-name collisions, operation-scoped unfiltered handle metadata preventing cross-scope and post-filter pollution, shadowed/ambiguous alias suppression in discovery results, scope-before-resolution security returning generic not-found for invisible foreign sub-bots while preserving visible-set cross-tool routing hints, hyphen-safe code-span-aware channel mention extraction and rename projection that never rewrites `@<id>`, and `@handle`-aware channel search; `apps/desktop/tests/bot-handles.unit.ts`), and `bot_status`, and catch up deterministically across idle disposal, compaction, or restarts via full-text batch-bounded `read_channel` (returning full rename-projected content within a 32 KiB soft batch cap with oversized-event truncation hints and atomically advancing the caller's persisted high-water mark only to the highest returned `seq`, while posting does not advance the sender's cursor) complemented by cursor-neutral, read-only `get_channel_event({ seq, offset?, maxChars? })` (with deterministic chunking) and FTS5-backed `search_channel` (`bots.sqlite` schema v31 `bot_channel_events_fts` with backfill, triggers, and startup integrity verification, scoped strictly to the caller's channel with zero private-history leakage). Management (`create_bot`, `update_bot`, `stop_bot`, and UI delete) remains owner-only (with self-target `update_bot` also available to any bot for its own profile/appearance/config): `update_bot` (`agent-management`, `mutating: true`, `approval: 'none'`, MCP-bridge-exposed) supports atomic partial patches to `name`, `about`, `avatarEmoji`, `avatarColor`, `avatarKind`, `avatarImagePath` (normalized and metadata-stripped via the shared avatar pipeline with versioned cleanup and zero path/base64 leakage), `removeAvatarImage`, Pi `model`/`reasoningEffort`/`mcpServers`, and CLI `cliModel`/`cliReasoningEffort` while keeping backend, harness, parentage, and top-level-only fields immutable/rejected, refreshing `AGENTS.md`, appending `bot.renamed`, applying idle/post-turn live reloads without corrupting active turns, broadcasting live updates to Desktop/Remote Web and open sub-bot detail views, and recording redacted caller+target `scope: 'bot'` activity and metrics; existing rule (`list_rules`, `add_rule`, `update_rule`, `remove_rule`), skill (`list_skills`, `get_skill`, `add_skill`, `remove_skill`), attachment (`bot_read_attachment`, `bot_attach_files`, `bot_attachment_add`, `bot_attachment_delete`), routine (`list_routines`, `get_routine`, `create_routine`, `update_routine`, `set_routine_enabled`, `delete_routine`, `run_routine_now`; `complete_routine` strictly self-only), and all 12 workflow bot tools also accept an optional `botId` target parameter governed by shared server-side self-or-owner-direct-sub-bot authorization resolving target storage, FTS, target `sourceMessageId`, #182 effective skill/collision/library restrictions, routine schedules/runs, and locked `ownerBotId`/`runAsBotId` workflows (`apps/desktop/tests/bot-sub-bot-owner-tools.unit.ts`, `apps/desktop/tests/bots-sub-bot-owner-tools.e2e.ts`); channel-triggered sub-bot runs append canonical lifecycle-only `bot.turn.settled` channel events (recording `responseOutcome`/`responseChannelSeq` or error status and never copying private final assistant text) and skip duplicate owner `channel-settle` wakes when the sub-bot already posted a channel message waking the owner, while coalescing informational owner `channel-settle` wakes (with zero response obligation) in `bot.inbox` for errors, unsatisfied obligations, `noResponse` closures, or non-owner replies, whereas direct bot-origin turns and routine/system wakes never emit automatic settle notifications or channel events; deleting a root bot confirms the sub-bot count and cascades deletion of all direct sub-bots and channel history/cursors; and deleting an individual sub-bot confirms deletion, removes its home/transcript/cursor, appends `bot.left`, and retains channel event history. Top-level bots can also be pinned and unpinned to the
top of the Bots sidebar list via row context menu or hover pin action (with
pinned rows displaying a pin indicator and preserving recency order within
pinned and unpinned groups, while sub-bots remain hidden from the main list and non-pinnable), and organized
into profile-scoped collapsible, reorderable **Bot sections** (`bot_groups` and
`bot_ui_state` plus nullable `bots.group_id REFERENCES bot_groups(id) ON DELETE
SET NULL` in `bots.sqlite` schema v17): built-in **Pinned** appears at the top
when any top-level bot is pinned (keeping each bot's assigned section for when
it is unpinned, while dragging out of Pinned onto a section moves and unpins
atomically), followed by custom sections in user-defined order (unique
case-insensitive trimmed names up to 60 characters, auto-named `New section`,
`New section 2`, …, inline rename, drag/keyboard/menu reorder, empty drop
placeholders, and non-empty delete confirmation that moves bots to Ungrouped
without ever deleting bots), followed by built-in **Ungrouped** last whenever
any custom section or pinned bot exists (preserving the flat headerless list
when neither exists), with profile-side persisted collapse state, aggregated
unread/busy header indicators across top-level bots, degraded-database write guards, and live
`bots:list` / Remote Web SSE synchronization across desktop and Remote Web. Each
bot also has persisted customizable **Bot appearance** (`avatar_kind`,
`avatar_color`, `avatar_emoji`, and `avatar_image_version` in `bots.sqlite`
schema v18): a shared accessible 10-color palette, a curated 40-emoji grid plus
grapheme-validated custom single-emoji input, deterministic least-used exact
color+emoji combination auto-assignment on creation (balancing color/emoji
marginals, exhausting all 400 combinations before wrapping, counting retained
color/emoji on custom-image bots, and serializing concurrent UI/API and
`create_bot` sub-bot creations through the shared profile-scoped main-process
keyed lock service so parallel creations never duplicate defaults), deterministic v18
backfill for existing bots, and normalized static PNG/JPEG/WebP custom avatar
images up to 5 MB (validated, resized to ≤256px, metadata-stripped, stored
versioned under `<botHome>/avatar/` outside SQLite and attachments with cleanup
on replace/remove/delete, served via `opengit-media://avatar/<botId>?v=<version>`
on desktop and authenticated `/api/bots/:id/avatar?v=<version>` on Remote Web,
with retained color backdrop and clean emoji fallback on image removal or
missing files). Within each bot
conversation, persisted user and assistant text messages can be pinned and
unpinned via inline bubble actions, the transcript context menu, or the bot
retrieval tools (`list_pinned_messages`, `pin_message`, and `unpin_message`,
persisted in schema v14 `bot_message_pins` with user/bot attribution, idempotent
pinner preservation, server-enforced user-pin protection requiring explicit
`unpinUserPin: true`, `bot`-scoped activity auditing, and live `bots:pins`
broadcasts); pinned messages surface via bubble attribution indicators, a
compact transcript pinned bar and scrollable popover with jump/highlight and
unpin actions, and a header-menu **Pinned messages (N)** entry, alongside
in-chat FTS5/BM25 keyword search (header trigger and `Cmd/Ctrl+F`, debounced,
restricted to visible persisted user/assistant text including pre-compaction
history, with keyboard `↑`/`↓`/`Enter` jump and `Esc` close). Every bot-scoped
AI provider exchange (chat turns, multi-step tool-loop follow-ups, multi-attempt
retries, errors/aborts, compaction summaries, and helper `image_description`
completions) is also captured read-only and persisted locally in
`bot_ai_exchanges` (schema v15, extended in schema v21 with nullable
`trigger_json` persisting deterministic capture-time trigger and new-message
delta metadata with graceful fallback for legacy rows; bounded per bot to the
newest 200 exchanges or 7 days, eliding base64 images to
`{ mimeType, bytes, sha256, label? }`, excluding HTTP headers/auth/cookies,
redacting error strings, and degrading silently if `bots.sqlite` is
unavailable); lightweight summary rows surface in the Activity log's **Bots**
scope (hydrating across restarts deduplicated by `aiExchangeId` and clearing
persisted rows when the Bots log is cleared), click to open the lazy-loaded
**AI Request Inspector** (overview, compact **Triggered by** summary card with
type/icon/preview, origin label or tool names/call IDs, `Jump to message #N` or
helper `No chat user prompt` note, inline orientation bar and collapsible **How
to read this** legend, structured Request view grouped by system prompt /
`AGENTS.md` / persona & origin / rules & skills / tool declarations / full
context messages split into **New in this request** and collapsible **Earlier
context** with searchable historical `user` rows, `compactionSummary` text
rendering, and user-prompt additions breakdown with per-section character and
estimated-token counts, structured Response view with thinking, tool calls,
transcript tool results, usage, stop reason, and errors, complete untruncated
Raw JSON views, in-viewer search with new/earlier match breakdown, copy, and
JSON download; open inspector exchange, tab, search, expanded/collapsed cards,
help legend, and body scroll position persist across Activity tab switches and
reset on explicit close, scope change, clear, or profile switch), and are controlled by the **Record full AI requests and
responses** toggle in **Preferences › Bots › Diagnostics** (enabled by default;
disabling suppresses new captures while preserving existing exchanges). Independently of full request/response capture, lightweight per-exchange AI usage/cost metrics, correlation/causation lineage (`traceId`, `turnId`, `parentTurnId`, `causeKind`/`causeRef`, `triggerKind`, `delegationDepth`), per-tool-call metrics, per-turn offered-tool snapshots, and allowlisted skill lookup/script-run metrics (`list_skills`, `get_skill` hits/misses, `run_skill_script`, `add_skill`/`remove_skill`) are recorded into `bots.sqlite` schema v22–v23 (`bot_traces`, `bot_turns`, `bot_ai_exchange_metrics`, `bot_tool_call_metrics`, `bot_turn_offered_tools`, `bot_skill_usage_metrics` with 90-day raw retention, and hourly/daily `bot_metrics_rollups`, `bot_tool_metrics_rollups`, `bot_skill_metrics_rollups` with 2-year retention; storing zero prompts, tool arguments/outputs, skill descriptions/instructions, search queries, headers, or secrets, preferring provider cost over model pricing metadata, reporting `unknown` rather than fake `$0` for unpriced/custom models, and flagging omitted-usage `chars ÷ 4` fallbacks as `estimated`), controlled by the independent **Record AI usage & cost metrics** toggle in **Preferences › Bots › Diagnostics** (enabled by default; pausing preserves stored metrics), propagated across `message_bot`, `sub_bot_settle`, steer, queued follow-ups, routines (scheduled/manual/retries), background-job wakes, CLI agent watch wakes, and durable `bot.inbox` restarts, and visualized in the top-level Desktop **Bots Dashboard** view (opened from **View → Bots Dashboard** or the Bots pane header shortcut) with **Overview**, **Tools**, and **Skills** tabs, date presets/custom ranges, time buckets, period comparisons, multi-dimensional filters, KPI cards, CSP-safe SVG charts/breakdowns, direct vs inclusive leaderboards and parent→child delegation edges without double-counting, unused-tool exploration (separating offered-never-called, offered-not-called-in-range, and not-offered-in-period), deleted/renamed skill history and separate unresolved `not_found` targets, a **Causation Explorer** turn tree with Activity log / AI Request Inspector drill-down, live refresh, and degraded-DB handling. Bots can also attach 1–20 files to their own final assistant replies
via `bot_attach_files` (including attachment-only replies, atomic validation,
and run-abort rollback of newly imported files) and to bot-to-bot `message_bot`
messages (per-recipient resolution with `store: true` durable import or
`store: false` path-only delivery, non-vision image fallback, busy-queue
cleanup, communication-guard token accounting, and bot-scoped auditing). Durable
attachment records (`bot_attachments`, schema v16) are separated from
multi-message links (`bot_message_attachments` with cascade deletes),
deduplicated per bot by SHA-256 `content_hash` (skipping skill-owned records,
with non-blocking lazy backfill), persist image and lazily captured video poster
thumbnails under `attachments/thumbnails/` alongside media duration/dimensions,
and stream local audio/video/images via a scoped HTTP-range `opengit-media://`
protocol without base64 A/V payloads. Bots can also proactively notify the logged-in user via `notify_user({ title?, message, push? })` (`communication` category, `scope: 'bot'`, `approval: 'none'`, `mutating: true`, `readOnlySafe: false`, `botEligible: true`, `workflowEligible: false`, available to all bots including sub-bots and exempt from bot-to-bot hop/budget caps, with bounded/control-validated inputs, optional `push` boolean defaulting to `true`, and redacted `scope: 'bot'` activity auditing), persisting durable `kind: 'notification'` transcript cards in `bots.sqlite` (without appending synthetic assistant messages to `chat-history.jsonl`), rendering visibly distinct Markdown-safe notification cards always shown even in simplified view (`showThinkingAndTools === false`) across Desktop Bots pane and Remote Web (with live SSE updates, allowlisted DTO sanitization, in-chat search, reload persistence, and zero CSP violations), updating unread counts and list previews, creating Desktop notification bell entries (`bot-notification`) with OS alert suppression while the bot chat is visible and click navigation back to that bot chat, and dispatching RFC 8291 `aes128gcm` / RFC 8292 VAPID Web Push notifications to all enrolled Remote Web devices (skipping on `push: false` or zero devices, cleaning up `404`/`410` expired subscriptions, isolating transient errors, and never failing or rolling back the durable chat notification).
Covered by `apps/desktop/tests/bots.e2e.ts` (10 tests,
against stand-in AI endpoints), `apps/desktop/tests/bots-attachments.e2e.ts`
(3 tests), `apps/desktop/tests/bots-message-attachments.e2e.ts` (1 test,
covering `bot_attach_files`, `attachmentId` reuse, image/video/audio thumbnails
and `opengit-media://` range streaming, hash deduplication, `store: false`
path-only references, `message_bot` attachments, and hard-delete-everywhere),
`apps/desktop/tests/bots-opengit-tools.e2e.ts`
(3 tests, against a throwaway repository with stand-in AI and GitHub API
endpoints), `apps/desktop/tests/bots-repo-metadata.e2e.ts` (1 test, verifying UI branch/worktree pinning persisted in main-process `repo-pins.json`, default branch override across all 4 repository/Git tools, aliases, favorites/workspaces, repo settings, and sanitized remotes across restart without an open repo tab), `apps/desktop/tests/bots-sub-bots.e2e.ts` (3 tests, against
stand-in AI endpoints), `apps/desktop/tests/bots-rules.e2e.ts` (3 tests: Knowledge panel,
rules regression, skills authoring/attachments, `AGENTS.md` bounded `## Skills`
catalog rendering/overflow and model context discovery without `list_skills`,
editor 1,000-char description counter/rejection and legacy long-description
retention/warning, bot `add_skill`/`remove_skill` `AGENTS.md` refresh,
`list_skills` → `get_skill` stand-in model flow, rendered Markdown skill detail
view with row-click/keyboard/`View` navigation, Back list-state preservation,
Edit-to-detail save flow, Remove confirmation, and full-height skill editor
layout/overflow/scroll checks), `apps/desktop/tests/bots-skill-scripts.e2e.ts` (2 tests: bot-authored script + helper via `bot_attachment_add` → `add_skill(attachmentIds)` → `get_skill` → `run_skill_script` with literal argv and untouched originals, skill detail Script/runtime badges, Bots activity audit, user edit/detach and delete file cleanup; plus user UI create/edit/attach/detach skill script regression and read-only chat script blocking), `apps/desktop/tests/bots-pin.e2e.ts` (1 test),
`apps/desktop/tests/bots-sections.e2e.ts` (desktop bot sections CRUD, reorder, collapse, drag/drop, context menu, sub-bot parenting, Pinned/Ungrouped behavior, and restart persistence),
`apps/desktop/tests/bots-appearance.e2e.ts` (2 tests: desktop bot appearance auto-suggested defaults, curated/custom emoji validation, PNG upload/replace/remove, create-with-image failure fallback, cancel semantics, `opengit-media://avatar/...` serving, and restart persistence; plus concurrent multi-sub-bot creation in one turn and parallel IPC creates yielding visually distinct auto-assigned color+emoji combinations in the Channel roster),
`apps/desktop/tests/bots-message-pins-search.e2e.ts` (1 test),
`apps/desktop/tests/bots-ai-inspector.e2e.ts` (1 test, multi-step stand-in AI
turn with request 1 triggered by user message and request 2 triggered by tool
results, manual compaction helper call, Triggered-by summary cards, jump to
triggering message, New-in-this-request vs collapsible/searchable Earlier
context, inline help legend, inspector structured/raw views, preferences toggle,
restart persistence, and log clear),
`apps/desktop/tests/activity-view-state.e2e.ts` (1 test, preserving Activity log
Bots scope, bot filter, text filter, Errors only, expanded entry, scrolled-up
position, and open AI Request Inspector tab/search/cards/help/scroll across tab
switches with non-yanking live appends, explicit close, clear-log cleanup, and
profile-switch reset),
`apps/desktop/tests/bots-routines.e2e.ts` (scheduled one-off and 5-field cron
routines, tool creation, collapsed thinking-style trigger blocks hidden in
simplified view, Routines sub-view toggle/Run now/delete/timezone link, dynamic
one-off rescheduling and follow-up creation, retry context and exhaustion
notification, bot-delete cascade, restart catch-up, and profile timezone
rescheduling),
`apps/desktop/tests/bots-inbox.e2e.ts` (durable per-bot `bot.inbox` queue in
`opengit.sqlite` unifying user prompts, bot-to-bot messages, routine triggers,
background-job wakes, system wakes, and steers with ack-on-dispatch semantics,
base64/inline-free payloads rebuilt at dispatch, startup FIFO auto-drain across
restarts, non-live blocked no-model queued dock hydration with origin/age/remove
and Steer gating, and Desktop Bots list queued-count badges),
`apps/desktop/tests/bots-transcript-pagination.e2e.ts` (keyset-paginated
transcript hydration over `(bot_id, id)` returning only the latest bounded page
of 100 persisted items on initial open with `transcriptPage` cursor metadata,
max 200 items per page, lazy **Load older messages** prepending without
duplicates while preserving DOM node keys and scroll position, bounded
around-window loading for unloaded search-result and pinned-message jumps with
**Jump to latest** recovery, and live streaming appends after paging),
`apps/desktop/tests/bots-transcript-virtualization.e2e.ts` (dynamic-height
flow-based transcript virtualization over 1,200 seeded messages keeping rendered
DOM nodes strictly bounded across multi-page loads, top/bottom scrolling,
prepend anchor and DOM-node preservation, incremental O(1) projections,
bounded-interval main-process delta coalescing, non-yanking streaming settling
to exact Markdown with viewport-deferred cached syntax highlighting, queued dock
and composer integrity, tool-card expansion, and search/pin jumps to both
loaded-unmounted and unloaded messages),
`apps/desktop/tests/bots-lazy-subview-memory.e2e.ts` (1,050-message bot verifying
slim `BotDetail` IPC payloads omitting eager sub-view arrays and base64 blobs,
immediate deleted-attachment chip resolution and pinned-bar preview before
sub-views load, `loading="lazy"` thumbnail rendering with on-demand full-size
lightbox media, collapsed truncated tool outputs expanding on demand via
`bots.getToolOutput`, and lazy loading of Pinned messages, Attachments,
Knowledge, and Routines),
`apps/desktop/tests/bots-notify-user.e2e.ts` (Desktop + Remote Web `notify_user`
durable notification cards, simplified-view visibility, Pi JSONL non-duplication,
unread/list-preview updates, notification bell & OS alert suppression/emission,
click navigation, mark-read/Show all filters, in-chat search, restart
persistence, mobile layout, and zero CSP violations),
`apps/desktop/tests/bots-tasks.e2e.ts` (unified per-bot **Tasks** sub-view and
idle-waiting indicators on Desktop top-level bots, sub-bot detail views, bot
list rows, and channel participant rosters plus Remote Web desktop & mobile
parity with zero CSP violations and zero horizontal overflow; durable delegated
wait tracking in `bots.sqlite` schema v28 `bot_wait_tasks` for direct
`message_bot`/`respond_to_message` waits and event-correlated
`post_channel_message` mention waits alongside read/cancel adapters projecting
CLI agent watches, non-internal bot-owned background jobs without command-line
leakage, and bot-owned/run-as workflow runs without replacing or duplicating
existing primitives; shared `list_tasks`, `get_task`, and `cancel_task` tools
enforcing self-or-owner→direct-sub-bot authorization and MCP bridge exposure;
precision-scoped cancellation with kind-specific confirmation dialogs preserving
unrelated target turns and queued prompts; live IPC/SSE `bots:tasks` updates;
and restart/New-conversation/bot-delete lifecycle reconciliation; unit coverage:
`apps/desktop/tests/bot-tasks.unit.ts` and `apps/desktop/tests/bot-store.unit.ts`),
`apps/desktop/tests/bot-memory-and-lazy-loading.unit.ts` (bounded live-session
in-memory transcript window and stable row-ID mapping across multi-turn
tool/approval/marathon streams, idle live-session disposal and LRU eviction cap
coordinated with proactive idle compaction and guarded against active work,
transparent rehydration from SQLite/`chat-history.jsonl`, store caching/dedup/
error-retry/live-sync, Remote Web `?thumbnail=1` and `/messages/:id/output`
endpoints, and 1,000 / 5,000 / 10,000-message synthetic stress/benchmark
guardrails),
`apps/desktop/tests/transcript-virtualization.unit.ts`,
`apps/desktop/tests/transcript-streaming-render.unit.ts`,
`apps/desktop/tests/bot-transcript-pagination.unit.ts`,
`apps/desktop/tests/bot-inbox.unit.ts`,
`apps/desktop/tests/bot-routines.unit.ts`,
`apps/desktop/tests/bot-attachments.unit.ts`,
`apps/desktop/tests/bot-message-attachments.unit.ts`,
`apps/desktop/tests/bot-ai-exchanges.unit.ts`,
`apps/desktop/tests/repo-metadata.unit.ts`,
`apps/desktop/tests/bot-message-pins.unit.ts`, `apps/desktop/tests/bots.unit.ts`,
`apps/desktop/tests/coolname.unit.ts`,
`apps/desktop/tests/bot-handles.unit.ts`,
`apps/desktop/tests/bot-tool-platform.unit.ts`,
`apps/desktop/tests/bot-communication.unit.ts`,
`apps/desktop/tests/bot-channel-protocol-v2.unit.ts`,
`apps/desktop/tests/bot-channels.unit.ts`,
`apps/desktop/tests/bot-notify-user.unit.ts`,
`apps/desktop/tests/bot-sub-bots.unit.ts`,
`apps/desktop/tests/bot-templates.unit.ts`,
`apps/desktop/tests/bots-bot-templates.e2e.ts` (profile-scoped **Bot Templates** creation-time presets in **Preferences › Bot Templates**, editable per-bot `instructions` rendered under `## Instructions` in `AGENTS.md`, `bots.sqlite` schema v32, tri-state `assignToAllBots`/`inherit`/`include`/`exclude` assignment, read-only `list_bot_templates`, template-gated `create_bot` with raw-override rejection and CLI MCP bridge parity, atomic instantiation and full rollback, read-only creation provenance without post-creation locks, Skill Library and MCP delete-impact warnings, optional desktop New bot prefill, and Remote Web read-only template/provenance display with editable `instructions`),
`apps/desktop/tests/bot-opengit-tools.unit.ts`,
`apps/desktop/tests/bot-sections.unit.ts`,
`apps/desktop/tests/bot-appearance.unit.ts`,
`apps/desktop/tests/bot-knowledge-view.unit.ts`,
`apps/desktop/tests/bot-memory-documents.unit.ts`,
`apps/desktop/tests/bot-skill-scripts.unit.ts`, and
`apps/desktop/tests/bot-store.unit.ts`.

**Remote Access (Remote Mobile Web Interface for Bots)** (**Tested**): built-in,
loopback-only (`127.0.0.1`, off by default, configurable port defaulting to
`8787`) HTTP JSON + SSE server managed by **Preferences › Remote Access**
(`AppSettings.remoteWeb`, persisted per profile), serving a dedicated
mobile-first web bundle for the active profile's Bots panel so users can expose
it remotely via Cloudflare Tunnel + Cloudflare Access. Supports single revocable
256-bit per-profile API keys (shown once, scrypt-hashed with per-key salt in
`0600` main-only `remote-access.json`), rate-limited login exchanging keys for
opaque SHA-256-hashed sessions with 30-day sliding expiry and `HttpOnly;
SameSite=Lax` cookies (`__Host-` + `Secure` over HTTPS / forwarded HTTPS),
logout and **Sign out all devices**, same-origin CSRF checks with zero CORS
headers, strict CSP and security headers, local-path stripping from all web
DTOs, authenticated attachment upload/preview/download, full Bots panel feature
parity (including live SSE updates, customizable bot avatars (color palette, curated/custom emoji, and authenticated PNG/JPEG/WebP image upload/replace/remove with strict zero-inline-style CSP), collapsible/reorderable bot sections with
touch-friendly section and move-to-section sheets synchronized live with desktop,
approvals, queueing, attachments,
knowledge, scheduled routines (list with profile timezone/schedule display, accessible enable/pause toggle, Run now, confirmed delete, live SSE updates, and collapsed thinking-style routine trigger blocks hidden in simplified view), read-only bot-owned workflows (lazy-loaded list/detail/code/linked actions/recent runs/step timelines with live `bots:workflows` SSE updates, strict bot-ownership scoping excluding system/workspace/other-bot workflows, local-path sanitization, HTTP `405` rejection for mutations, and zero mutation controls or inline styles), and message pinning/search), mobile-first responsive navigation
(with a focused Option A Bots sidebar header containing `Bots`, responsive `+ New`, and a single **Workspace & App** menu housing profile identity, Skill Library, New section, inline Display Zoom, Notifications on this device with On/Off state, Theme toggle, conditional Install app, and Sign out; clean 2-line bot rows with strict overflow containment, compact relative timestamps, compact CLI indicators, a line-2 badge rail for active tasks/channel sub-bots/queued/unread counts, omitted redundant pin icons inside the Pinned section, aligned built-in and custom section headers, explicit `:focus-visible` outlines, `aria-current="page"`, full-width tappable mobile rows omitting per-row buttons with Pin/Unpin, Move to section, Edit, Delete, and Mark-as-read parity in the open bot's overflow menu, a single hover/focus/touch-visible desktop `⋯` row trigger sharing the unified labeled right-click menu, and a streamlined mobile/narrow open-bot header that collapses the 6 inline sub-view icons below `768px` viewport or `<= 560px` chat pane width while surfacing a composite amber/blue activity indicator on `⋮`, rendering the model/reasoning and compact single-line CLI controls bar only on Chat with concise reasoning labels giving majority width to the model selector, and grouping the bot overflow sheet into a 2-column **Views** grid with live Channel/Tasks indicators, **Chat & Bot**, and **Device & App** with Theme toggle parity and Escape/backdrop focus restoration)
with deep-linkable `/b/:botId` routes, installable standalone PWA support
(complete `manifest.webmanifest` served as `application/manifest+json;
charset=utf-8`, 192×192 / 512×512 / maskable 512×512 / 180×180 Apple touch
icons, an app-shell-only root service worker with versioned cache cleanup that
strictly bypasses `/api/*`, SSE streams, attachments, and non-GET/cross-origin
requests and never caches user data, a retryable "Can't reach OpenGit desktop"
offline state distinct from HTTP `401` login, an optional `beforeinstallprompt`
"Install app" affordance hidden in standalone mode, and Preferences PWA setup
guidance), a CSP-safe, keyboard-accessible,
browser-persisted resizable Bots sidebar in the desktop split-pane layout, a
CSP-safe, browser-persisted global display zoom control (80%–150% in 10% steps
with reset to 100%) reachable from both the Bots list and bot chat views, and
platform-aware mobile-safe composer ergonomics (on iOS/iPadOS, Android, and
mobile standalone PWAs, unmodified Return inserts a newline with
`enterKeyHint="enter"` while the Send button submits — superseding #140's mobile
Enter-to-submit — whereas desktop and narrow desktop browsers keep IME-safe
unmodified Enter-to-send with `enterKeyHint="send"`, Shift+Enter newlines on all
platforms, active IME composition / `keyCode` 229 guards, CSP-safe removal
of redundant bottom safe-area padding while the on-screen keyboard is open, and
first-tap Send/Queue and adjacent composer control focus preservation with
mid-tap keyboard-close layout deferral so iOS Safari/PWA taps submit on the
first tap while preserving desktop click and keyboard button activation), and
profile-scoped browser notification device subscriptions with Web Push delivery
for `notify_user` (`opengit.sqlite` schema v11 `push_devices`, OS-keychain-encrypted
profile VAPID keys in `0600` `remote-push-vapid.json`, session-scoped CSRF-protected
`/api/push/device` routes with zero raw endpoints/keys exposed, Remote Web
**Notifications on this device** sheet with explicit HTTPS/iOS Home Screen PWA
capability guidance, enrollment, rename, unsubscribe, re-enable, and sign-out
cleanup, Desktop **Preferences › Notifications** live
list with VAPID contact subject override, rename, and confirmed removal (linked
from **Preferences › Remote Access**, with unit coverage in
`apps/desktop/tests/notifications-preferences.unit.ts`), RFC 8291 `aes128gcm` + RFC 8292 VAPID
multi-device fan-out with `404`/`410` auto-cleanup and failure isolation, and
service worker `push`/`notificationclick`/`pushsubscriptionchange` handlers with
focused-chat duplicate suppression, tag dedupe, and `/b/:botId` deep-link
navigation).
Covered by `apps/desktop/tests/remote-web-server.unit.ts`,
`apps/desktop/tests/web-push.unit.ts`,
`apps/desktop/tests/remote-web-pwa.unit.ts`,
`apps/desktop/tests/remote-web-sidebar-width.unit.ts`,
`apps/desktop/tests/remote-web-sidebar-redesign.unit.ts`,
`apps/desktop/tests/remote-web-mobile-header-menu.unit.ts`,
`apps/desktop/tests/remote-web-display-zoom.unit.ts`,
`apps/desktop/tests/remote-web-mobile-composer.unit.ts`,
`apps/desktop/tests/remote-web-inbox.e2e.ts` (durable per-bot inbox queued dock
hydration for non-live/blocked bots, Bots list queued-count badges, live SSE
updates on Remove and Steer, reconnect hydration, and zero CSP violations),
`apps/desktop/tests/remote-web-transcript-pagination.e2e.ts` (keyset-paginated
latest-page HTTP detail hydration, sanitized `/api/bots/:id/messages` and
`/api/bots/:id/messages/around/:messageId` routes, lazy **Load older messages**
prepend preserving scroll and keys, around-window search and pin jumps with
**Jump to latest**, live SSE streaming after paging, and zero CSP violations on
mobile and desktop viewports),
`apps/desktop/tests/remote-web-transcript-virtualization.e2e.ts` (1,200-message
dynamic-height transcript virtualization on mobile `390×844` and desktop
`1280×800` viewports with CSP-safe CSSOM spacers, bounded DOM across multi-page
loads, prepend anchor preservation, coalesced SSE streaming without
full-transcript resends settling to exact Markdown, queued dock/composer
integrity, virtualized search/pin jumps, and zero CSP violations),
`apps/desktop/tests/remote-web-ios-safari-bottom-anchor.e2e.ts` (real WebKit
mobile Safari bottom-anchor auto-scroll verification covering long streaming
reply collapse via `CollapsibleMessageBody` plus follow-up messages, iOS
rubber-band bottom overshoot/bounce resilience and `overscroll-behavior-y:
contain`, `clientHeight` shrink/grow re-anchoring on both small `<=32` and
virtualized `>32` transcripts, virtualized streaming at 100% and 130% Display
Zoom without spacer oscillation, non-yanking user scroll-up during streaming,
mid-stream **Scroll to latest** re-pinning, and zero CSP violations),
`apps/desktop/tests/remote-web-lazy-subview-memory.e2e.ts` (1,050-message bot
verifying bounded slim `GET /api/bots/:id` payload with zero eager sub-view
fetches and zero base64 blobs, immediate deleted-attachment chip and pinned-bar
rendering, lazy `?thumbnail=1` thumbnails with full-size `/content` fetched only
on lightbox open, on-demand cached `/messages/:id/output` expansion, lazy
cached loading of Pins/Attachments/Knowledge/Routines including transient error
and Retry recovery, and zero CSP violations on mobile and desktop viewports),
`apps/desktop/tests/remote-web-routines.e2e.ts`,
`apps/desktop/tests/remote-web-workflows.e2e.ts`,
`apps/desktop/tests/remote-web-push.e2e.ts`,
`apps/desktop/tests/remote-web-sidebar-redesign.e2e.ts` (Option A Bots sidebar header, Workspace & App menu, clean 2-line rows, unified `⋯`/right-click row menu, aligned section headers, `220/320/560px` × `80/100/150%` width/zoom matrix with zero overlaps or overflow, mobile/tablet/desktop ergonomics, focus/ARIA/tab-stop checks, live SSE badge updates, degraded guards, and zero CSP violations),
`apps/desktop/tests/remote-web-mobile-header-menu.e2e.ts` (mobile/narrow open-bot header collapse `<768px` / `<=560px` pane width across `80/100/150%` Display Zoom, composite amber/blue `⋮` activity dot, chat-only model/reasoning/CLI controls strip with majority model width, compact reasoning labels, and `>=16px` mobile font, grouped bot overflow sheet with 2-column Views grid, Theme parity, guards/confirmations, Escape/backdrop focus restoration, `:focus-visible` outlines, and zero CSP violations),
`apps/desktop/tests/bots-message-collapse.e2e.ts` (Desktop bot chat, Desktop read-only Channel participant transcript drawer, and Remote Web bot chat 15-line visual message-body collapse with bottom fade and keyboard/ARIA-accessible `Show more`/`Show less` toggle for assistant, incoming bot-origin, outgoing direct bot, human user, non-routine system-origin, and notification bodies while leaving short messages and tool/approval/routine/quote/notice/thinking/activity rows unclamped, streaming-to-settled collapse, search/quote jump auto-expansion, clipped focusable exclusion until expanded, full Copy/Quote/Pin preservation, responsive width and Display Zoom re-evaluation, ephemeral bot-switch/New-conversation/reconnect resets, and zero inline styles or CSP violations; unit coverage in `apps/desktop/tests/bot-message-collapse.unit.ts`), and
`apps/desktop/tests/remote-web.e2e.ts`.

## Agent workflows

| Feature | State | Evidence and notes |
| --- | --- | --- |
| Coding agents | **Tested** | `agents` (9 tests): a session in a worktree of its own, or in the working copy, with optional creation-time **Session name** (single-line normalized up to 100 characters with inline validation, blank fallback to AI/prompt auto-naming, manual name preserved over AI metadata and passed via harness `--name` flag where supported, reflected across terminal tabs, Agents panel, and CLI Sessions); the Agents view with every checkout, its sessions and its changes; removing a worktree and its branch; a session that ends while its checkout is in the background is shown as ended, as one is whichever terminal is on show. `apps/desktop/tests/agents.unit.ts` covers the commands and shared session-name normalization/validation. |
| Review and undo agent changes | **Tested** | `agents` "its changes are looked over where it made them, thrown away and brought back, and kept with a commit": an agent's card opens its checkout, the uncommitted changes show what it did, a discard is undone, and what is kept is committed. |
| Clean up agent commits | **Tested** | `agents` "the commits it made are squashed into one from its checkout, and the work is brought into the main branch". |
| Agent merge conflicts | **Tested** | The merge tool: `workflows` "resolves a merge conflict in the merge tool and concludes the merge", and `gallery-merge` (4 tests). With an AI provider configured, the tool offers **Suggest a resolution**: `workflows` "suggests how to resolve a conflicted file from the AI endpoint … to be read, edited and saved as the resolution". |
| Clean up agent worktrees | **Tested** | `agents` "shows every checkout with its agents in one place…". |
| Live status from agent plugins | **Tested** | `agents` "an agent that can tell what it is doing is given what makes it, and what it tells is shown as it works": Claude Code is started with a settings file of the app's (`--settings`, beside whatever settings of the user's it reads) that makes it run a command of the app's at eight moments of its session, as its hooks reference documents them; the command leaves a note, read as it changes, and the session's row says: starting, on a task, the tool it is using and on what, waiting for permission or for the user, done with what it last said, failed and why, ended. What each note means: `apps/desktop/tests/agents.unit.ts`. The agent in the test is a stand-in that follows the documented contract; no real session was run, as that would be had on the user's own account. Only Claude Code: Codex documents hooks too, but under a flag, and was not at hand to check against; Cursor, Antigravity CLI, OpenCode and GitHub Copilot say nothing of any. For them a session is running while its shell is, as before. |
| Assign issue to agent | **Tested** | `issue-assign` (3 tests): **Assign to agent…** (shipped system workflow-backed `issue.context-menu` action directly under **Triage with agent…** in the Issues, Jira, Trello, and Launchpad My Issues menus, and as a button beside it in the issue view; Bitbucket excluded) runs through the durable workflow engine using catalog tools (`view_issue`, `get_provider_auth_hint`, `ai_summarize_issue`, `ui_show_toast`, `ui_dismiss_toast`, `ui_open_agent_session_dialog`) to open the agent session dialog pre-filled with the issue context strip, a deterministic unique branch (`issue-N-title-slug` or key-based), the issue title prefilled in the editable **Session name** field, and a prompt linking the issue. When an AI provider is configured, the issue description and oldest-first comments are summarized into a bounded task brief via a stand-in AI endpoint (showing a sticky `Summarizing <ref>…` progress toast when summarization exceeds ~250 ms and dismissing it on completion, failure, or cancellation); when unconfigured or when the endpoint fails, it falls back deterministically to the verbatim issue contents (showing one non-blocking warning notice on failure, and omitting the description if detail fetching fails, with no progress toast when unconfigured). Prompt formatting, truncation caps, branch naming, summarization, workflow toast lifecycle, and system workflow parity: `apps/desktop/tests/issue-assign.unit.ts`, `apps/desktop/tests/workflows.unit.ts`, `apps/desktop/tests/workflow-toasts.unit.ts`, and `apps/desktop/tests/ai.unit.ts`. Exercised against stand-in provider CLIs (`gh`, `acli`), a fake coding agent, and a stand-in AI endpoint; not exercised against real provider accounts or real AI endpoints. |
| Code-mode durable workflows & custom issue actions | **Tested** | `durable-workflows` (3 tests), `bots-workflows` (2 tests), and `remote-web-workflows` (2 tests): durable JavaScript workflows running in a deterministic QuickJS-WASI sandbox (`ctx.now()`/`ctx.random()`, `ctx.step`, auto-journaled `ctx.tools.*`/`ctx.tools.call`, `ctx.sleep`, `ctx.askUser`, `ctx.waitFor` via #104 durable topics) driven by #103 durable inbox queues (`workflow.inbox`) and #105 serialized `workflow.advance` jobs (`mutexKey: workflow.run:<id>`) persisted in `opengit.sqlite` (schema v6 tables extended in schema v10 with nullable `workflows.owner_bot_id`, owner index, and backfill of existing bot-authored workflows); explicit bot ownership (`ownerBotId` with locked `runAsBotId = ownerBotId`, required non-empty name and description, deleted-bot fallback labels, and bot-deletion preservation that clears ownership and disables workflows while keeping code/history/actions and blocking disabled action invocation, while preserving read-only system workflows and legacy unowned workspace workflows); refactored workspace-level shared tool catalog with declared permissions, `runAsBotId` enforcement, and activity-log auditing; Desktop Bots pane **Workflows** sub-view (list, inline validation, locked-owner create/edit, permissions, workflow-scoped `issue.context-menu` actions, test/run with live timeline and `askUser`, enabled toggle, and confirmed delete), global **Workflows** admin view (with owner filter, owner badges, and owner assignment/clearing), and read-only Remote Web **Workflows** sub-view (strictly bot-owned, live SSE updates, HTTP `405` mutation rejection, local-path scrubbing, zero CSP violations, and zero overflow on mobile and desktop web); custom `issue.context-menu` actions executing `view_issue` and `comment_on_issue`; and ownership-scoped bot workflow tools (`list_workflows` with `mineOnly`/`query`/`enabled`/`ownerBotId` filters, `get_workflow`, `create_workflow`, `update_workflow`, `delete_workflow`, `run_workflow` with optional bounded `wait`/`timeoutMs`, `list_durable_workflow_runs`, `get_workflow_run`, `wait_for_workflow_run`, `cancel_workflow_run`, `list_workflow_actions`, `create_workflow_action`) with agent-authored drafts starting disabled until user enables and concise `AGENTS.md` discovery guidance. Unit coverage: `apps/desktop/tests/workflows.unit.ts`, `apps/desktop/tests/opengit-db.unit.ts`, `apps/desktop/tests/remote-web-server.unit.ts`, and `apps/desktop/tests/bot-tool-platform.unit.ts`. |
| CLI agent conversation recording | **Tested** | `cli-agent-events` (2 tests): records full, untruncated CLI agent conversations (user prompts, thinking/reasoning when provided, intermediate and final assistant messages, tool calls with full inputs, tool results with full outputs/errors, and turn completion markers) into each agent's `cli_agent` event stream and schema v2 `cli_agent_messages` projection in per-profile `opengit.sqlite`, with lossless append-only hook spooling, incremental transcript tailing across all seven supported harnesses (`claude`, `codex`, `copilot`, `cursor`, `antigravity`, `pi`, `opencode`), hook-payload fallback, resumed-session deduplication, a Preferences › Agents recording toggle (enabled by default), and paginated IPC read APIs (`cliAgents.messages`, `cliAgents.readMessage`) verified across app restart. Unit coverage: `apps/desktop/tests/cli-agent-conversations.unit.ts`, `apps/desktop/tests/opengit-db.unit.ts`, and `apps/desktop/tests/agent-plugins.unit.ts`. Exercised against stand-in CLI agents and harness transcript fixtures; not exercised against live vendor accounts. |
| Global CLI Sessions view | **Tested** | `cli-sessions` (2 tests): profile-wide top-level **CLI Sessions** tab opened from the View menu, in-window app menu, Agents left panel, and Running Agents popover (with deep-linking by `cliAgentId`), backed by `opengit.sqlite` schema v7 (`config_json`, `exit_code`, `exit_reason` on `cli_agents`), secret-redacted frozen launch configuration capture (known and custom agents, model override/default, allow-all-tools, setup commands, trusted paths, attachments, hook integration, and redacted launch command), extended list filtering/search (repository, worktree, harness, status, date range, text query), backward/tail transcript pagination (`beforeId`/`order`), read-only detail view with lifecycle/exit summary, frozen config (`"Configuration not recorded"` fallback for legacy rows), and full untruncated turn-grouped transcript timeline (collapsible thinking, paired tool calls/results, turn completion markers, copy actions, load-older, and live append without full reload), plus degraded-database banner handling and restart persistence. Unit and component coverage: `apps/desktop/tests/cli-sessions.unit.ts`, `apps/desktop/tests/cli-sessions-ui.unit.ts`, and `apps/desktop/tests/opengit-db.unit.ts`. Exercised against a stand-in CLI agent; not exercised against live vendor accounts. |
| Bot managed CLI agent lifecycle (`cli-agents`) | **Tested** | `bots-cli-agents` (3 tests), `bots-cli-agent-watches` (2 tests), `bots-cli-agent-templates` (1 test): shared main-process `cliAgentRuntime` used by both desktop UI and bots for launching, prompting, resuming, stopping, and cleaning up managed CLI agents; dedicated `cli-agents` tool category (unprompted for full-access bots, excluded from default workflow permissions until granted, audited under `scope: 'bot'` for mutating calls, exposed with full parity to CLI-backed bots over the local MCP bridge) with read-only tools (`list_cli_agent_templates` returning only effectively assigned sanitized template summaries under `scope: 'bot'`, `list_cli_agents` directing bots to `list_cli_agent_templates`, `get_cli_agent`, `read_cli_agent_messages`, bounded long-poll `wait_cli_agent` at 30s default / 600s max that tracks pending initial/follow-up task turns, ignores boot-time `SessionStart`/`ready` until a pending task completes/fails/exits, resolves non-hook harnesses on recorded transcript turn completions, wakes `status_change` on startup transitions, and reports coherent `starting`/`working`/`idle`/`ended` lifecycle state, plus bot-scoped `list_cli_agent_watches`) and mutating tools (`start_cli_agent` requiring an effectively assigned CLI Agent Template ID or unique name for bot callers with raw harness/custom-command and per-call model/effort/prompt/skill/MCP/`allowAllTools` override rejection, awaiting main-side shell-ready startup command write with pre-write failure reporting in a new worktree off effective default branch or existing checkout/main checkout inheriting Preferences and optional normalized/validated `sessionName` up to 100 characters reported in tool text and details with task-derived fallback when blank/omitted, safe PTY `send_cli_agent_message` rejecting starting/awaiting-ready/pending-task/working/waiting/ended sessions, `resume_cli_agent` preserving `sessionName` and frozen template revision/model/effort/composed harness configs and waiting for harness readiness before optional follow-up message submission, idempotent `stop_cli_agent` with opt-in `removeWorktree` (default `false`), `deleteBranch` (default `true` when `removeWorktree: true`), and `force` (default `false`) that preflights shared dirty/conflicted/locked/unmerged/unpushed/other-running-agent-and-chat guards and bot ownership of every live/resumable session in the target worktree before stopping (excluding the target session and leaving it running on refusal without `force`, and refusing cross-session cleanup even with `force: true`), restricts cleanup strictly to the session’s own managed linked worktree (never removing main checkouts, existing checkouts started via `worktreePath`, or unregistered paths even with `force: true`), never deletes remote branches, preserves conversation history as ended records, and returns structured cleanup-skipped or post-stop partial-failure results rather than silent success, `remove_cli_worktree` rejecting main checkout and enforcing cross-session bot ownership and dirty/conflicted/locked/unmerged/unpushed/running-agent guards unless `force: true` while closing terminals, stopping/relocating chats, dismissing saved sessions, clearing pinned worktrees, optionally deleting local and explicit remote branches, and preserving conversation history, and durable one-shot bot-scoped `watch_cli_agent` / `cancel_cli_agent_watch` persisted in `opengit.sqlite` schema v12–v13 `cli_agent_watches` with waiting-aware `attention` default plus strict `turn_complete`/`waiting`/`ended`/`status_change` conditions, 1h default / 24h max timeout, immediate `matched: true` (including already-`waiting` for `attention`) with outcome distinction and text-only final assistant output, one active watch per `(botId, cliAgentId)` with atomic replacement, immediate active-watch cancellation on template revocation, exact-once firing with reliable enqueue-before-terminal retry delivery so enqueue failures never lose wakes, startup reconciliation across restarts, terminal retention pruning, bot-deletion cleanup, and self-sufficient text-only (bounded 4,000-char final assistant text with message ID/`truncated` flag, latest turn completion status/error, outcome-specific next-step guidance for `waiting`/`completed`/`failed`/`ended`/`timed-out`, and zero tool calls/results/tool names/command lines/diffs/mixed excerpts), secret-redacted coalesced headless wake delivery over `bot.cli-agent-watch.wake` -> durable `bot.inbox` (rendered as Markdown in Desktop, channel participant drawer, and Remote Web transcripts with working/sanitized links and raw-Markdown Copy; `apps/desktop/tests/bots-origin-markdown.e2e.ts`) with clean drops for deleted/no-model bots), awaitable main-side `runWhenReady` and saved-session persistence, per-bot concurrency cap (UI exempt), and UI adoption into terminal tabs, Agents panel, and global Running Agents indicator. Unit coverage: `apps/desktop/tests/cli-agent-runtime.unit.ts`, `apps/desktop/tests/bot-cli-agent-tools.unit.ts`, `apps/desktop/tests/cli-agent-watches.unit.ts`, `apps/desktop/tests/cli-agent-templates.unit.ts`, and `apps/desktop/tests/opengit-db.unit.ts`. Exercised against a stand-in AI endpoint and an interactive fake CLI harness; not exercised against live vendor accounts. |
| Profile-scoped CLI Agent Templates & per-bot launch allowlists | **Tested** | `bots-cli-agent-templates` (1 test), `bots-cli-agents` (3 tests), `bots-cli-agent-watches` (2 tests): owner-managed, profile-scoped CLI Agent Templates persisted via forward-only `opengit.sqlite` schema v14 (`cli_agent_templates`, immutable `cli_agent_template_revisions`, and tri-state `bot_cli_agent_templates` with `mode IN ('include','exclude')`, plus `onBotDeleted` cleanup and degraded-DB fail-closed checks); centralized per-harness capability matrix in shared agent definitions gating model, reasoning effort, append-only file-based system-prompt additions (UTF-8, no NUL, ≤ 32 KiB), managed Skill Library skills + attachments/scripts, and strict isolated per-session MCP configs (Claude Code `--strict-mcp-config`, rejecting OAuth and Pi `!command` syntax in v1, prohibiting worktree `.agents/plugins/` staging for Antigravity, composing unified `OPENCODE_CONFIG_CONTENT` for OpenCode, and placing Codex global flags before `resume <id>`); profile-wide **Assign to all bots** toggle combined with tri-state per-bot overrides (`inherit`, `include`, `exclude`) governing bot discovery (`list_cli_agent_templates`), launches (`start_cli_agent`), session lifecycle mutations (`send_cli_agent_message`, `resume_cli_agent`, `stop_cli_agent`, `watch_cli_agent`), cross-session worktree cleanup (`remove_cli_worktree` / `stop_cli_agent({ removeWorktree: true })` even with `force: true`), and workflow authorization (strictly user-authored workspace workflows owner-exempt, bot-authored/bound workflows enforced, root-bot → sub-bot workflow `actorBotId ∩ runAsBotId` template intersection); immediate active-watch cancellation on template revocation without resurrection on re-enable; atomic preflight with zero side effects on failure; owner-only (`0700`/`0600`) per-session runtime artifact materialization under `<profileDataDir>/cli-agent-runtime/sessions/<cliAgentId>/` with exit cleanup and startup orphan sweep; immutable revision snapshots preserving original `origin: 'bot'`, `launchedByBotId`, and frozen template provenance on owner resume and across template edit/rename/delete; Desktop **Preferences › CLI Agent Templates** management UI, tri-state bot Create/Edit/Sub-bot template picker, Skill Library and MCP delete/disable impact warnings, redacted provenance in **CLI Sessions**, read-only sanitized assigned template display on Remote Web, zero CSP violations, and unchanged Desktop owner Start Agent Session launches. Unit coverage: `apps/desktop/tests/cli-agent-templates.unit.ts` (12 tests), `apps/desktop/tests/cli-agent-runtime.unit.ts`, `apps/desktop/tests/cli-agent-watches.unit.ts`, `apps/desktop/tests/bot-cli-agent-tools.unit.ts`, `apps/desktop/tests/agents.unit.ts`, and `apps/desktop/tests/opengit-db.unit.ts`. Exercised against a stand-in AI endpoint and fake CLI harnesses; not exercised against live vendor accounts. |
| CLI-agent-backed bots and sub-bots (persistent interactive Antigravity CLI over MCP) | **Tested** | `bots-cli-backed` (5 tests across Desktop Electron and Remote Web): per-bot implementation backend persisted via forward-only `bots.sqlite` schema v25 (`backend = 'pi'` default vs `backend = 'cli-agent'` with `harnessId = 'antigravity'`, editable `cliModel` and `cliReasoningEffort`, persisted `cliSessionId`, and secret-redacted `cliLaunchConfig` snapshot); Desktop and Remote Web Create/Edit Bot dialogs (fixed backend/harness after creation, editable CLI model and reasoning effort with clean idle/post-turn restart and resume using the same conversation ID, CLI list/header badges and `compacting`/manual-control status indicators, hidden Pi model/reasoning and mid-turn Steer controls, exposed Desktop **Open terminal** plus Desktop/Remote Web **Compact conversation** and unified **New conversation** actions, and clear unavailable-CLI warnings/banners when Antigravity CLI is not installed); `create_bot` extended for CLI-backed sub-bots; single persistent interactive Antigravity CLI PTY per live bot session inside `bots/<botId>` (no per-turn `--print` cold starts or per-turn fake server-restart notices) with `--dangerously-skip-permissions`, `--model`, `--effort`, `--log-file`, and `--conversation` resume across idle disposal, unexpected exit, and app restarts (retaining non-resumable live sessions across idle sweeps) using hidden PTY ownership with zero Git worktrees/branches and zero entries in Agents, CLI Sessions, or Running Agents; Desktop live bot terminal attaching to the existing PTY with bounded secret-redacted scrollback preserved across detach/reattach, closing without killing the bot, suppressing idle disposal while attached, starting read-only by default with an explicit **Take control** interactive toggle, quick `/compact` and `Esc` controls, and per-bot `--log-file` diagnostics (omitted from Remote Web summaries); manual terminal input taking ownership to pause automatic inbox dispatch and idle compaction until settled without interleaving or duplicate transcript entries and without creating bot-to-bot response obligations; native Antigravity `/compact` for proactive idle compaction, lazy compact-on-resume (running `/compact` alone before dispatching the queued prompt with attachments), and explicit manual compaction reusing the dedicated persisted idle-compaction anchor, local-only eligibility (no provider calls), `Esc`/Stop cancellation, and per-anchor attempt guard without invoking Pi compaction APIs; unified destructive **New conversation** clearing `bot_messages`/pins/message-owned attachments/queued inbox/`cliSessionId`/`cliLaunchConfig` and starting a fresh Antigravity conversation while preserving `AGENTS.md`, rules, skills, skill-owned/unattached attachments, routines, workflows, channels, analytics, and Antigravity global storage; interactive `Esc` stop preference with fallback user-initiated interruption recording; local loopback Streamable HTTP MCP bridge exposing eligible `ToolCatalog` bot tools via isolated per-bot workspace plugins (`.agents/plugins/opengit-bot/` with `plugin.json`, `mcp_config.json`, `hooks.json`, and POSIX/Windows `hook-relay` emitting exact valid JSON replies `{"decision":"allow"}` / `{}` after spooling payloads with space-safe quoting, `0o600`/`0o700` on POSIX, cleaned on disposal/deletion, leaving non-bot Antigravity sessions and global MCP/hook configs untouched) with constant-time per-session bearer auth rejecting missing/wrong/cross-bot/revoked tokens, identical policy/communication/lineage checks, and `scope: 'bot'` mutating activity auditing; durable `bot.inbox` FIFO queueing without composer mid-turn steering; attachment path materialization without base64 media inlining and safe staging of external bot-to-bot path-only attachments inside the CLI bot's attachments directory; bounded `beforeSettle` direct response-obligation reminder retries on the same persistent session; incremental hook + transcript reconciliation into `bot_messages` correlating provider hook call IDs with synthetic Antigravity step-index transcript tool IDs (canonical transcript authoritative when available with deterministic tool-name + canonical-args + order matching across parallel, reversed-hook, deferred-result, identical, sequential, MCP, and manual terminal calls, canonicalizing native Antigravity file/shell/search tools such as `read_file`/`view_file`→`read`, `write_file`/`write_to_file`→`write`, `edit_file`/`replace_file_content`/`multi_replace_file_content`→`edit`, `run_command`→`bash`, `grep_search`/`grep`→`grep`, `find_files`/`find_by_name`→`find`, and `list_directory`/`list_dir`→`ls` with in-place arg aliasing, Pi-parity friendly summaries/display input and `Command` labels, canonical `sandbox`/`builtin`/mutating metric classification, preserved optional `rawToolName` + full raw provider arguments, non-destructive read-path and Desktop/Remote Web legacy truncated-JSON display fallback, clean hook-only fallback when no transcript is available, one tool row and one metric per real call, zero duplicate rows or lingering spinners, and preserved outgoing-message tool-chip suppression) with `bot_search_history` support and Antigravity `call_mcp_tool`/`MCP_TOOL` transcript parsing; readiness- and acceptance-aware automated prompt dispatch serializing automated prompt/command writes behind in-flight launches and readiness waits without pre-output fallback timers (allowing terminal attachment to display live startup output without attachment or manual input/echo bypassing readiness, ignoring pure ANSI/control-only chunks, resetting output-quiet settle on every startup chunk while suppressing short settle on intermediate loading/auth screens, recognizing cursor-positioned cross-chunk interactive ready screens without binary version coupling, isolating per-launch hook spools and dying prior-process stdout alongside resumed-launch mismatched-conversation hook filtering, and failing silent or perpetually-initializing startups cleanly at a separate bounded 30-second readiness timeout with zero prompt writes, hung-process termination, status reset out of `starting`, and recovery on subsequent turns), supporting cold `--conversation` resume without requiring `SessionStart`, observing a bounded 30-second prompt-acceptance window (cleared on valid current-attempt `PreInvocation`, `PreToolUse`, `Stop`, genuine assistant output, or transcript growth while ignoring stale events and local PTY echo, failing cleanly without automatic resend on dropped input, and cleaning up all timers/waiters/status on readiness timeout, acceptance timeout, write failure, process exit, abort, cancellation, or disposal), and persisting non-sensitive structured lifecycle diagnostics (`<botHome>/logs/cli-lifecycle.jsonl` plus OpenGit's rolling diagnostic log, correlated by bot ID, harness ID, turn/request ID, and launch attempt with non-sensitive output/hook evidence across CLI restarts); and parent Pi bot → Antigravity CLI sub-bot video-attachment delegation with `respond_to_message` round-trip and follow-up conversation continuity. Unit coverage: `apps/desktop/tests/bot-cli-persistent-interactive.unit.ts` (35 tests), `apps/desktop/tests/bot-cli-backend.unit.ts` (15 tests), `apps/desktop/tests/bot-idle-compaction-anchor.unit.ts` (9 tests), `apps/desktop/tests/cli-agent-conversations.unit.ts`, and `apps/desktop/tests/sqlite-migrator.unit.ts`. Automated tests use a deterministic interactive stand-in Antigravity CLI running inside real `node-pty` wired to the real local MCP bridge; CLI flags and generated workspace plugin structure (`plugin.json`, `mcp_config.json`, `hooks.json`) were additionally validated against the installed Antigravity CLI (`agy`). |
| Bot **New conversation** (destructive clear & model-context reset) | **Tested** | `bots-new-conversation` (3 tests across Desktop Electron and Remote Web) and `bots-cli-backed` (4 tests): unified per-bot **New conversation** action available for all Pi-backed and CLI-backed bots (including sub-bots) from bot chat menus, bot list context menus, Desktop CLI terminal diagnostics, and Channel sub-bot controls (Desktop + Remote Web parity), disabled while busy, compacting, under manual CLI control, or in degraded DB mode, with an explicit permanent-deletion confirmation dialog (including a highlighted pending-queued-prompts warning when prompts are queued, Cancel no-op, and clear preservation summary); transactionally deletes `bot_messages`, `bot_messages_fts`, `bot_message_pins`, `bot_message_attachments`, and message-owned `bot_attachments` rows/FTS/stored files/thumbnails while preserving bot identity/config, `AGENTS.md`, rules and skills (clearing dangling `source_message_id` links), skill-owned (`knowledge_id IS NOT NULL`) and unattached (`message_id IS NULL AND knowledge_id IS NULL`) attachments with content-hash deduplication integrity, routines, workflows, settings, channel events/cursors, and analytics/metrics; purges durable `bot.inbox` entries (cleaning newly created queued attachments and cancelling pending routine runs so no stale `running` run remains); resets `last_message`, `last_message_at`, `unread`, `idle_compaction_anchor_at`, compaction attempt guards, `pi_session_file`, `cli_session_id`, and `cli_launch_config`; disposes live sessions and deletes `chat-history.jsonl` (lazily recreated on next Pi turn) or resets the CLI process/sync watermark without touching Antigravity's global storage; broadcasts `bots:conversation-cleared` (Desktop renderer bridge and Remote Web SSE) alongside `bots:attachments`, `bots:pins`, and `bots:list` so open transcripts, search, pins, queued docks, and list previews reset immediately with a transient "New conversation started" indicator and zero persisted reset notice rows. Unit coverage: `apps/desktop/tests/bot-new-conversation.unit.ts` (8 tests), `apps/desktop/tests/bot-store.unit.ts`, `apps/desktop/tests/remote-web-server.unit.ts`, and `apps/desktop/tests/bot-cli-persistent-interactive.unit.ts`. |
| Sub-bot detail, direct chat, and management views (Desktop & Remote Web) | **Tested** | `bots-sub-bot-detail` (3 tests across Desktop Electron and Remote Web): sub-bots remain hidden from top-level Bots lists, sections, pinning, and drag/group controls on both Desktop and Remote Web while being fully accessible from their parent bot's **Channel** / **Channel & Sub-bots** participant roster (explicit **Open sub-bot** action and Desktop transcript preview drawer jump) with **Back** navigation returning to the parent Channel; reuses the standard Bot detail header and sub-views without duplicating UI, providing full parity for direct user Chat (normal user-origin turns with zero bot-to-bot response obligation and zero channel settle wake, queueing, Pi steering, attachments, pins, search, quotes, Markdown/outgoing rows, Compact, New conversation, Stop), Attachments, Knowledge (rules, bot-local skills, and #182 profile Skill Library inclusions/opt-outs), Routines, Workflows (Desktop read/write locked to sub-bot; Remote Web read-only), Settings/Edit (editable name, about, avatar, model/reasoning or CLI model/effort, and MCP server assignments; read-only canonical **Bot ID** row with **Copy** action beneath Name; fixed backend/harness and parentage; read-only inherited section; top-level-only pin/section/channel mutations hidden in UI and rejected server-side), Desktop live CLI terminal for CLI-backed sub-bots (Remote Web following top-level terminal limits), Activity log / Bots Dashboard / AI Request Inspector / Notifications attribution, sanitized `GET /api/bots/:id/channel` and `bots:channel` SSE on Remote Web, `/b/:subBotId` deep links, zero CSP violations and zero mobile horizontal overflow, and graceful recovery to parent Channel (or Bots list on concurrent parent cascade deletion) with notice when a sub-bot is deleted while open. Unit coverage: `apps/desktop/tests/bot-sub-bot-detail.unit.ts` (5 tests), `apps/desktop/tests/bot-store.unit.ts`, and `apps/desktop/tests/remote-web-server.unit.ts`. |
| Bot background tool execution & job management (`run_in_background`, `cancel_background`, `list_jobs`, `get_job`, `cancel_job`, `retry_job`) | **Tested** | `bots-background-jobs` (3 tests): bot-scoped `sandbox` tools (`run_in_background(command, { cwd?, timeoutMs? })` and `cancel_background(jobId)`, excluded from user Agent Chat and durable workflows, audited under `scope: 'bot'`) allowing bots to offload long-running shell commands onto the durable #105 jobs service (`bot.command` with `createdBy` bot provenance, `maxAttempts: 1`, default per-bot concurrency cap of 3 with queued excess, default 5 min / max 60 min timeout, process-tree termination on timeout/cancel, local unsandboxed privileges and cwd/shell/env semantics matching in-turn `bash`/`powershell` with no env/secrets in SQLite payloads, 16 KiB inline preview cap and 5 MiB full-output spill under `<botHome>/background-jobs/<jobId>.log`) so bot sessions remain immediately responsive to user messages while work runs, plus bot-only workflow-ineligible `jobs` category tools (`list_jobs` with full-dataset safe summary search/filters/sorting/pagination and `includeInternal` defaulting false, `get_job`, and `scope: 'bot'`-audited `cancel_job`/`retry_job` over all non-internal jobs while rejecting internal `workflow.advance` jobs with guidance to workflow controls and preserving `cancel_background` ownership). Terminal transitions enqueue exact-once wakes on the durable #103 `bot.background.wake` queue reusing the existing headless bot-wake path (`System · Background job`), coalescing burst completions on the queue and mid-run completions on queued follow-up prompts, dropping wakes cleanly for deleted or model-less bots, recording failures in the Application activity log, cancelling outstanding jobs on bot deletion and worktree removal (including `remove_cli_worktree` coordination; distinct from interactive managed CLI-agent sessions), and surfacing running/queued jobs with owning bot/creator context and mid-run **Cancel** in the **Background jobs** view. Unit coverage: `apps/desktop/tests/bot-background-jobs.unit.ts`, `apps/desktop/tests/bot-job-tools.unit.ts`, `apps/desktop/tests/jobs.unit.ts`, `apps/desktop/tests/bot-routines.unit.ts`, and `apps/desktop/tests/workflows.unit.ts`. Exercised against a stand-in AI endpoint; not exercised against live vendor accounts. |
| Bot AI usage/cost, tool & skill analytics & Bots Dashboard | **Tested** | `bots-metrics-dashboard` (2 tests), `bots-tool-skill-analytics` (2 tests): lightweight local AI usage/cost, tool-call, offered-tool, and skill-usage metric recording independent of full AI request capture (`bots.sqlite` schema v22–v23 `bot_traces`, `bot_turns`, `bot_ai_exchange_metrics`, `bot_tool_call_metrics`, `bot_turn_offered_tools`, `bot_skill_usage_metrics` with 90-day raw retention, and hourly/daily `bot_metrics_rollups`, `bot_tool_metrics_rollups`, `bot_skill_metrics_rollups` with 2-year retention; storing zero prompts/tool arguments/tool outputs/skill descriptions/skill instructions/search queries/headers/secrets; preferring provider cost over model pricing metadata; flagging unpriced/custom models as `unknown` rather than `$0` and omitted-usage fallbacks as `estimated`; idempotent best-effort writes); end-to-end correlation/causation lineage (`traceId`, `turnId`, `parentTurnId`, `causeKind`/`causeRef`, `triggerKind`, `delegationDepth`) propagated through `message_bot`, `sub_bot_settle`, steer, queued prompts, scheduled/manual/retried routines, background-job wakes, CLI agent watch wakes/timeouts, and durable `bot.inbox` restarts; independent **Record AI usage & cost metrics** toggle in **Preferences › Bots › Diagnostics**; and top-level Desktop **Bots Dashboard** view hosted in the primary application window (**View → Bots Dashboard** and Bots window header shortcut) with **Overview**, **Tools**, and **Skills** tabs backed by main-process aggregated SQL queries with date presets/custom ranges, time buckets, period comparisons, filters, KPI cards, CSP-safe SVG charts (zero inline styles / zero CSP errors), direct vs inclusive leaderboards and parent→child delegation edges without double-counting, per-tool outcomes/latency and unused-tool exploration (offered-never-called vs offered-not-called-in-range vs not-offered-in-period), per-skill lookup/`list_skills`/`run_skill_script` analytics with deleted/renamed skill history, never-looked-up indicators, and separate unresolved `not_found` targets, **Causation Explorer** tree with Activity log / AI Request Inspector drill-down, live refresh on `bots:metrics`, and degraded-DB handling. Unit coverage: `apps/desktop/tests/bot-metrics.unit.ts`, `apps/desktop/tests/bot-tool-skill-metrics.unit.ts`, `apps/desktop/tests/sqlite-migrator.unit.ts`, and `apps/desktop/tests/settings.unit.ts`. Exercised against a stand-in AI endpoint; not exercised against live vendor accounts. |

## Git providers

| Provider | State | Evidence and notes |
| --- | --- | --- |
| GitHub | **Tested** | Through your own `gh`; opengit never holds a token. The lists and the Actions view with a stand-in for the CLI (`github`, `actions`); what GitHub itself returns by the opt-in live test (5 tests, read-only). |
| GitHub Enterprise Server | **Tested** | Through the same `gh`, which says, asked with `gh auth status` once it matters (a remote that is not on github.com, so that nothing is asked of `gh` for the others), which servers it is signed in to: a remote on one of them counts as GitHub, and is asked of by the name `gh` takes, `server/owner/repository`, with the account signed in there; a server it is not signed in to is left alone as any other host, as is one that only looks like it. `github` "counts as GitHub once gh has said which server it is signed in to" (2 tests, with a stand-in for the CLI), and the reading of both of `gh`'s answers in `apps/desktop/tests/main-utils.unit.ts`. Not checked against a real Enterprise server: there is none to reach, and `gh` here is signed in to GitHub alone. |
| GitLab | **Tested** | Through your own `glab`; opengit never holds a token there either. Merge requests and issues with a stand-in for the CLI (`gitlab`, 6 tests): the list with what stands out about each, checked out, made new; the filter in GitLab's own syntax; issues listed, read with their comments, commented on, closed, reopened and created, and a branch made for one. A server of GitLab's own counts once `glab auth status` says it is signed in to it, as for GitHub's. The stand-in is written from what `glab` documents and from the names the GitLab API gives its entities, read in `glab`'s own client code; the arguments, the filter and the reading of the answers: `apps/desktop/tests/gitlab.unit.ts` (14). **Not checked against a real GitLab**: `glab` is not installed on the machine the tests ran on and there is no account there. |
| Azure DevOps | **Tested** | Through your own `az`, the Azure CLI, with its Azure DevOps extension; told the organization, the project and the repository from the remote's address, so it is asked nothing to find them. Pull requests and work items with a stand-in for the CLI (`azure`, 6 tests): the list, narrowed as its web list is; made new; work items listed by a query in WIQL and read with their description (kept as HTML, shown as Markdown) and the discussion under it; a comment added; one created; and one moved to another state, offered only those its type allows, as the service tells of the type. What each command prints was read from four places, and the row says which is which: the commands and their flags from the tool's own help and code, which is installed there; the shape of a pull request and of the connection data from the service itself, read anonymously from a public project; a work item and its comments from Microsoft's REST reference, as no public board answered; a work item type, with the states it allows and which lead where, from the service itself, read anonymously from a public project; and the tool's own words when nobody is signed in, seen by running it. The arguments, the queries, the reading of the answers, of HTML as Markdown and of a type's states: `apps/desktop/tests/azure.unit.ts` (23). **Not checked against a real organization**: there is none to reach. Three calls are not confirmed for that reason: the comments, the signed-in user and a work item type are read through `az devops invoke`, whose resource names come from the REST reference and not from a run. If the comments cannot be read, the work item is shown with the tool's reason under it. A work item is not closed or reopened as such: each project names its own states, so it is moved to one of those its type allows, and whether it is over is read from the category the service puts that state in. A server of one's own is not recognised, as the tool itself serves the service alone. |
| Bitbucket | **Tested** | Through its REST API with the API token the user already has for it: the service says one token serves both its API and git, so opengit asks git for the one it keeps for pushing to Bitbucket over HTTPS (`git credential fill`, with prompting disabled on every term, so Git Credential Manager and the like open no window), uses it for the call at hand and keeps nothing. It is read as the service's own definition of its API has it, fetched from the reference's OpenAPI document. Pull requests with a stand-in for the API on the machine (`bitbucket`, 2 tests): the list, checked out, made new, and narrowed by the API's query language; every request is checked for its path, its query and its authorization, and git for what it was asked, once. The address, the filter and the reading of answers: `apps/desktop/tests/bitbucket.unit.ts` (11). **Not checked against a real Bitbucket**: there is no account to reach. Not built: issues, as the API's definition has none any more; Bitbucket Server, which is another API; and whether a change merges cleanly or how its checks stand, which are other resources. A user who pushes over SSH has no token in git's store and would have to put one there. Where the API is answered can be set (`OPENGIT_BITBUCKET_API_URL`), which is how the tests stand one in. |
| Jira | **Tested** | A **Jira** section of its own in the left panel, wherever Atlassian's command-line tool for it (`acli`) is installed, as Jira is tied to no repository host: the work items assigned to you, or what a filter in JQL brings; one opened in the app by its key, with its description read from Atlassian Document Format and the discussion under it; a comment added; a branch made for it, named for its key and summary; and one made new in a project and of a type. `jira` with a stand-in for the tool (2 tests), answering on the commands its reference documents. **Read on a shape the reference does not show**: `acli` documents what to ask for, and one example of what `view --json` passes through (the REST API's object, with its `fields`), but not what a list prints; the list is read wherever in its answer the items are, and where an answer holds none it says so rather than showing an empty list. **Not checked against a real Jira**: the tool is closed-source and not installed here, and there is no site to reach. Not built: moving a work item to another state, as each project's workflow names its own; and who is signed in is not known, as the tool's status is text alone. |
| Trello | **Tested** | Through its REST API with the user's own key and token, given to the app as `TRELLO_API_KEY` and `TRELLO_TOKEN` in its environment and kept nowhere. A **Trello** section of its own in the left panel, wherever those are set, as Trello is tied to no repository host: the open cards the user is on, or what a search brings for a filter; one opened in the app by its short link, with its description and the comments under it; a comment added; archived, which Trello calls closing a card, and brought back; moved to another open list of its board; a branch made for it; and one made new in a board's first open list. `trello` with a stand-in for the API on the machine (2 tests), answering as the service's definition of its cards says, and checking that every request carried the key and the token. What each call takes is read from the reference's OpenAPI document, and the key and token from its authorization guide. The paths and the reading of answers: `apps/desktop/tests/trello.unit.ts` (6). **Not checked against a real Trello**: there is no key or token to reach it with. Left open by the definition itself: a search's answer is given there as a list of mixed objects, where the API is known to answer an object of `cards`; both are read. The filter is a query of words, as the definition describes it, and not the search box's operators, which the reference does not document. |
| Any other git host | **Tested** | Clone, push and pull over any remote: `repository`, `workflows`, against a local bare repository. |

## Git workflows and extensions

| Feature | State | Evidence and notes |
| --- | --- | --- |
| Gitflow | **Tested** | `gitflow`: initialized from the preferences after its names are checked, develop made from main; a feature started on develop and finished into it with a merge commit; a release and a hotfix finished into main and develop and tagged; a finish that stops on a conflict, then completes when run again after the merge is resolved and concluded in the app. Engine: `packages/core/tests/gitflow.test.ts` (10), including taking develop from the remote and refusing to start without a main. Not built: changing the recorded commit from inside the submodule, and automatic updates on checkout. |
| Git LFS | **Tested** | `tools`: reported as not installed when it is not, and install, fetch, pull and push. Engine: `packages/core/tests/lfs.test.ts`. git-lfs is not installed on the machine the tests ran on, so the end-to-end test puts a stand-in on the app's `PATH` and checks what it is asked to do; opengit's side is what is verified, not git-lfs itself. |
| Commit signing | **Tested** | `signing`: with a real SSH key, chosen in the preferences, a commit made in the app is signed and its signature holds; the badge on the commit reads Verified, and Signed or Unverified when it cannot be checked or matches no one allowed to have signed; a tag is signed from its dialog. OpenPGP: the key is chosen, generated and exported through the gpg program, which a stand-in answers for, as GPG is not installed on the machine the tests ran on. Engine: `packages/core/tests/signing.test.ts` (6). |
| GitHub Actions | **Tested** | `actions` (3 tests) with a stand-in for the CLI: the current branch's runs with how each ended, another branch's on a change of branch, a refresh, and why nothing shows when the CLI cannot be used. The arguments and the reading of the answer: `apps/desktop/tests/main-utils.unit.ts`. What the real `gh run list` returns: the opt-in live test. |

## Summary

| | Count |
| --- | --- |
| Tested | 71 |
| Built, unverified | 0 |

### Nothing is built but unverified

No feature is built but unverified: each is driven by a test. One part inside
a tested feature is built and not driven by any test, and its row says so: the
system handing the app a link clicked in another program (the app's taking of
the link is tested; the hand-over is not, as only the launch can be driven).
What no test does is act on a real service: a pull request, a fork, a comment
or an issue is created on none, and an issue is closed on none, as each would
leave something behind that is not the tests' to leave. Creation is gone
through with against a stand-in for each of GitHub, GitLab, Azure DevOps and
Bitbucket. The opt-in live test reads GitHub alone.

### Yours to decide

Three things would make this record say more, and none is the tests' to do
unasked:

1. **A pull request made for real.** It needs a repository of yours to make it
   on, and it would stay there.
2. **One real session of Claude Code.** It would confirm the live status
   against the agent itself; it uses your own account.
3. **A sample of what these services really answer.** Jira is built on the
   shape the reference shows for one command and not for a list; Bitbucket,
   Trello, GitLab and Azure DevOps on definitions and documents, never on a
   live answer. If you have one of them signed in, or a key and a token for
   Trello, three lines of what its list really prints (for Jira, of `acli jira
   workitem search --jql "assignee = currentUser()" --limit 3 --json`) would
   turn its row from a stand-in's word into the service's own, or show where
   the reading is wrong.

Everything was checked on macOS on Apple Silicon only, and GPG is not
installed on that machine, so OpenPGP signing was driven through a stand-in.

A test is named by its file without the suffix: `workflows` is
`apps/desktop/tests/workflows.e2e.ts`, and a quoted phrase is the name of
one of its tests.

## Running the tests

```sh
pnpm test      # unit tests, in every package
pnpm e2e       # end to end, in apps/desktop
```

The opt-in check against GitHub itself, which only reads public data
through your own `gh` login:

```sh
OPENGIT_LIVE_GITHUB=1 pnpm --filter opengit e2e tests/live-github.e2e.ts
```
