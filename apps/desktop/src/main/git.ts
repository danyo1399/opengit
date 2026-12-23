import * as core from '@opengit/core/git'
import type { GitProgress, ProgressCallback, Worktree } from '@opengit/core'
import type { CheckoutSummary } from '../shared/types'
import { classifyWorktreeFiles, DEFAULT_IGNORED_ARTIFACT_PATTERNS } from '../shared/worktreeStatus'
import type { GitApi } from '../shared/api'
import { CheckoutCache } from './checkoutCache'
import type { RepoManager } from './repos'

/** Largest image served through IPC as a data URL. */
const MAX_IMAGE_BYTES = 32 * 1024 * 1024

/** Sniff an image format from its leading bytes. */
export function imageMimeType(bytes: Uint8Array): string | null {
  const ascii = (offset: number, length: number): string =>
    String.fromCharCode(...bytes.subarray(offset, offset + length))
  if (bytes.length >= 8 && ascii(0, 8) === '\u0089PNG\r\n\u001a\n') return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 6 && /^GIF8[79]a$/.test(ascii(0, 6))) return 'image/gif'
  if (bytes.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') return 'image/webp'
  if (bytes.length >= 2 && ascii(0, 2) === 'BM') return 'image/bmp'
  if (bytes.length >= 6 && ascii(0, 4) === '\0\0\u0001\0') return 'image/x-icon'
  if (bytes.length >= 12 && ascii(4, 8) === 'ftypavif') return 'image/avif'
  const head = ascii(0, Math.min(bytes.length, 512))
    .replace(/^\u00ef\u00bb\u00bf/, '')
    .trimStart()
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return 'image/svg+xml'
  return null
}

export interface GitApiContext {
  repos: RepoManager
  /** Called with `--progress` output from fetch, pull, push and clone. */
  onProgress: (repoPath: string, progress: GitProgress) => void
  /** Told when git could not sign in to a remote; see `retryingSignIn`. */
  signIn?: SignInRecovery
  /** Configured untracked artifact patterns to ignore by default in checkout summaries. */
  getIgnoredArtifactPatterns?: () => Promise<readonly string[]>
  /** Shared cache and in-flight deduplicator for checkout scans across worktrees and windows. */
  checkoutCache?: CheckoutCache
}

/** What can be done when git could not sign in to a remote with a token opengit gave it. */
export interface SignInRecovery {
  /** Set aside each token the host now refuses; true when one was, so that git may try again without it. */
  recover: () => Promise<boolean>
  /** What to tell the user, given git's output, when the sign-in still fails. */
  hint: (output: string) => Promise<string | undefined>
  /** What to tell the user when git failed with a repository-not-found / 403 error caused by org OAuth/SAML restrictions. */
  accessHint?: (output: string) => Promise<string | undefined>
}

/**
 * Run a command that talks to a remote. When git could not sign in, a token
 * the host has since refused is set aside and the command is run once more,
 * with the user's own credentials; a failure after that carries a hint.
 * Retrying is safe: a command refused at sign-in did nothing.
 */
export async function retryingSignIn<T>(recovery: SignInRecovery | undefined, run: () => Promise<T>): Promise<T> {
  const hinted = async (error: unknown): Promise<unknown> => {
    if (recovery && error instanceof core.AuthError && !error.hint) {
      error.hint = await recovery.hint(`${error.stderr}\n${error.stdout}`)
    } else if (recovery?.accessHint && error instanceof core.GitError && !(error instanceof core.AuthError)) {
      const hint = await recovery.accessHint(`${error.stderr}\n${error.stdout}`)
      if (hint) {
        const auth = new core.AuthError(error.message, error.args, error.exitCode, error.stdout, error.stderr, error.cwd)
        auth.hint = hint
        return auth
      }
    }
    return error
  }
  try {
    return await run()
  } catch (error) {
    if (!(error instanceof core.AuthError) || !recovery || !(await recovery.recover())) throw await hinted(error)
  }
  try {
    return await run()
  } catch (error) {
    throw await hinted(error)
  }
}

interface ResolvedDefaultBranch {
  name: string
  remoteName: string | null
  remoteRef: string | null
  localRef: string | null
  shas: Set<string>
  refShas: Map<string, string>
}

/** Resolve the repository's default branch (remote tracking ref and/or local branch) for unpushed and merged checks. */
async function resolveDefaultBranch(repo: core.Repo, worktrees: readonly Worktree[]): Promise<ResolvedDefaultBranch | null> {
  const [override, listedRemotes] = await Promise.all([
    core.getDefaultBranchOverride(repo),
    core.listRemotes(repo).catch(() => []),
  ])
  const orderedRemotes = [...listedRemotes]
    .sort((a, b) => {
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1
      if (a.name === 'origin') return -1
      if (b.name === 'origin') return 1
      return a.name.localeCompare(b.name)
    })
    .map((remote) => remote.name)
  const defaultRemote = orderedRemotes[0] ?? null

  let name: string | null = null
  let remoteName: string | null = defaultRemote
  let remoteRef: string | null = null
  let localRef: string | null = null
  const shas = new Set<string>()
  const refShas = new Map<string, string>()

  const remember = (ref: string, sha: string | null): boolean => {
    if (!sha) return false
    shas.add(sha)
    refShas.set(ref, sha)
    return true
  }

  if (override) {
    for (const remote of orderedRemotes) {
      const candidateRef = `refs/remotes/${remote}/${override}`
      if (remember(candidateRef, await core.revParse(repo, candidateRef))) {
        name = override
        remoteName = remote
        remoteRef = candidateRef
        break
      }
    }
    const localCandidateRef = `refs/heads/${override}`
    if (remember(localCandidateRef, await core.revParse(repo, localCandidateRef))) {
      name = override
      localRef = localCandidateRef
    }
  }

  if (!name) {
    if (defaultRemote) {
      const symbolic = await core.getDefaultBranch(repo, defaultRemote)
      if (symbolic) {
        const candidateRef = `refs/remotes/${defaultRemote}/${symbolic}`
        if (remember(candidateRef, await core.revParse(repo, candidateRef))) {
          name = symbolic
          remoteRef = candidateRef
        }
      }
      if (!remoteRef) {
        for (const candidate of ['main', 'master']) {
          const candidateRef = `refs/remotes/${defaultRemote}/${candidate}`
          if (remember(candidateRef, await core.revParse(repo, candidateRef))) {
            name = candidate
            remoteRef = candidateRef
            break
          }
        }
      }
    }

    const localCandidates = name ? [name] : ['main', 'master']
    for (const candidate of localCandidates) {
      const candidateRef = `refs/heads/${candidate}`
      if (remember(candidateRef, await core.revParse(repo, candidateRef))) {
        if (!name) name = candidate
        localRef = candidateRef
        break
      }
    }

    if (!name) {
      const mainBranch = worktrees.find((worktree) => worktree.isMain)?.branch
      if (mainBranch) {
        const candidateRef = `refs/heads/${mainBranch}`
        if (remember(candidateRef, await core.revParse(repo, candidateRef))) {
          name = mainBranch
          localRef = candidateRef
        }
      }
    }
  }

  if (!name || (!remoteRef && !localRef)) return null
  return { name, remoteName, remoteRef, localRef, shas, refShas }
}

interface ReflogEntry {
  sha: string
  subject: string
}

/** Read recent reflog entries for `ref`, newest first. */
async function readReflog(repo: core.Repo, ref: string, limit = 200): Promise<ReflogEntry[]> {
  const out = await repo.run(['log', '-g', '-n', String(limit), '--format=%H%x00%gs', '--end-of-options', ref], { allowFailure: true })
  if (out.exitCode !== 0 || !out.stdout) return []
  const entries: ReflogEntry[] = []
  for (const line of out.stdout.split('\n')) {
    if (!line) continue
    const sep = line.indexOf('\0')
    if (sep <= 0) continue
    entries.push({ sha: line.slice(0, sep), subject: line.slice(sep + 1) })
  }
  return entries
}

/**
 * True when `sha` lies directly on `targetRef`'s first-parent history.
 * When `sha` is an ancestor of `targetRef` but not on its first-parent chain,
 * `sha` was merged into `targetRef` as a side branch via a merge commit.
 */
async function isOnFirstParent(repo: core.Repo, sha: string, targetRef: string, targetSha: string | undefined): Promise<boolean> {
  if (targetSha === sha) return true
  const out = await repo.run(['rev-list', '--first-parent', '--ancestry-path', '--parents', '--end-of-options', `${sha}..${targetRef}`], {
    allowFailure: true,
  })
  if (out.exitCode !== 0) return true
  const lines = out.stdout.split('\n').filter(Boolean)
  if (lines.length === 0) return false
  const parts = lines[lines.length - 1].split(' ')
  return parts[1] === sha
}

/** True when `defaultRef`'s reflog shows `sha` landed there via merging `branch`. */
function defaultReflogMergedBranch(
  entries: readonly ReflogEntry[],
  sha: string,
  branch: string,
  defaultRemote: string | null,
): boolean {
  for (const entry of entries) {
    if (entry.sha !== sha || !entry.subject.startsWith('merge ')) continue
    const colon = entry.subject.indexOf(': ')
    if (colon <= 6) continue
    const mergedRef = entry.subject.slice(6, colon)
    if (mergedRef === branch || mergedRef === `refs/heads/${branch}`) return true
    if (defaultRemote !== null && (mergedRef === `${defaultRemote}/${branch}` || mergedRef === `refs/remotes/${defaultRemote}/${branch}`)) {
      return true
    }
  }
  return false
}

/**
 * True when `branch`'s reflog shows `sha` was produced on that branch via a commit,
 * cherry-pick, revert, merge, or non-empty rebase (rather than created from or reset to another branch).
 */
function branchReflogProducedCommit(entries: readonly ReflogEntry[], sha: string): boolean {
  if (entries.length === 0 || entries[0].sha !== sha) return false
  let i = 0
  while (i + 1 < entries.length && entries[i + 1].sha === sha) i++
  const subject = entries[i].subject
  if (/^(?:commit|am)(?:\s*\([^)]*\))?:/.test(subject)) return true
  if (/^(?:cherry-pick|revert):/.test(subject)) return true
  if (/^merge\b.*:\s*Merge made by\b/.test(subject)) return true
  const rebaseFinish = /^rebase(?:\s+-\w+)*\s*(?:\(finish\)|finished):.*?\bonto\s+([0-9a-f]{7,64})\b/.exec(subject)
  if (rebaseFinish) return !sha.startsWith(rebaseFinish[1])
  return false
}

/** Count commits reachable from `sha` that are not reachable from `baseRef`. */
async function countUnpushed(
  repo: core.Repo,
  baseRef: string,
  sha: string,
  refShas: ReadonlyMap<string, string>,
): Promise<number> {
  if (refShas.get(baseRef) === sha) return 0
  const out = await repo.run(['rev-list', '--count', '--end-of-options', `${baseRef}..${sha}`], { allowFailure: true })
  if (out.exitCode !== 0) return 0
  const count = Number.parseInt(out.stdout.trim(), 10)
  return Number.isFinite(count) && count >= 0 ? count : 0
}

/** Memoized non-ancestor merge detection, keyed by repository root and the immutable target and tip SHAs. */
const nonAncestorMergeCache = new Map<string, number | null>()
const NON_ANCESTOR_MERGE_CACHE_LIMIT = 2000

/**
 * Number of the tip's unique commits that landed on `targetSha` via rebase, cherry-pick,
 * or squash merge even though the tip itself is not an ancestor of the target, or `null`
 * when nothing landed. Cached because a tip SHA and a target SHA are both immutable.
 */
async function landedMergeCommitCount(repo: core.Repo, targetSha: string, tipSha: string): Promise<number | null> {
  const key = `${repo.rootDir}\u0000${targetSha}\u0000${tipSha}`
  const cached = nonAncestorMergeCache.get(key)
  if (cached !== undefined) return cached
  let count: number | null = null
  try {
    const matches = await core.detectNonAncestorMerges(repo, targetSha, [tipSha])
    count = matches.get(tipSha)?.unmergedCommitCount ?? null
  } catch {
    count = null
  }
  if (nonAncestorMergeCache.size >= NON_ANCESTOR_MERGE_CACHE_LIMIT) nonAncestorMergeCache.clear()
  nonAncestorMergeCache.set(key, count)
  return count
}

export function createGitApi(context: GitApiContext): GitApi {
  const repo = (repoPath: string) => context.repos.get(repoPath)
  /** Forward `--progress` output of a repository's network operations. */
  const progress = (repoPath: string): ProgressCallback => (value) => context.onProgress(repoPath, value)
  /** Run a command that talks to a remote, recovering from a refused token. */
  const remote = <T>(run: () => Promise<T>): Promise<T> => retryingSignIn(context.signIn, run)
  // Default to ttlMs: 0 so standalone callers/tests get in-flight dedupe without TTL staleness when raw git CLI mutates repos.
  const checkoutCache = context.checkoutCache ?? new CheckoutCache({ ttlMs: 0 })

  const scanCheckouts = async (current: core.Repo, ignoredPatterns: readonly string[]): Promise<CheckoutSummary[]> => {
    const list = (await core.listWorktrees(current)).filter((worktree) => !worktree.isBare)
    const defaultBranch = await resolveDefaultBranch(current, list)

    const uniqueTargets = defaultBranch
      ? [defaultBranch.remoteRef, defaultBranch.localRef].filter((ref, index, refs): ref is string => {
          if (!ref) return false
          const sha = defaultBranch.refShas.get(ref)
          return refs.findIndex((other) => other && defaultBranch.refShas.get(other) === sha) === index
        })
      : []

    let defaultReflogPromise: Promise<ReflogEntry[]> | null = null
    const getDefaultReflog = (): Promise<ReflogEntry[]> => {
      if (!defaultBranch?.localRef) return Promise.resolve([])
      defaultReflogPromise ??= readReflog(current, defaultBranch.localRef)
      return defaultReflogPromise
    }

    // What goes on in a checkout is only known by looking at it, so each is opened for itself.
    const summarise = async (wtPath: string, name: string, isMain: boolean, locked = false): Promise<CheckoutSummary> => {
      const own = await core.openRepo(wtPath)
      if (!own) {
        return {
          path: wtPath,
          name,
          sha: '',
          isMain,
          locked,
          missing: true,
          changed: 0,
          trackedChanged: 0,
          untrackedChanged: 0,
          ignoredUntrackedCount: 0,
          unpushed: 0,
          mergedIntoDefault: true,
          hasMergedCommits: false,
          ...(defaultBranch ? { defaultBranch: defaultBranch.name } : {}),
          ahead: 0,
          behind: 0,
        }
      }
      const status = await core.getStatus(own)
      const changes = { modified: 0, added: 0, deleted: 0, conflicted: 0 }
      for (const file of status.files) {
        if (file.conflicted) changes.conflicted++
        else if (file.kind === 'added' || file.kind === 'untracked' || file.kind === 'copied') changes.added++
        else if (file.kind === 'deleted') changes.deleted++
        else changes.modified++
      }
      const { trackedChanged, untrackedChanged, ignoredUntrackedCount } = classifyWorktreeFiles(status.files, ignoredPatterns)
      const branch = status.head.type === 'branch' || status.head.type === 'unborn' ? status.head.name : undefined
      const sha = status.head.type === 'unborn' ? '' : status.head.sha

      let unpushed = 0
      if (sha) {
        if (status.branch?.upstream && !status.branch.gone) {
          unpushed = status.branch.ahead
        } else if (defaultBranch) {
          const compareRef = branch === defaultBranch.name ? defaultBranch.remoteRef : (defaultBranch.remoteRef ?? defaultBranch.localRef)
          if (compareRef) unpushed = await countUnpushed(current, compareRef, sha, defaultBranch.refShas)
        }
      }

      let mergedIntoDefault = true
      let hasMergedCommits = false
      if (sha && defaultBranch && branch !== defaultBranch.name) {
        const matchedTargets: string[] = []
        for (const targetRef of uniqueTargets) {
          if (defaultBranch.refShas.get(targetRef) === sha || (await core.isAncestor(current, sha, targetRef).catch(() => false))) {
            matchedTargets.push(targetRef)
          }
        }
        mergedIntoDefault = matchedTargets.length > 0
        if (mergedIntoDefault) {
          for (const targetRef of matchedTargets) {
            if (!(await isOnFirstParent(current, sha, targetRef, defaultBranch.refShas.get(targetRef)))) {
              hasMergedCommits = true
              break
            }
          }
          if (!hasMergedCommits && branch) {
            const defaultReflog = await getDefaultReflog()
            if (defaultReflogMergedBranch(defaultReflog, sha, branch, defaultBranch.remoteName)) {
              hasMergedCommits = true
            } else {
              const branchReflog = await readReflog(current, `refs/heads/${branch}`)
              if (branchReflogProducedCommit(branchReflog, sha)) {
                hasMergedCommits = true
              }
            }
          }
        } else {
          // A squashed or rebased branch is never an ancestor of the target, so compare
          // what landed on each target ref by commit identity instead of by ancestry.
          for (const targetRef of uniqueTargets) {
            const targetSha = defaultBranch.refShas.get(targetRef)
            if (!targetSha || targetSha === sha) continue
            const landed = await landedMergeCommitCount(current, targetSha, sha)
            if (landed === null) continue
            mergedIntoDefault = true
            if (landed > 0) hasMergedCommits = true
            break
          }
        }
      }
      // A branch merged by squash or rebase keeps its original commits, which are not
      // ancestors of the default branch, so its "unpushed" count would be misleading.
      if (mergedIntoDefault) unpushed = 0

      return {
        path: wtPath,
        name,
        branch,
        sha,
        isMain,
        locked,
        missing: false,
        changed: status.files.length,
        trackedChanged,
        untrackedChanged,
        ignoredUntrackedCount,
        unpushed,
        mergedIntoDefault,
        hasMergedCommits,
        ...(defaultBranch ? { defaultBranch: defaultBranch.name } : {}),
        changes,
        ahead: status.branch?.ahead ?? 0,
        behind: status.branch?.behind ?? 0,
      }
    }
    return Promise.all(list.map((worktree) => summarise(worktree.path, worktree.name, worktree.isMain, worktree.locked)))
  }

  return {
    status: async (p) => core.getStatus(await repo(p)),
    refs: async (p) => core.getRefs(await repo(p)),
    head: async (p) => core.getHead(await repo(p)),
    branches: async (p) => core.listBranches(await repo(p)),
    tags: async (p) => core.listTags(await repo(p)),
    remotes: async (p) => core.listRemotes(await repo(p)),
    stashes: async (p) => core.listStashes(await repo(p)),
    submodules: async (p) => core.listSubmodules(await repo(p)),
    worktrees: async (p) => core.listWorktrees(await repo(p)),
    checkouts: async (p, options) => {
      const current = await repo(p)
      const ignoredPatterns = context.getIgnoredArtifactPatterns
        ? await context.getIgnoredArtifactPatterns()
        : DEFAULT_IGNORED_ARTIFACT_PATTERNS
      const patternsKey = ignoredPatterns.join('\0')
      return checkoutCache.getOrScan(current.commonDir, patternsKey, () => scanCheckouts(current, ignoredPatterns), options)
    },
    log: async (p, options) => core.getLog(await repo(p), options),
    commit: async (p, sha) => core.getCommit(await repo(p), sha),
    revParse: async (p, rev) => core.revParse(await repo(p), rev),
    formatPatch: async (p, rev) => core.formatPatch(await repo(p), rev),
    revRange: async (p, range, options) => core.listRevRange(await repo(p), range, options),
    isAncestor: async (p, ancestor, descendant) => core.isAncestor(await repo(p), ancestor, descendant),
    mergeBase: async (p, a, b) => core.mergeBase(await repo(p), a, b),
    compareBranches: async (p, base, compare, options) => core.compareBranches(await repo(p), base, compare, options),
    searchCommits: async (p, query) => core.searchCommits(await repo(p), query),
    listFiles: async (p, rev) => core.listFiles(await repo(p), rev),
    diffTools: async (p) => core.listDiffTools(p ? await repo(p) : undefined),
    openDiffTool: async (p, request) => core.openDiffTool(await repo(p), request),
    searchCode: async (p, options) => core.searchText(await repo(p), options),
    operation: async (p) => core.getOperation(await repo(p)),

    diffWorkingTree: async (p, kind, filter) => core.diffWorkingTree(await repo(p), kind, filter),
    workingTreePatch: async (p, kind, paths) => core.workingTreePatch(await repo(p), kind, paths),
    diffCommit: async (p, sha, options) => core.diffCommit(await repo(p), sha, options),
    diffBetween: async (p, from, to, filter) => core.diffBetween(await repo(p), from, to, filter),
    diffAgainstWorkingTree: async (p, rev, filter) => core.diffAgainstWorkingTree(await repo(p), rev, filter),
    diffUntracked: async (p, path, options) => core.diffUntracked(await repo(p), path, options),
    fileContent: async (p, rev, path, options) => core.getFileContent(await repo(p), rev, path, options),
    blobContent: async (p, blob, options) => core.getBlobContent(await repo(p), blob, options),
    imageDataUrl: async (p, blob) => {
      const content = await core.readBlob(await repo(p), blob, { maxBytes: MAX_IMAGE_BYTES })
      if (!content || content.truncated) return null
      const mime = imageMimeType(content.bytes)
      return mime ? `data:${mime};base64,${Buffer.from(content.bytes).toString('base64')}` : null
    },
    blame: async (p, path, options) => core.blame(await repo(p), path, options),
    fileHistory: async (p, path, options) => core.getFileHistory(await repo(p), path, options),

    stage: async (p, paths) => core.stage(await repo(p), paths),
    stageAll: async (p, options) => core.stageAll(await repo(p), options),
    unstage: async (p, paths) => core.unstage(await repo(p), paths),
    unstageAll: async (p) => core.unstageAll(await repo(p)),
    discard: async (p, paths) => core.discard(await repo(p), paths),
    discardAll: async (p) => core.discardAll(await repo(p)),
    ignoreTracked: async (p, file, scope) => core.trackedByIgnore(await repo(p), file, scope),
    ignore: async (p, files, scope, options) => core.ignorePaths(await repo(p), files, scope, options),
    applyPatch: async (p, patch, options) => core.applyPatch(await repo(p), patch, options),
    commitChanges: async (p, options) => core.commit(await repo(p), options),
    identity: async (p) => core.getIdentity(await repo(p)),
    checkSmartAmend: async (p) => core.checkSmartAmend(await repo(p)),
    scanWorkingTreeTodos: async (p, options) => core.scanWorkingTreeTodos(await repo(p), options),

    createBranch: async (p, name, options) => core.createBranch(await repo(p), name, options),
    renameBranch: async (p, oldName, newName) => core.renameBranch(await repo(p), oldName, newName),
    deleteBranch: async (p, name, options) => {
      const handle = await repo(p)
      return options?.remote ? remote(() => core.deleteBranch(handle, name, options)) : core.deleteBranch(handle, name, options)
    },
    checkout: async (p, options) => core.checkout(await repo(p), options),
    setUpstream: async (p, branch, upstream) => core.setUpstream(await repo(p), branch, upstream),
    moveBranch: async (p, name, target, mode) => core.moveBranch(await repo(p), name, target, mode),
    canFastForward: async (p, branch, to) => core.canFastForward(await repo(p), branch, to),
    fastForward: async (p, branch, to) => core.fastForward(await repo(p), branch, to),
    defaultBranch: async (p, remote) => core.getDefaultBranch(await repo(p), remote),
    defaultBranchOverride: async (p) => core.getDefaultBranchOverride(await repo(p)),
    setDefaultBranchOverride: async (p, branch) => {
      const handle = await repo(p)
      await core.setDefaultBranchOverride(handle, branch)
      checkoutCache.invalidate(handle.commonDir)
    },
    branchBase: async (p, branch) => core.getBranchBase(await repo(p), branch),
    findMergedBranches: async (p, target, options) => core.findMergedBranches(await repo(p), target, options),

    merge: async (p, options) => core.merge(await repo(p), options),
    previewMerge: async (p, ref) => core.previewMerge(await repo(p), ref),
    checkTargetConflicts: async (p, targetOrOptions) => core.checkTargetConflicts(await repo(p), targetOrOptions),
    detectOverlaps: async (p) => core.detectOverlaps(await repo(p)),
    interactiveRebase: async (p, options) => core.interactiveRebase(await repo(p), options),
    cherryPick: async (p, shas, options) => core.cherryPick(await repo(p), shas, options),
    revert: async (p, shas, options) => core.revert(await repo(p), shas, options),
    reset: async (p, target, mode) => core.reset(await repo(p), target, mode),
    abortOperation: async (p) => core.abortOperation(await repo(p)),
    continueOperation: async (p) => core.continueOperation(await repo(p)),
    skipCommit: async (p) => core.skipCommit(await repo(p)),

    fetch: async (p, options) => remote(async () => core.fetch(await repo(p), { ...options, onProgress: progress(p) })),
    pull: async (p, options) => remote(async () => core.pull(await repo(p), { ...options, onProgress: progress(p) })),
    push: async (p, options) => remote(async () => core.push(await repo(p), { ...options, onProgress: progress(p) })),
    addRemote: async (p, name, url) => core.addRemote(await repo(p), name, url),
    removeRemote: async (p, name) => core.removeRemote(await repo(p), name),
    setRemoteUrl: async (p, name, url, kind) => core.setRemoteUrl(await repo(p), name, url, kind),

    stashPush: async (p, options) => core.stashPush(await repo(p), options),
    stashApply: async (p, index, options) => core.stashApply(await repo(p), index, options),
    stashPop: async (p, index, options) => core.stashPop(await repo(p), index, options),
    stashDrop: async (p, index) => core.stashDrop(await repo(p), index),
    stashEditMessage: async (p, index, message) => core.stashEditMessage(await repo(p), index, message),
    stashShow: async (p, index) => core.stashShow(await repo(p), index),

    createTag: async (p, options) => core.createTag(await repo(p), options),
    deleteTag: async (p, name, options) => {
      const handle = await repo(p)
      if (options?.remote) await remote(() => core.deleteRemoteTag(handle, name, options.remote!, progress(p)))
      await core.deleteTag(handle, name)
    },
    pushTags: async (p, names, options) => remote(async () => core.pushTags(await repo(p), names, { ...options, onProgress: progress(p) })),
    addWorktree: async (p, options) => core.addWorktree(await repo(p), options),
    removeWorktree: async (p, path, options) => core.removeWorktree(await repo(p), path, options),
    pruneWorktrees: async (p) => core.pruneWorktrees(await repo(p)),
    isWorktreeClean: async (p, worktreePath) => core.isWorktreeClean(await repo(p), worktreePath),
    setWorktreeLocked: async (p, path, locked) => core.setWorktreeLocked(await repo(p), path, locked),

    getConfig: async (p, key) => core.getConfig(await repo(p), key),
    setConfig: async (p, key, value, options) => core.setConfig(await repo(p), key, value, options),
    listConfig: async (p, options) => core.listConfig(await repo(p), options),

    mergeStages: async (p, path) => core.getMergeStages(await repo(p), path),
    resolveConflict: async (p, path, content) => core.resolveConflict(await repo(p), path, content),
    takeConflictSide: async (p, path, side) => core.takeConflictSide(await repo(p), path, side),
    deleteConflictedFile: async (p, path) => core.deleteConflictedFile(await repo(p), path),
    rerereStatus: async (p) => core.getRerereStatus(await repo(p)),
    forgetRerere: async (p, path) => core.forgetRerere(await repo(p), path),

    listHooks: async (p) => core.listHooks(await repo(p)),
    setHookEnabled: async (p, name, enabled) => core.setHookEnabled(await repo(p), name, enabled),
    saveHook: async (p, name, content) => core.saveHook(await repo(p), name, content),

    lfsInstalled: () => core.isLfsInstalled(),
    isLfsRepo: async (p) => core.isLfsRepo(await repo(p)),
    installLfs: async (p) => core.installLfs(await repo(p)),
    lfsFetch: async (p) => core.lfsFetch(await repo(p)),
    lfsPull: async (p) => core.lfsPull(await repo(p)),
    lfsPush: async (p) => core.lfsPush(await repo(p)),

    signingConfig: async (p) => core.signingConfig(await repo(p)),
    setSigningConfig: async (p, patch) => core.setSigningConfig(await repo(p), patch),
    secretKeys: async (p) => core.listSecretKeys(await repo(p)),
    generateSecretKey: async (p, who) => core.generateSecretKey(await repo(p), who),
    exportPublicKey: async (p, keyId) => core.exportPublicKey(await repo(p), keyId),
    commitSignature: async (p, sha) => core.commitSignature(await repo(p), sha),

    gitflowConfig: async (p) => core.gitflowConfig(await repo(p)),
    initGitflow: async (p, config) => core.initGitflow(await repo(p), config),
    startGitflowBranch: async (p, kind, name) => {
      const config = await core.gitflowConfig(await repo(p))
      if (!config) throw new Error('Gitflow is not initialised in this repository.')
      return core.startGitflowBranch(await repo(p), config, kind, name)
    },
    finishGitflowBranch: async (p, branch, options) => {
      const config = await core.gitflowConfig(await repo(p))
      if (!config) throw new Error('Gitflow is not initialised in this repository.')
      return core.finishGitflowBranch(await repo(p), config, branch, options)
    },

    snapshot: async (p) => core.snapshotRefs(await repo(p)),
    restoreRefs: async (p, snapshot, options) => core.restoreRefs(await repo(p), snapshot, options),
    backupWorktree: async (p) => core.createWorktreeBackup(await repo(p)),
    restoreWorktree: async (p, sha) => core.applyWorktreeBackup(await repo(p), sha),
    indexTree: async (p) => core.writeIndexTree(await repo(p)),
    restoreIndex: async (p, tree) => core.readTreeIntoIndex(await repo(p), tree),
    submoduleUpdate: async (p, submodulePath) => remote(async () => core.updateSubmodule(await repo(p), submodulePath, progress(p))),
    addSubmodule: async (p, url, submodulePath) => remote(async () => core.addSubmodule(await repo(p), url, submodulePath, progress(p))),
    storeStash: async (p, sha, message) => core.storeStash(await repo(p), sha, message),

    sshKeys: () => core.listSshKeys(),
    generateSshKey: (options) => core.generateSshKey(options),
  }
}
