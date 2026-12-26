import { promises as fs } from 'node:fs'
import path from 'node:path'
import * as core from '@opengit/core/git'
import type { GitProgress, ProgressCallback, Worktree } from '@opengit/core'
import type { CheckoutSummary } from '../shared/types'
import { classifyWorktreeFiles, DEFAULT_IGNORED_ARTIFACT_PATTERNS } from '../shared/worktreeStatus'
import type { GitApi } from '../shared/api'
import { CheckoutCache, CheckoutScanMemo, type ReflogEntry } from './checkoutCache'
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
  /** Optional hook notified right before a linked worktree is removed (e.g. to cancel background bot jobs in it). */
  onBeforeRemoveWorktree?: (worktreePath: string) => void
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

const NUL = '%00'
const REMOTE_HEAD_REF = /^refs\/remotes\/([^/]+)\/HEAD$/
const DEFAULT_REFLOG_LIMIT = 200
const BRANCH_REFLOG_LIMIT = 50
const FIRST_PARENT_BATCH_LIMIT = 500
const FULL_SHA_PATTERN = /^[0-9a-f]{40,64}$/i
const ZERO_SHA_PATTERN = /^0+$/

interface RefSnapshot {
  refShas: Map<string, string>
  remoteHeadSymrefs: Map<string, string>
  branchUpstreams: Map<string, string>
  currentBranchUpstreamRemote: string | null
  tipInfoBySha: Map<string, core.TipInfo>
}

interface DefaultBranchConfig {
  override: string | null
  remotes: string[]
}

function normalizeBranchOverride(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const stripped = trimmed.startsWith('refs/heads/') ? trimmed.slice('refs/heads/'.length) : trimmed
  if (!stripped || stripped === 'HEAD' || stripped === '@' || stripped.startsWith('-')) return null
  return stripped
}

function parseNulRecords(out: string, width: number): string[][] {
  const tokens = out.replace(/\0\r?\n/g, '\0').split('\0')
  const rows: string[][] = []
  for (let i = 0; i + width <= tokens.length; i += width) rows.push(tokens.slice(i, i + width))
  return rows
}

/** Read all local and remote refs, symrefs, upstreams, and tip commit metadata in one git call. */
async function readRefSnapshot(repo: core.Repo): Promise<RefSnapshot> {
  const out = await repo.run(
    [
      'for-each-ref',
      'refs/heads',
      'refs/remotes',
      `--format=%(refname)${NUL}%(objectname)${NUL}%(symref)${NUL}%(HEAD)${NUL}%(upstream)${NUL}%(tree)${NUL}%(parent)${NUL}`,
    ],
    { allowFailure: true },
  )
  const refShas = new Map<string, string>()
  const remoteHeadSymrefs = new Map<string, string>()
  const branchUpstreams = new Map<string, string>()
  let currentBranchUpstreamRemote: string | null = null
  const tipInfoBySha = new Map<string, core.TipInfo>()
  if (out.exitCode !== 0 || !out.stdout) {
    return { refShas, remoteHeadSymrefs, branchUpstreams, currentBranchUpstreamRemote, tipInfoBySha }
  }

  for (const [refName, objectName, symref, head, upstream, tree, parent] of parseNulRecords(out.stdout, 7)) {
    const remoteHeadMatch = REMOTE_HEAD_REF.exec(refName)
    if (remoteHeadMatch) {
      if (symref) remoteHeadSymrefs.set(remoteHeadMatch[1], symref)
      continue
    }
    if (objectName) refShas.set(refName, objectName)
    if (refName.startsWith('refs/heads/') && upstream) {
      branchUpstreams.set(refName, upstream)
    }
    if (head === '*' && upstream.startsWith('refs/remotes/')) {
      const remoteName = upstream.slice('refs/remotes/'.length).split('/')[0]
      if (remoteName) currentBranchUpstreamRemote = remoteName
    }
    if (objectName && tree && !tipInfoBySha.has(objectName)) {
      tipInfoBySha.set(objectName, { tree, isMerge: parent.trim().includes(' ') })
    }
  }

  return { refShas, remoteHeadSymrefs, branchUpstreams, currentBranchUpstreamRemote, tipInfoBySha }
}

/** Read the default-branch override and configured remote names in one git config call. */
async function readDefaultBranchConfig(repo: core.Repo): Promise<DefaultBranchConfig> {
  const out = await repo.run(
    ['config', '--null', '--get-regexp', '^(opengit\\.defaultbranch|remote\\..+\\.(url|pushurl|fetch|push|vcs))$'],
    { allowFailure: true },
  )
  let override: string | null = null
  const remoteSet = new Set<string>()
  if (out.exitCode !== 0 || !out.stdout) return { override, remotes: [] }

  const trimmed = out.stdout.endsWith('\0') ? out.stdout.slice(0, -1) : out.stdout
  if (!trimmed) return { override, remotes: [] }
  for (const record of trimmed.split('\0')) {
    const nl = record.indexOf('\n')
    const key = (nl < 0 ? record : record.slice(0, nl)).toLowerCase()
    const value = nl < 0 ? '' : record.slice(nl + 1)
    if (key === 'opengit.defaultbranch') {
      override = normalizeBranchOverride(value)
    } else if (key.startsWith('remote.')) {
      const rawKey = nl < 0 ? record : record.slice(0, nl)
      const lastDot = rawKey.lastIndexOf('.')
      if (lastDot > 'remote.'.length) {
        const remoteName = rawKey.slice('remote.'.length, lastDot)
        if (remoteName) remoteSet.add(remoteName)
      }
    }
  }

  return { override, remotes: [...remoteSet] }
}

/** Resolve the repository's default branch purely from batched config, ref snapshot, and worktrees. */
function resolveDefaultBranchFromSnapshot(
  config: DefaultBranchConfig,
  refs: RefSnapshot,
  worktrees: readonly Worktree[],
): ResolvedDefaultBranch | null {
  const remoteSet = new Set(config.remotes)
  const defaultRemoteName = remoteSet.has('origin')
    ? 'origin'
    : config.remotes.length === 1
      ? config.remotes[0]
      : refs.currentBranchUpstreamRemote && remoteSet.has(refs.currentBranchUpstreamRemote)
        ? refs.currentBranchUpstreamRemote
        : null

  const orderedRemotes = [...config.remotes].sort((a, b) => {
    const aDefault = a === defaultRemoteName
    const bDefault = b === defaultRemoteName
    if (aDefault !== bDefault) return aDefault ? -1 : 1
    if (a === 'origin') return -1
    if (b === 'origin') return 1
    return a.localeCompare(b)
  })
  const defaultRemote = orderedRemotes[0] ?? null

  let name: string | null = null
  let remoteName: string | null = defaultRemote
  let remoteRef: string | null = null
  let localRef: string | null = null
  const shas = new Set<string>()
  const refShas = new Map<string, string>()

  const remember = (ref: string): boolean => {
    const sha = refs.refShas.get(ref)
    if (!sha) return false
    shas.add(sha)
    refShas.set(ref, sha)
    return true
  }

  if (config.override) {
    for (const remote of orderedRemotes) {
      const candidateRef = `refs/remotes/${remote}/${config.override}`
      if (remember(candidateRef)) {
        name = config.override
        remoteName = remote
        remoteRef = candidateRef
        break
      }
    }
    const localCandidateRef = `refs/heads/${config.override}`
    if (remember(localCandidateRef)) {
      name = config.override
      localRef = localCandidateRef
    }
  }

  if (!name) {
    if (defaultRemote) {
      const symref = refs.remoteHeadSymrefs.get(defaultRemote)
      const prefix = `refs/remotes/${defaultRemote}/`
      if (symref && symref.startsWith(prefix)) {
        const symbolic = symref.slice(prefix.length)
        if (symbolic && remember(symref)) {
          name = symbolic
          remoteRef = symref
        }
      }
      if (!remoteRef) {
        for (const candidate of ['main', 'master']) {
          const candidateRef = `refs/remotes/${defaultRemote}/${candidate}`
          if (remember(candidateRef)) {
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
      if (remember(candidateRef)) {
        if (!name) name = candidate
        localRef = candidateRef
        break
      }
    }

    if (!name) {
      const mainBranch = worktrees.find((worktree) => worktree.isMain)?.branch
      if (mainBranch) {
        const candidateRef = `refs/heads/${mainBranch}`
        if (remember(candidateRef)) {
          name = mainBranch
          localRef = candidateRef
        }
      }
    }
  }

  if (!name || (!remoteRef && !localRef)) return null
  return { name, remoteName, remoteRef, localRef, shas, refShas }
}

/** Read recent reflog entries via `git log -g` (used for reftable repos or oversized tail lines). */
async function readReflogViaGit(repo: core.Repo, ref: string, limit: number): Promise<ReflogEntry[]> {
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
 * Read recent reflog entries for `ref`, newest first. For standard files-backend
 * repositories, reads only the trailing chunk directly with stat-based caching.
 */
async function readReflog(
  repo: core.Repo,
  ref: string,
  limit: number,
  usesReftable: boolean,
  memo: CheckoutScanMemo,
): Promise<ReflogEntry[]> {
  if (usesReftable || !ref.startsWith('refs/')) {
    return readReflogViaGit(repo, ref, limit)
  }

  const logsRoot = path.resolve(repo.commonDir, 'logs')
  const logPath = path.resolve(logsRoot, ...ref.split('/'))
  if (!logPath.startsWith(logsRoot + path.sep)) {
    return readReflogViaGit(repo, ref, limit)
  }

  let stat: { ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }
  try {
    stat = await fs.stat(logPath, { bigint: true })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      memo.deleteReflog(logPath, limit)
      return []
    }
    return readReflogViaGit(repo, ref, limit)
  }

  const cached = memo.getReflog(logPath, limit, stat)
  if (cached !== undefined) return cached

  if (stat.size === 0n) {
    const empty: ReflogEntry[] = []
    memo.setReflog(logPath, limit, stat, empty)
    return empty
  }

  const chunkBytes = limit <= 50 ? 16 * 1024 : 64 * 1024
  const offset = stat.size > BigInt(chunkBytes) ? Number(stat.size - BigInt(chunkBytes)) : 0
  let text: string
  try {
    if (offset === 0) {
      text = await fs.readFile(logPath, 'utf8')
    } else {
      const readLen = chunkBytes
      const handle = await fs.open(logPath, 'r')
      try {
        const buffer = Buffer.allocUnsafe(readLen)
        const { bytesRead } = await handle.read(buffer, 0, readLen, offset)
        text = buffer.subarray(0, bytesRead).toString('utf8')
      } finally {
        await handle.close()
      }
      const firstNewline = text.indexOf('\n')
      if (firstNewline < 0) return readReflogViaGit(repo, ref, limit)
      text = text.slice(firstNewline + 1)
    }
  } catch {
    return readReflogViaGit(repo, ref, limit)
  }

  const entries: ReflogEntry[] = []
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0 && entries.length < limit; i--) {
    const line = lines[i].endsWith('\r') ? lines[i].slice(0, -1) : lines[i]
    if (!line) continue
    const tab = line.indexOf('\t')
    if (tab <= 0) continue
    const header = line.slice(0, tab)
    const firstSpace = header.indexOf(' ')
    if (firstSpace < 0) continue
    const secondSpace = header.indexOf(' ', firstSpace + 1)
    const sha = secondSpace < 0 ? header.slice(firstSpace + 1) : header.slice(firstSpace + 1, secondSpace)
    if (!FULL_SHA_PATTERN.test(sha) || ZERO_SHA_PATTERN.test(sha)) continue
    entries.push({ sha, subject: line.slice(tab + 1) })
  }

  if (entries.length < limit && offset > 0) {
    return readReflogViaGit(repo, ref, limit)
  }

  memo.setReflog(logPath, limit, stat, entries)
  return entries
}

/**
 * Exact check for whether `sha` lies directly on `targetSha`'s first-parent history.
 * Returns `null` when git fails (caller falls back to treating it as first-parent without caching).
 */
async function checkOnFirstParentExact(repo: core.Repo, sha: string, targetSha: string): Promise<boolean | null> {
  if (targetSha === sha) return true
  const out = await repo.run(['rev-list', '--first-parent', '--ancestry-path', '--parents', '--end-of-options', `${sha}..${targetSha}`], {
    allowFailure: true,
  })
  if (out.exitCode !== 0) return null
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

export function createGitApi(context: GitApiContext): GitApi {
  const repo = (repoPath: string) => context.repos.get(repoPath)
  /** Forward `--progress` output of a repository's network operations. */
  const progress = (repoPath: string): ProgressCallback => (value) => context.onProgress(repoPath, value)
  /** Run a command that talks to a remote, recovering from a refused token. */
  const remote = <T>(run: () => Promise<T>): Promise<T> => retryingSignIn(context.signIn, run)
  // Default to ttlMs: 0 so standalone callers/tests get in-flight dedupe without TTL staleness when raw git CLI mutates repos.
  const checkoutCache = context.checkoutCache ?? new CheckoutCache({ ttlMs: 0 })
  const scanMemo = new CheckoutScanMemo()

  const scanCheckouts = async (current: core.Repo, ignoredPatterns: readonly string[]): Promise<CheckoutSummary[]> => {
    const commonDirKey = current.commonDir
    const [worktreeStatuses, refSnapshot, defaultConfig, usesReftable] = await Promise.all([
      core.listWorktrees(current).then(async (rawList) => {
        const nonBare = rawList.filter((worktree) => !worktree.isBare)
        const statuses = await Promise.all(nonBare.map((worktree) => core.getStatusAt(current, worktree.path)))
        return { list: nonBare, statuses }
      }),
      readRefSnapshot(current),
      readDefaultBranchConfig(current),
      fs.stat(path.join(current.commonDir, 'reftable')).then(
        () => true,
        () => false,
      ),
    ])

    const { list, statuses } = worktreeStatuses
    const defaultBranch = resolveDefaultBranchFromSnapshot(defaultConfig, refSnapshot, list)

    const uniqueTargets = defaultBranch
      ? [defaultBranch.remoteRef, defaultBranch.localRef].filter((ref, index, refs): ref is string => {
          if (!ref) return false
          const sha = defaultBranch.refShas.get(ref)
          return refs.findIndex((other) => other && defaultBranch.refShas.get(other) === sha) === index
        })
      : []

    interface WorktreeEntry {
      worktree: Worktree
      status: Awaited<ReturnType<typeof core.getStatusAt>>
      branch: string | undefined
      sha: string
      changes: { modified: number; added: number; deleted: number; conflicted: number }
      trackedChanged: number
      untrackedChanged: number
      ignoredUntrackedCount: number
      matchedTargets: string[]
      mergedIntoDefault: boolean
      hasMergedCommits: boolean
      unpushed: number
    }

    const entries: WorktreeEntry[] = list.map((worktree, index) => {
      const status = statuses[index]
      if (!status) {
        return {
          worktree,
          status: null,
          branch: undefined,
          sha: '',
          changes: { modified: 0, added: 0, deleted: 0, conflicted: 0 },
          trackedChanged: 0,
          untrackedChanged: 0,
          ignoredUntrackedCount: 0,
          matchedTargets: [],
          mergedIntoDefault: true,
          hasMergedCommits: false,
          unpushed: 0,
        }
      }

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

      if (sha && branch && status.branch?.upstream && !status.branch.gone) {
        const localRef = `refs/heads/${branch}`
        const upstreamRef = refSnapshot.branchUpstreams.get(localRef)
        const upstreamSha = upstreamRef ? refSnapshot.refShas.get(upstreamRef) : undefined
        if (upstreamSha && refSnapshot.refShas.get(localRef) === sha) {
          scanMemo.setUnpushedCount(commonDirKey, upstreamSha, sha, status.branch.ahead)
        }
      }

      return {
        worktree,
        status,
        branch,
        sha,
        changes,
        trackedChanged,
        untrackedChanged,
        ignoredUntrackedCount,
        matchedTargets: [],
        mergedIntoDefault: true,
        hasMergedCommits: false,
        unpushed: 0,
      }
    })

    const candidates = entries.filter(
      (entry) => entry.status !== null && entry.sha !== '' && defaultBranch !== null && entry.branch !== defaultBranch.name,
    )

    if (candidates.length > 0 && defaultBranch) {
      // 1. Batched + SHA-cached ancestry checks across unique targets.
      const ancestryByTarget = new Map<string, Map<string, boolean>>()
      await Promise.all(
        uniqueTargets.map(async (targetRef) => {
          const targetSha = defaultBranch.refShas.get(targetRef)
          const results = new Map<string, boolean>()
          ancestryByTarget.set(targetRef, results)
          if (!targetSha) return

          const branchQueryRefs = new Map<string, string>()
          const shaQuerySet = new Set<string>()
          for (const entry of candidates) {
            if (entry.sha === targetSha) {
              results.set(entry.sha, true)
              continue
            }
            const cached = scanMemo.getAncestor(commonDirKey, targetSha, entry.sha)
            if (cached !== undefined) {
              results.set(entry.sha, cached)
              continue
            }
            const localRef = entry.branch !== undefined ? `refs/heads/${entry.branch}` : undefined
            if (localRef && refSnapshot.refShas.get(localRef) === entry.sha) {
              branchQueryRefs.set(localRef, entry.sha)
            } else {
              shaQuerySet.add(entry.sha)
            }
          }

          if (branchQueryRefs.size > 0) {
            const refList = [...branchQueryRefs.keys()]
            const out = await current.run(
              ['for-each-ref', `--merged=${targetSha}`, `--format=%(refname)${NUL}%(objectname)${NUL}`, ...refList],
              { allowFailure: true },
            )
            if (out.exitCode === 0) {
              const mergedMap = new Map<string, string>()
              for (const [refName, objectName] of parseNulRecords(out.stdout, 2)) {
                mergedMap.set(refName, objectName)
              }
              for (const [refName, expectedSha] of branchQueryRefs) {
                const matchedSha = mergedMap.get(refName)
                if (matchedSha === expectedSha) {
                  scanMemo.setAncestor(commonDirKey, targetSha, expectedSha, true)
                  results.set(expectedSha, true)
                } else if (matchedSha === undefined) {
                  scanMemo.setAncestor(commonDirKey, targetSha, expectedSha, false)
                  results.set(expectedSha, false)
                } else {
                  shaQuerySet.add(expectedSha)
                }
              }
            } else {
              for (const expectedSha of branchQueryRefs.values()) shaQuerySet.add(expectedSha)
            }
          }

          if (shaQuerySet.size > 0) {
            await Promise.all(
              [...shaQuerySet].map(async (tipSha) => {
                try {
                  const isAnc = await core.isAncestor(current, tipSha, targetSha)
                  scanMemo.setAncestor(commonDirKey, targetSha, tipSha, isAnc)
                  results.set(tipSha, isAnc)
                } catch {
                  results.set(tipSha, false)
                }
              }),
            )
          }
        }),
      )

      const ancestorMatched: WorktreeEntry[] = []
      const nonAncestorCandidates: WorktreeEntry[] = []
      for (const entry of candidates) {
        const matched: string[] = []
        for (const targetRef of uniqueTargets) {
          if (ancestryByTarget.get(targetRef)?.get(entry.sha)) {
            matched.push(targetRef)
          }
        }
        entry.matchedTargets = matched
        entry.mergedIntoDefault = matched.length > 0
        if (entry.mergedIntoDefault) ancestorMatched.push(entry)
        else nonAncestorCandidates.push(entry)
      }

      // 2. Batched + SHA-cached first-parent checks for ancestor-matched worktrees.
      if (ancestorMatched.length > 0) {
        for (const targetRef of uniqueTargets) {
          const targetSha = defaultBranch.refShas.get(targetRef)
          if (!targetSha) continue
          const uncachedShas = new Set<string>()
          for (const entry of ancestorMatched) {
            if (entry.hasMergedCommits || !entry.matchedTargets.includes(targetRef)) continue
            if (targetSha === entry.sha) continue
            const cached = scanMemo.getFirstParent(commonDirKey, targetSha, entry.sha)
            if (cached !== undefined) {
              if (!cached) entry.hasMergedCommits = true
            } else {
              uncachedShas.add(entry.sha)
            }
          }

          if (uncachedShas.size === 1) {
            const [onlySha] = uncachedShas
            const exact = await checkOnFirstParentExact(current, onlySha, targetSha)
            if (exact !== null) scanMemo.setFirstParent(commonDirKey, targetSha, onlySha, exact)
            const onFirstParent = exact ?? true
            if (!onFirstParent) {
              for (const entry of ancestorMatched) {
                if (!entry.hasMergedCommits && entry.matchedTargets.includes(targetRef) && entry.sha === onlySha) {
                  entry.hasMergedCommits = true
                }
              }
            }
          } else if (uncachedShas.size >= 2) {
            const out = await current.run(
              ['rev-list', '--first-parent', `--max-count=${FIRST_PARENT_BATCH_LIMIT}`, '--end-of-options', targetSha],
              { allowFailure: true },
            )
            const resolved = new Map<string, boolean>()
            const fallbackShas: string[] = []
            if (out.exitCode === 0) {
              const lines = out.stdout.split('\n').filter(Boolean)
              const firstParentSet = new Set(lines)
              const complete = lines.length < FIRST_PARENT_BATCH_LIMIT
              for (const tipSha of uncachedShas) {
                if (firstParentSet.has(tipSha)) {
                  scanMemo.setFirstParent(commonDirKey, targetSha, tipSha, true)
                  resolved.set(tipSha, true)
                } else if (complete) {
                  scanMemo.setFirstParent(commonDirKey, targetSha, tipSha, false)
                  resolved.set(tipSha, false)
                } else {
                  fallbackShas.push(tipSha)
                }
              }
            } else {
              fallbackShas.push(...uncachedShas)
            }

            if (fallbackShas.length > 0) {
              await Promise.all(
                fallbackShas.map(async (tipSha) => {
                  const exact = await checkOnFirstParentExact(current, tipSha, targetSha)
                  if (exact !== null) scanMemo.setFirstParent(commonDirKey, targetSha, tipSha, exact)
                  resolved.set(tipSha, exact ?? true)
                }),
              )
            }

            for (const entry of ancestorMatched) {
              if (!entry.hasMergedCommits && entry.matchedTargets.includes(targetRef)) {
                if (resolved.get(entry.sha) === false) entry.hasMergedCommits = true
              }
            }
          }
        }

        // 3. Direct stat-cached reflog checks only for ancestor-matched branches still not flagged.
        let defaultReflogPromise: Promise<ReflogEntry[]> | null = null
        const getDefaultReflog = (): Promise<ReflogEntry[]> => {
          if (!defaultBranch.localRef) return Promise.resolve([])
          defaultReflogPromise ??= readReflog(current, defaultBranch.localRef, DEFAULT_REFLOG_LIMIT, usesReftable, scanMemo)
          return defaultReflogPromise
        }

        await Promise.all(
          ancestorMatched.map(async (entry) => {
            if (entry.hasMergedCommits || !entry.branch) return
            const defaultReflog = await getDefaultReflog()
            if (defaultReflogMergedBranch(defaultReflog, entry.sha, entry.branch, defaultBranch.remoteName)) {
              entry.hasMergedCommits = true
            } else {
              const branchReflog = await readReflog(current, `refs/heads/${entry.branch}`, BRANCH_REFLOG_LIMIT, usesReftable, scanMemo)
              if (branchReflogProducedCommit(branchReflog, entry.sha)) {
                entry.hasMergedCommits = true
              }
            }
          }),
        )
      }

      // 4. Batched + SHA-cached non-ancestor merge detection (squash / rebase / cherry-pick).
      if (nonAncestorCandidates.length > 0) {
        for (const targetRef of uniqueTargets) {
          const targetSha = defaultBranch.refShas.get(targetRef)
          if (!targetSha) continue

          const pendingEntries = nonAncestorCandidates.filter((entry) => !entry.mergedIntoDefault && entry.sha !== targetSha)
          if (pendingEntries.length === 0) break

          const landedBySha = new Map<string, number | null>()
          const uncachedShas: string[] = []
          const seenUncached = new Set<string>()
          for (const entry of pendingEntries) {
            const cached = scanMemo.getNonAncestorMerge(commonDirKey, targetSha, entry.sha)
            if (cached !== undefined) {
              landedBySha.set(entry.sha, cached)
            } else if (!seenUncached.has(entry.sha)) {
              seenUncached.add(entry.sha)
              uncachedShas.push(entry.sha)
            }
          }

          if (uncachedShas.length > 0) {
            try {
              const matches = await core.detectNonAncestorMerges(current, targetSha, uncachedShas, {
                tipInfoBySha: refSnapshot.tipInfoBySha,
              })
              for (const tipSha of uncachedShas) {
                const count = matches.get(tipSha)?.unmergedCommitCount ?? null
                scanMemo.setNonAncestorMerge(commonDirKey, targetSha, tipSha, count)
                landedBySha.set(tipSha, count)
              }
            } catch {
              for (const tipSha of uncachedShas) {
                landedBySha.set(tipSha, null)
              }
            }
          }

          for (const entry of pendingEntries) {
            const landed = landedBySha.get(entry.sha)
            if (landed === null || landed === undefined) continue
            entry.mergedIntoDefault = true
            if (landed > 0) entry.hasMergedCommits = true
          }
        }
      }
    }

    // 5. Compute unpushed counts after mergedIntoDefault is final (avoids unnecessary rev-list calls).
    const unpushedQueries = new Map<string, { compareSha: string; tipSha: string }>()
    for (const entry of entries) {
      if (!entry.status || !entry.sha || entry.mergedIntoDefault) {
        entry.unpushed = 0
        continue
      }
      if (entry.status.branch?.upstream && !entry.status.branch.gone) {
        entry.unpushed = entry.status.branch.ahead
        continue
      }
      if (!defaultBranch) {
        entry.unpushed = 0
        continue
      }
      const compareRef = entry.branch === defaultBranch.name ? defaultBranch.remoteRef : (defaultBranch.remoteRef ?? defaultBranch.localRef)
      const compareSha = compareRef ? defaultBranch.refShas.get(compareRef) : undefined
      if (!compareSha || compareSha === entry.sha) {
        entry.unpushed = 0
        continue
      }
      const cached = scanMemo.getUnpushedCount(commonDirKey, compareSha, entry.sha)
      if (cached !== undefined) {
        entry.unpushed = cached
        continue
      }
      const pairKey = `${compareSha}\0${entry.sha}`
      if (!unpushedQueries.has(pairKey)) {
        unpushedQueries.set(pairKey, { compareSha, tipSha: entry.sha })
      }
    }

    const unpushedResults = new Map<string, number>()
    if (unpushedQueries.size > 0) {
      await Promise.all(
        [...unpushedQueries.entries()].map(async ([pairKey, { compareSha, tipSha }]) => {
          const out = await current.run(['rev-list', '--count', '--end-of-options', `${compareSha}..${tipSha}`], { allowFailure: true })
          if (out.exitCode !== 0) {
            unpushedResults.set(pairKey, 0)
            return
          }
          const count = Number.parseInt(out.stdout.trim(), 10)
          const valid = Number.isFinite(count) && count >= 0 ? count : 0
          scanMemo.setUnpushedCount(commonDirKey, compareSha, tipSha, valid)
          unpushedResults.set(pairKey, valid)
        }),
      )
    }

    return entries.map((entry): CheckoutSummary => {
      if (!entry.status) {
        return {
          path: entry.worktree.path,
          name: entry.worktree.name,
          sha: '',
          isMain: entry.worktree.isMain,
          locked: entry.worktree.locked,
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

      let unpushed = entry.unpushed
      if (entry.sha && !entry.mergedIntoDefault && !(entry.status.branch?.upstream && !entry.status.branch.gone) && defaultBranch) {
        const compareRef = entry.branch === defaultBranch.name ? defaultBranch.remoteRef : (defaultBranch.remoteRef ?? defaultBranch.localRef)
        const compareSha = compareRef ? defaultBranch.refShas.get(compareRef) : undefined
        if (compareSha && compareSha !== entry.sha) {
          const pairKey = `${compareSha}\0${entry.sha}`
          if (unpushedResults.has(pairKey)) {
            unpushed = unpushedResults.get(pairKey) ?? 0
          }
        }
      }

      return {
        path: entry.worktree.path,
        name: entry.worktree.name,
        branch: entry.branch,
        sha: entry.sha,
        isMain: entry.worktree.isMain,
        locked: entry.worktree.locked,
        missing: false,
        changed: entry.status.files.length,
        trackedChanged: entry.trackedChanged,
        untrackedChanged: entry.untrackedChanged,
        ignoredUntrackedCount: entry.ignoredUntrackedCount,
        unpushed,
        mergedIntoDefault: entry.mergedIntoDefault,
        hasMergedCommits: entry.hasMergedCommits,
        ...(defaultBranch ? { defaultBranch: defaultBranch.name } : {}),
        changes: entry.changes,
        ahead: entry.status.branch?.ahead ?? 0,
        behind: entry.status.branch?.behind ?? 0,
      }
    })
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
    discard: async (p, paths, options) => core.discard(await repo(p), paths, options),
    discardAll: async (p, options) => core.discardAll(await repo(p), options),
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
    removeWorktree: async (p, targetPath, options) => {
      try {
        context.onBeforeRemoveWorktree?.(targetPath)
      } catch {
        // Best-effort cleanup before worktree removal.
      }
      await core.removeWorktree(await repo(p), targetPath, options)
    },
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
    restoreWorktree: async (p, sha, options) => core.applyWorktreeBackup(await repo(p), sha, options),
    indexTree: async (p) => core.writeIndexTree(await repo(p)),
    restoreIndex: async (p, tree) => core.readTreeIntoIndex(await repo(p), tree),
    submoduleUpdate: async (p, submodulePath) => remote(async () => core.updateSubmodule(await repo(p), submodulePath, progress(p))),
    addSubmodule: async (p, url, submodulePath) => remote(async () => core.addSubmodule(await repo(p), url, submodulePath, progress(p))),
    storeStash: async (p, sha, message) => core.storeStash(await repo(p), sha, message),

    sshKeys: () => core.listSshKeys(),
    generateSshKey: (options) => core.generateSshKey(options),
  }
}
