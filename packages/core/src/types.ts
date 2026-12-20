/**
 * Domain types shared by the git engine, the graph layout and the UI.
 */
import type { TextEncoding } from './encoding'

export type Sha = string

// ---------------------------------------------------------------------------
// Refs
// ---------------------------------------------------------------------------

export type RefType = 'head' | 'remote' | 'tag'

export interface Ref {
  /** Fully qualified name, e.g. `refs/heads/main`. */
  name: string
  /** Short name, e.g. `main`, `origin/main`, `v1.0.0`. */
  shortName: string
  type: RefType
  sha: Sha
  /** Remote name for remote refs, e.g. `origin`. */
  remote?: string
  /** Branch name on the remote for remote refs, e.g. `main`. */
  remoteBranch?: string
  /** Full target ref when this ref is symbolic, e.g. `refs/remotes/origin/main` for `refs/remotes/origin/HEAD`. */
  symref?: string
}

export type Head =
  | { type: 'branch'; name: string; sha: Sha }
  | { type: 'detached'; sha: Sha }
  | { type: 'unborn'; name: string }

export type CheckoutResult = Head & {
  /** True when `autostash` stashed changes that could not be re-applied cleanly, so the stash entry was kept. */
  stashKept?: boolean
  /** Paths left with merge conflicts when re-applying the autostash. */
  stashConflicts?: string[]
}

export interface Branch {
  /** `main` for local branches, `origin/main` for remote-tracking branches. */
  name: string
  /** Branch name without the remote prefix, e.g. `main`. */
  shortName: string
  sha: Sha
  isLocal: boolean
  isRemote: boolean
  remote?: string
  isCurrent: boolean
  /** Upstream short name, e.g. `origin/main`. */
  upstream?: string
  upstreamRemote?: string
  upstreamBranch?: string
  ahead: number
  behind: number
  /** The upstream no longer exists on the remote. */
  gone: boolean
}

export interface Remote {
  name: string
  fetchUrl?: string
  pushUrl?: string
  isDefault: boolean
}

export interface Tag {
  name: string
  /** The commit the tag points to (peeled for annotated tags). */
  sha: Sha
  /** The object the ref itself points to (the tag object for annotated tags). */
  refSha: Sha
  annotated: boolean
  message?: string
  tagger?: Identity
  date?: number
}

export interface Stash {
  /** 0-based index in the stash list, i.e. `stash@{0}`. */
  index: number
  sha: Sha
  message: string
  /** Branch the stash was created on. */
  branch: string
  /** Commit the stash was created on. */
  baseSha: Sha
  date: number
  /** The stash also contains untracked files. */
  untracked: boolean
}

export interface Submodule {
  name: string
  path: string
  url?: string
  sha: Sha
  branch?: string
  initialized: boolean
  modified: boolean
  untracked: boolean
  ahead: number
  behind: number
}

export interface Worktree {
  path: string
  name: string
  branch?: string
  sha: Sha
  isMain: boolean
  isBare: boolean
  locked: boolean
  prunable: boolean
}

// ---------------------------------------------------------------------------
// Commits
// ---------------------------------------------------------------------------

export interface Identity {
  name: string
  email: string
}

export interface Commit {
  sha: Sha
  parents: Sha[]
  author: Identity
  /** Epoch milliseconds. */
  authorDate: number
  committer: Identity
  /** Epoch milliseconds. */
  commitDate: number
  /** Full message, trimmed. */
  message: string
  /** First line of the message. */
  summary: string
  /** Everything after the summary line, trimmed. */
  body: string
}

/** A commit returned by branch comparison, noting whether an equivalent patch already exists on the other branch. */
export interface ComparedCommit extends Commit {
  /** True when `git log --cherry-mark` marks this commit `=`, meaning its patch-id is already applied on the other branch. */
  applied: boolean
}

/** Two-way commit comparison between `base` and `compare`, including patch-id equivalence detection. */
export interface BranchComparison {
  base: string
  compare: string
  baseSha: Sha
  compareSha: Sha
  /** Best common ancestor of `base` and `compare`, or null for unrelated histories. */
  mergeBase: Sha | null
  /** Commits on `compare` not reachable from `base`, newest first. */
  ahead: ComparedCommit[]
  /** Commits on `base` not reachable from `compare`, newest first. */
  behind: ComparedCommit[]
  aheadTruncated: boolean
  behindTruncated: boolean
}

// ---------------------------------------------------------------------------
// Working tree status
// ---------------------------------------------------------------------------

/** Single-letter status codes as reported by `git status --porcelain`. */
export type StatusCode = ' ' | 'M' | 'A' | 'D' | 'R' | 'C' | 'T' | 'U' | '?' | '!'

export type FileChangeKind =
  | 'modified'
  | 'added'
  | 'deleted'
  | 'renamed'
  | 'copied'
  | 'typechange'
  | 'untracked'
  | 'conflicted'

export interface FileChange {
  path: string
  /** Previous path for renames and copies. */
  originalPath?: string
  /** Status of the change staged in the index; `' '` when nothing is staged. */
  indexStatus: StatusCode
  /** Status of the unstaged change in the working tree; `' '` when in sync with the index. */
  worktreeStatus: StatusCode
  /** Primary kind, used for icons and labels. */
  kind: FileChangeKind
  staged: boolean
  unstaged: boolean
  untracked: boolean
  conflicted: boolean
  submodule?: {
    modified: boolean
    untracked: boolean
  }
}

export interface WorkingTreeStatus {
  head: Head
  /** Branch tracking summary; absent when HEAD is detached or unborn. */
  branch?: {
    name: string
    upstream?: string
    ahead: number
    behind: number
    gone: boolean
  }
  files: FileChange[]
  /** No staged, unstaged, untracked or conflicted files. */
  clean: boolean
  stagedCount: number
  unstagedCount: number
  untrackedCount: number
  conflictCount: number
}

export type InProgressOperation =
  | {
      type: 'merge'
      /** Commits being merged in. */
      heads: Sha[]
      origHead?: Sha
      message?: string
      conflicted: string[]
    }
  | {
      type: 'rebase'
      onto: Sha
      origHead: Sha
      /** Branch being rebased; absent for a detached HEAD. */
      branch?: string
      /** 1-based index of the commit being applied. */
      step: number
      total: number
      /** Commit the rebase stopped at. */
      stoppedSha?: Sha
      /** Stopped because of an `edit` action rather than a conflict. */
      stoppedForEdit: boolean
      /** The last action that was applied, e.g. `pick a1b2c3d`. */
      lastAction?: string
      autostash?: Sha
      /** True for the legacy `rebase-apply` backend. */
      am: boolean
      conflicted: string[]
    }
  | {
      type: 'cherry-pick'
      heads: Sha[]
      origHead?: Sha
      conflicted: string[]
    }
  | {
      type: 'revert'
      heads: Sha[]
      origHead?: Sha
      conflicted: string[]
    }

// ---------------------------------------------------------------------------
// Diffs
// ---------------------------------------------------------------------------

export type FileDiffStatus =
  | 'modified'
  | 'added'
  | 'deleted'
  | 'renamed'
  | 'copied'
  | 'typechange'
  | 'unmerged'

export type DiffLineType = 'context' | 'insert' | 'delete'

export interface DiffLine {
  type: DiffLineType
  oldLineNumber: number | null
  newLineNumber: number | null
  /** Line text without the leading `+`/`-`/space marker and without the newline. */
  text: string
  /** The newline is missing at the end of file (`\ No newline at end of file`). */
  noNewline: boolean
}

export interface Hunk {
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  /** Function/section context header, when present. */
  section?: string
  lines: DiffLine[]
}

export interface FileDiff {
  path: string
  oldPath: string
  status: FileDiffStatus
  binary: boolean
  oldMode?: string
  newMode?: string
  /** Blob ids, for image diffs and to fetch full contents. */
  oldSha?: string
  newSha?: string
  similarity?: number
  additions: number
  deletions: number
  hunks: Hunk[]
  /** Old and new contents are images (png, jpg, gif, bmp, webp, ico, svg?). */
  isImage: boolean
  /** The diff was cut off because it exceeded the requested size limit. */
  truncated: boolean
}

export interface FileContent {
  path: string
  content: string
  binary: boolean
  size: number
  truncated: boolean
  /** False when the bytes are not UTF-8, so that `content` is not what they say in UTF-8. Absent when this was not checked. */
  utf8?: boolean
  /** The encoding the file was read as: the one its bytes say it is in, unless another was asked for. */
  encoding?: TextEncoding
}

export interface BlameLine {
  sha: Sha
  /** 1-based line number. */
  line: number
  author: Identity
  authorDate: number
  summary: string
  text: string
}

export interface TextSearchMatch {
  path: string
  /** 1-based. */
  line: number
  /** 1-based, counted in UTF-16 code units, as a text box counts positions. */
  column: number
  /** Full text of the matching line. */
  text: string
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

/**
 * Outcome of an operation that can stop on conflicts (merge, rebase,
 * cherry-pick, revert, pull, stash apply).
 */
export interface OperationOutcome {
  status: 'clean' | 'conflicts' | 'noop'
  conflicted: string[]
  detail?: string
  /**
   * Changes stashed for the operation could not be applied again once it had
   * succeeded. They are kept in the stash, and `conflicted` lists the files
   * to resolve; no operation is waiting to be continued.
   */
  stashConflicts?: boolean
}

export type MergeOutcome = OperationOutcome & {
  result: 'merged' | 'fast-forwarded' | 'already-up-to-date' | 'conflicts' | 'no-merge-base'
  sha?: Sha
}

export interface GitProgress {
  phase: string
  /** 0-100, or null when unknown. */
  percent: number | null
  /** Raw progress line from git. */
  text: string
}

export type ProgressCallback = (progress: GitProgress) => void

export interface ConfigEntry {
  key: string
  value: string
  scope: 'local' | 'global' | 'system' | 'worktree' | 'unknown'
  file?: string
}

/** Gitflow's names, as git-flow keeps them in the repository's configuration. */
export interface GitflowConfig {
  /** The branch of what is in production. */
  main: string
  /** The branch of what is being made for the next release. */
  develop: string
  /** The prefixes of the branches of each kind. */
  feature: string
  release: string
  hotfix: string
  /** What goes before the name of a release or a hotfix to make its tag. */
  versionTag: string
}

export type GitflowKind = 'feature' | 'release' | 'hotfix'

export interface FinishGitflowOptions {
  /** Replay a feature on develop before merging it, so that it lands as a straight line. */
  rebase?: boolean
  /** Delete the branch once its work is where it belongs. Deleted unless told not to. */
  delete?: boolean
  /** The message of the tag of a release or hotfix. Its name unless given. */
  tagMessage?: string
}

/** How finishing a Gitflow branch went: all the way through, or as far as a conflict. */
export interface GitflowOutcome {
  status: 'clean' | 'conflicts'
  conflicted: string[]
  /** What stopped it, when something did. */
  detail?: string
  /** What was done, in order, counting what an earlier attempt had already done. */
  done: string[]
}

/** How a repository signs commits and tags, as git is configured to do it. */
export interface SigningConfig {
  /** Whether commits are signed, as `commit.gpgsign` says. False when nothing says so. */
  signCommits: boolean
  signTags: boolean
  /** `gpg.format`: OpenPGP, git's default, or SSH. Anything else set there reads as OpenPGP here. */
  format: 'openpgp' | 'ssh'
  /** `user.signingkey`: a key's id for OpenPGP, or the file of a public key for SSH. Empty when unset. */
  key: string
  /** `gpg.program`, when the repository or the user has set it. */
  gpgProgram: string
  /** `gpg.ssh.allowedSignersFile`, when set: who may have made an SSH signature. */
  allowedSigners: string
}

/** A secret key on the computer that commits can be signed with. */
export interface SigningKey {
  id: string
  name: string
  email: string
}

/**
 * Whether a commit is signed, and if it is, whether its signature holds.
 * `unknown` is what git calls a signature of unknown validity, which an SSH
 * signature has when the key is not among those allowed to have signed;
 * `error` is one that could not be checked at all, for want of the program or
 * of the file of allowed signers. Neither is a verification.
 */
export type CommitSignature =
  | { signed: false }
  | { signed: true; validity: 'good' | 'unknown' | 'bad' | 'expired' | 'revoked' | 'error'; key: string; signer: string; email: string }

/** What an ignore rule covers: the file, every file with its extension, everything in its parent folder, or a folder itself. */
export type IgnoreScope = 'file' | 'extension' | 'directory' | 'folder'

export interface HookInfo {
  /** e.g. `pre-commit`. */
  name: string
  enabled: boolean
  /** A real hook exists (as opposed to git's `.sample` template). */
  exists: boolean
  path: string
  content: string
}

// ---------------------------------------------------------------------------
// Engine options. These are part of the contract with the UI, so they live
// here rather than with the Node-only engine.
// ---------------------------------------------------------------------------

export interface LogOptions {
  limit?: number
  skip?: number
  /** Revisions to walk. Defaults to all refs, so remote branches and tags are included. */
  refs?: string[]
  /** Only commits touching these paths. */
  paths?: string[]
  author?: string
  /** Match against the commit message. */
  message?: string
  since?: string
  until?: string
  noMerges?: boolean
  firstParent?: boolean
}

export interface CompareBranchesOptions {
  /** Maximum commits to load per side (default 500; 0 or negative means unlimited). */
  limit?: number
}

export interface CommitSearchQuery {
  /** Free-form expression matching message, author/committer name & email, and commit hash (supports glob and regex). */
  query?: string
  /** Interpret `query` as a case-insensitive regular expression. */
  regex?: boolean
  /** Revisions/ref selectors to search within; defaults to `--all`. */
  refs?: readonly string[]
  text?: string
  author?: string
  /** Full or abbreviated sha. */
  sha?: string
  since?: string
  until?: string
  limit?: number
}

export type DiffKind = 'unstaged' | 'staged' | 'worktree'

export interface DiffFilter {
  /** Restrict to a single path. */
  path?: string
  paths?: string[]
  /** Context lines around changes, default 3. */
  contextLines?: number
  ignoreWhitespace?: boolean
  /** Stop reading a file's diff after this many bytes and mark it truncated. */
  maxBytes?: number
}

export interface CommitDiffOptions extends DiffFilter {
  /** For merge commits: 0-based parent to diff against. Defaults to the first parent. */
  parent?: number
}

export interface BlobContent {
  size: number
  truncated: boolean
  bytes: Uint8Array
}

export interface TextSearchOptions {
  text: string
  caseSensitive?: boolean
  regex?: boolean
  wholeWord?: boolean
  /** `"worktree"` (default) or a commit/ref to search at. */
  rev?: string
  /** Limit to these paths or directories. */
  paths?: string[]
  maxMatches?: number
}

export interface CommitOptions {
  message: string
  /** Replace the last commit, keeping its author. */
  amend?: boolean
  /** Allow a commit with no staged changes. */
  allowEmpty?: boolean
  /** Append a `Signed-off-by` line. */
  signoff?: boolean
  /** Skip the pre-commit and commit-msg hooks. */
  noVerify?: boolean
  /** Override the author. */
  author?: Identity
  /** Override the author date. */
  date?: Date | string
}

export interface CheckoutOptions {
  /** A branch, remote branch (`origin/main`), tag, sha or revision expression. */
  ref: string
  /** When `ref` is a remote branch, also create a local branch of the same name tracking it. */
  createLocal?: boolean
  /** Detach HEAD at `ref`. */
  detach?: boolean
  /** Stash uncommitted changes first and re-apply them afterwards. */
  autostash?: boolean
  /** Discard local changes that would be overwritten. */
  force?: boolean
}

export interface MergeOptions {
  /** Branch, ref or sha to merge into the current branch. */
  ref: string
  noFf?: boolean
  ffOnly?: boolean
  squash?: boolean
  /** Leave the merge staged without committing, so the message can be edited. */
  noCommit?: boolean
  noEdit?: boolean
  /** e.g. `ours`, `theirs` (passed as `-X`). */
  strategyOption?: string
  message?: string
  autostash?: boolean
  noVerify?: boolean
}

export interface RebaseStep {
  sha: string
  action: 'pick' | 'squash' | 'fixup' | 'reword' | 'edit' | 'drop'
  /** Replacement message for `reword`, or the combined message for `squash`. */
  message?: string
}

export interface InteractiveRebaseOptions {
  /** Commit to build on. */
  onto: string
  /** The commits to replay, oldest first, in their new order. */
  steps: RebaseStep[]
  autostash?: boolean
}

export interface CherryPickOptions {
  noCommit?: boolean
  /** For merge commits: 1-based parent number whose changes are picked. */
  mainline?: number
  noVerify?: boolean
}

export interface RevertOptions {
  noCommit?: boolean
  noEdit?: boolean
  /** For merge commits: 1-based parent number to treat as the mainline, i.e. whose side is kept. */
  mainline?: number
}

export interface FetchOptions {
  /** Defaults to every remote. */
  remote?: string
  /** Extra refspec, e.g. `main`. */
  refspec?: string
  /** Delete remote-tracking refs that no longer exist on the remote. */
  prune?: boolean
  tags?: boolean
  depth?: number
  force?: boolean
  timeoutMs?: number
  onProgress?: ProgressCallback
}

export interface PullOptions extends FetchOptions {
  /** Remote branch to integrate. Defaults to the current branch's upstream branch. */
  branch?: string
  rebase?: boolean
  ffOnly?: boolean
  autostash?: boolean
  noVerify?: boolean
}

export interface PushOptions {
  remote?: string
  /** Branch to push; defaults to the current branch. */
  branch?: string
  /** Push and set the upstream to `<remote>/<branch>`. */
  setUpstream?: boolean
  forceWithLease?: boolean
  force?: boolean
  tags?: boolean
  /** Delete `branch` on the remote. */
  delete?: boolean
  onProgress?: ProgressCallback
}

export interface CloneOptions {
  branch?: string
  depth?: number
  /** Also clone submodules. */
  recursive?: boolean
  bare?: boolean
  onProgress?: ProgressCallback
}

export interface StashPushOptions {
  message?: string
  includeUntracked?: boolean
  /** Include ignored files too. */
  all?: boolean
  keepIndex?: boolean
  /** Only stash these paths. */
  paths?: string[]
}

export interface CreateTagOptions {
  name: string
  /** Commit to tag; defaults to HEAD. */
  sha?: string
  /** A message creates an annotated tag. */
  message?: string
  sign?: boolean
  force?: boolean
}

export interface AddWorktreeOptions {
  path: string
  /** Existing branch to check out in the worktree. */
  branch?: string
  /** Create a new branch with this name starting at `sha` (default: HEAD). */
  newBranch?: string
  sha?: string
  detach?: boolean
  force?: boolean
}

export type ConfigScope = 'local' | 'global' | 'system' | 'worktree'

export interface MergeStages {
  /** Common ancestor content; null when there is no base stage. */
  base: string | null
  /** Content from the current branch (stage 2). */
  ours: string | null
  /** Content being merged in (stage 3). */
  theirs: string | null
  /** Current working tree content, including conflict markers. */
  result: string
  binary: boolean
  /** Stage blob SHAs, populated for binary/image conflicts. */
  stageShas?: { base: Sha | null; ours: Sha | null; theirs: Sha | null }
  /** True when the conflicted path is an image format the browser can preview. */
  isImage?: boolean
}

export interface RerereStatus {
  enabled: boolean
  /** Conflicted paths that still need manual resolution. */
  remaining: string[]
  /** Conflicted paths pre-resolved by `git rerere`. */
  resolved: string[]
}

export interface RefSnapshot {
  head: Head
  /** Fully-qualified ref name -> sha, for every branch, remote-tracking ref and tag. */
  refs: Record<string, Sha>
  timestamp: number
}

/** A public SSH key, as shown in preferences. */
export interface SshKey {
  /** Absolute path of the private key. */
  privateKeyPath: string
  publicKey: string
  algorithm: string
  bits: number
}

/** A diff or merge tool git knows how to start. */
export interface DiffToolInfo {
  /** The name `--tool` takes. */
  id: string
  name: string
  /** Whether git found it installed; a tool set up in git's config always counts as installed. */
  available: boolean
}

/** What to compare in a diff tool, or the conflicted file to resolve in a merge tool. */
export interface DiffToolRequest {
  path: string
  /** The tool's name for `--tool`; empty for the one git's config names. */
  tool: string
  /** Open the merge tool on a conflicted file, instead of comparing. */
  merge?: boolean
  /** The index against the working tree when neither is set; `cached` compares HEAD with the index. */
  cached?: boolean
  /** The revision to compare from; with no `to`, against the working tree. */
  from?: string
  to?: string
}

/** Options for proactive target-branch conflict detection. */
export interface TargetConflictCheckOptions {
  /** Explicit git ref to check against (overrides auto-detection and base-branch patterns). */
  targetRef?: string
  /** Target branch name of an open pull request for the current branch (prioritized, overrides `baseBranchPatterns`). */
  prBaseBranch?: string
  /** Glob patterns (1 per entry, `!` prefix excludes) limiting candidate base branches. Defaults to `['**']`. */
  baseBranchPatterns?: readonly string[]
}

/** Proactive check predicting whether merging a target branch into HEAD will conflict. */
export interface TargetConflictCheck {
  targetRef: string
  targetName: string
  /** Remote name when `targetRef` is a remote-tracking branch (e.g. `origin`). */
  targetRemote?: string
  behind: number
  conflicted: string[]
}

/** 1-based inclusive line range in the common base file. */
export interface LineSpanOverlap {
  start: number
  end: number
}

/** One file touched by both the current checkout and another worktree or branch. */
export interface FileOverlap {
  path: string
  lineOverlaps: LineSpanOverlap[]
}

/** Another worktree or active branch touching files modified in the current checkout. */
export interface BranchOverlap {
  source: 'worktree' | 'remote-branch' | 'local-branch'
  name: string
  refOrPath: string
  author?: string
  updatedAt?: number
  files: FileOverlap[]
}

export interface OverlapReport {
  baseRef: string | null
  currentFiles: string[]
  overlaps: BranchOverlap[]
}

/** How a branch was determined to have all of its commits included in a target branch. */
export type MergedBranchMatch = 'ancestor' | 'patch-id' | 'squash'

/** A local or remote branch whose commits are all included in a chosen target branch. */
export interface MergedBranchCandidate {
  /** `feature/foo` for local branches, `origin/feature/foo` for remote-tracking branches. */
  name: string
  /** Branch name without the remote prefix, e.g. `feature/foo`. */
  shortName: string
  /** Full ref name, e.g. `refs/heads/feature/foo` or `refs/remotes/origin/feature/foo`. */
  fullRef: string
  sha: Sha
  isLocal: boolean
  isRemote: boolean
  remote?: string
  /** True when this local branch is currently checked out as HEAD in this repository. */
  isCurrent: boolean
  /** Path of the worktree where this local branch is checked out, if checked out in any linked/other worktree. */
  worktreePath?: string
  /** Name of the worktree where this local branch is checked out, if checked out in another worktree. */
  worktreeName?: string
  /** True when the other worktree is the repository's primary (main) worktree, which cannot be removed. */
  worktreeIsMain?: boolean
  /** True when the other worktree is locked and cannot be removed without forcing. */
  worktreeLocked?: boolean
  /** True when the other linked worktree had uncommitted or untracked changes (or could not be verified clean) at scan time. */
  worktreeDirty?: boolean
  /** Upstream short name for local branches, e.g. `origin/feature/foo`. */
  upstream?: string
  /** True when the local branch's upstream no longer exists on the remote. */
  gone: boolean
  /** True when this branch is the direct upstream/local counterpart of the chosen target branch. */
  isTargetCounterpart: boolean
  /** True when this branch is a remote's default branch (from `refs/remotes/<remote>/HEAD`) or its local counterpart. */
  isDefaultBranch: boolean
  /** How this branch's commits were matched against the target branch. */
  matchKind: MergedBranchMatch
  /** Number of non-merge commits on this branch not directly reachable from the target (0 for direct ancestors and identical-tree merge tips). */
  unmergedCommitCount: number
  /** Tip commit date in epoch milliseconds. */
  commitDate: number
  /** Tip commit author name. */
  authorName: string
  /** First line of the tip commit message. */
  summary: string
}

/** Result of scanning all local and remote branches against a target branch. */
export interface MergedBranchesResult {
  target: string
  targetFullRef: string
  targetSha: Sha
  branches: MergedBranchCandidate[]
  totalChecked: number
}

export interface FindMergedBranchesOptions {
  /** Maximum target-side commits scanned per unmerged branch for patch-ID matching (default 5000). */
  maxTargetCommits?: number
}

// ---------------------------------------------------------------------------
// Smart amend hint & diff-based TODO check
// ---------------------------------------------------------------------------

/** Result of evaluating whether HEAD is eligible for smart-amend defaulting. */
export interface SmartAmendInfo {
  /** True when HEAD is a single-parent commit authored by the current Git identity and not in any remote branch. */
  eligible: boolean
  /** Current HEAD commit SHA, or null when HEAD is unborn or unresolvable. */
  headSha: Sha | null
  /** Full trimmed message of HEAD when eligible, for prefilling the commit box. */
  headMessage?: string
}

/** Which working-tree change set produced a TODO match. */
export type TodoChangeSource = 'staged' | 'unstaged' | 'untracked'

/** One TODO comment found on an added or changed line in the working tree. */
export interface TodoMatch {
  /** Repo-relative POSIX path of the file. */
  path: string
  /** Previous path when the file was renamed or copied. */
  oldPath?: string
  /** 1-based line number in the new version of the file. */
  line: number
  /** 1-based character column where the TODO marker starts on the line. */
  column: number
  /** Full text of the added/changed line. */
  text: string
  /** Which working-tree change set the match came from. */
  source: TodoChangeSource
}

/** Which working-tree diff sets to inspect for TODO comments. */
export type TodoScanScope = 'staged' | 'unstaged' | 'all'

export interface TodoScanOptions {
  /** Which diff sets to scan (`staged`, `unstaged` including untracked, or `all`). Defaults to `'all'`. */
  scope?: TodoScanScope
  /** Maximum number of matches returned before truncating (default 500). */
  maxMatches?: number
}

/** Result of scanning working-tree diffs for TODO comments on added/changed lines. */
export interface TodoScanResult {
  matches: TodoMatch[]
  /** True when additional matches existed beyond `maxMatches`. */
  truncated: boolean
}
