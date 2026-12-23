import { promises as fs } from 'node:fs'
import path from 'node:path'
import type {
  Branch,
  FindMergedBranchesOptions,
  MergedBranchCandidate,
  MergedBranchMatch,
  MergedBranchesResult,
  Sha,
  Worktree,
} from '../types'
import { getDefaultBranchOverride } from './branch'
import { listRevRange, mergeBase, revParse } from './log'
import { listBranches } from './refs'
import { GitError, type Repo } from './repo'
import { isWorktreeClean, listWorktrees, pruneWorktrees } from './worktree'

const NUL = '%00'
const REMOTE_HEAD_REF = /^refs\/remotes\/([^/]+)\/HEAD$/
const PATCH_ID_LINE = /^([0-9a-f]{40,64})\s+([0-9a-f]{40,64})$/
const DIFF_PATCH_ID_LINE = /^([0-9a-f]{40,64})\s+/
const DEFAULT_MAX_TARGET_COMMITS = 5000
const UNMERGED_INSPECT_CONCURRENCY = 8
const PATCH_ID_BATCH_SIZE = 100

interface TipMeta {
  commitDate: number
  authorName: string
  summary: string
}

export interface TipInfo {
  tree: Sha
  isMerge: boolean
}

interface PendingPatchCheck {
  sha: Sha
  mergeBase: Sha
  branchCommits: Sha[]
  targetCommits: Sha[]
}

/** How a branch tip that is not an ancestor of the target was matched against it. */
export interface NonAncestorMergeMatch {
  matchKind: Exclude<MergedBranchMatch, 'ancestor'>
  unmergedCommitCount: number
}

function parseNulRecords(out: string, width: number): string[][] {
  const tokens = out.replace(/\0\r?\n/g, '\0').split('\0')
  const rows: string[][] = []
  for (let i = 0; i + width <= tokens.length; i += width) rows.push(tokens.slice(i, i + width))
  return rows
}

async function canonicalPath(targetPath: string): Promise<string> {
  const resolved = path.resolve(targetPath)
  return fs.realpath(resolved).catch(() => resolved)
}

function fullRefOf(branch: Branch): string {
  return branch.isRemote ? `refs/remotes/${branch.name}` : `refs/heads/${branch.name}`
}

async function computeCommitPatchIds(
  repo: Repo,
  shas: readonly Sha[],
  cache: Map<Sha, string | null>,
): Promise<void> {
  const missing = [...new Set(shas)].filter((sha) => !cache.has(sha))
  if (missing.length === 0) return

  const runChunk = async (chunk: readonly Sha[]): Promise<void> => {
    for (const sha of chunk) cache.set(sha, null)
    try {
      const diff = await repo.run(
        ['diff-tree', '--stdin', '--root', '-p', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--binary', '--format=commit %H'],
        { input: `${chunk.join('\n')}\n` },
      )
      if (!diff.stdout) return
      const pidResult = await repo.run(['patch-id', '--stable'], { input: diff.stdout })
      for (const line of pidResult.stdout.split('\n')) {
        const match = PATCH_ID_LINE.exec(line.trim())
        if (match) {
          cache.set(match[2], match[1])
        }
      }
    } catch (error) {
      if (chunk.length > 1) {
        const mid = Math.ceil(chunk.length / 2)
        await runChunk(chunk.slice(0, mid))
        await runChunk(chunk.slice(mid))
        return
      }
      throw error
    }
  }

  for (let i = 0; i < missing.length; i += PATCH_ID_BATCH_SIZE) {
    await runChunk(missing.slice(i, i + PATCH_ID_BATCH_SIZE))
  }
}

async function computeDiffPatchId(repo: Repo, fromSha: Sha, toSha: Sha): Promise<string | null> {
  const diff = await repo.run([
    'diff',
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    '--no-renames',
    '--binary',
    '--end-of-options',
    fromSha,
    toSha,
  ])
  if (!diff.stdout) return null
  const pidResult = await repo.run(['patch-id', '--stable'], { input: diff.stdout })
  for (const line of pidResult.stdout.split('\n')) {
    const match = DIFF_PATCH_ID_LINE.exec(line.trim())
    if (match) return match[1]
  }
  return null
}

async function mapConcurrent<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++
      results[index] = await fn(items[index])
    }
  }
  const count = Math.min(limit, items.length)
  await Promise.all(Array.from({ length: count }, () => worker()))
  return results
}

async function treeOfCommit(repo: Repo, sha: Sha): Promise<Sha | null> {
  const out = await repo.run(['rev-parse', '--verify', '--quiet', '--end-of-options', `${sha}^{tree}`], {
    allowFailure: true,
  })
  const tree = out.stdout.trim()
  return out.exitCode === 0 && tree !== '' ? tree : null
}

async function tipInfoOfCommit(repo: Repo, sha: Sha): Promise<TipInfo | null> {
  const out = await repo.run(['show', '-s', '--format=%T%n%P', '--end-of-options', sha], { allowFailure: true })
  if (out.exitCode !== 0) return null
  const [tree = '', parents = ''] = out.stdout.trimEnd().split('\n')
  if (!tree) return null
  return { tree, isMerge: parents.trim().includes(' ') }
}

/**
 * For branch tips that are not reachable from `targetSha`, detect those whose commits
 * landed in the target anyway: merge-tip identical-tree equivalence (for pull-merges
 * or back-merges with identical trees), per-commit patch-ID equivalence (rebased or
 * cherry-picked branches, `patch-id`), or combined diff patch-ID equivalence
 * (squash-merged branches, `squash`). Returns matches keyed by tip SHA; tips without
 * an equivalence are omitted.
 */
export async function detectNonAncestorMerges(
  repo: Repo,
  targetSha: Sha,
  tips: readonly Sha[],
  options: { maxTargetCommits?: number; tipInfoBySha?: ReadonlyMap<Sha, TipInfo> } = {},
): Promise<Map<Sha, NonAncestorMergeMatch>> {
  const matches = new Map<Sha, NonAncestorMergeMatch>()
  const uniqueTips = [...new Set(tips)]
  if (uniqueTips.length === 0) return matches

  const maxTargetCommits =
    options.maxTargetCommits === undefined ? DEFAULT_MAX_TARGET_COMMITS : Math.max(0, Math.trunc(options.maxTargetCommits))

  const inspected = await mapConcurrent(uniqueTips, UNMERGED_INSPECT_CONCURRENCY, async (sha): Promise<PendingPatchCheck | null> => {
    const mb = await mergeBase(repo, targetSha, sha)
    if (mb === null) return null

    const tipInfo = options.tipInfoBySha?.get(sha) ?? (await tipInfoOfCommit(repo, sha))
    if (tipInfo?.isMerge && tipInfo.tree !== '') {
      const mbTree = await treeOfCommit(repo, mb)
      if (mbTree !== null && mbTree === tipInfo.tree) {
        matches.set(sha, { matchKind: 'patch-id', unmergedCommitCount: 0 })
        return null
      }
    }

    if (mb === targetSha) return null

    const branchCommits = await listRevRange(repo, `${targetSha}..${sha}`, { noMerges: true })
    if (branchCommits.length === 0) return null

    const targetListArgs = [
      'rev-list',
      '--no-merges',
      ...(maxTargetCommits > 0 ? [`--max-count=${maxTargetCommits}`] : []),
      '--end-of-options',
      `${sha}..${targetSha}`,
    ]
    const targetOut = await repo.run(targetListArgs)
    const targetCommits = targetOut.stdout.split('\n').filter((line) => line !== '')
    if (targetCommits.length === 0) return null

    return { sha, mergeBase: mb, branchCommits, targetCommits }
  })

  const pending = inspected.filter((item): item is PendingPatchCheck => item !== null)
  if (pending.length === 0) return matches

  const patchIdBySha = new Map<Sha, string | null>()
  const allBranchCommits = pending.flatMap((item) => item.branchCommits)
  await computeCommitPatchIds(repo, allBranchCommits, patchIdBySha)

  const viable = pending.filter(
    (item) =>
      item.branchCommits.every((c) => Boolean(patchIdBySha.get(c))) || item.branchCommits.length > 1,
  )
  if (viable.length === 0) return matches

  const allTargetCommits = viable.flatMap((item) => item.targetCommits)
  await computeCommitPatchIds(repo, allTargetCommits, patchIdBySha)

  await mapConcurrent(viable, UNMERGED_INSPECT_CONCURRENCY, async (item) => {
    const targetPatchIds = new Set<string>()
    for (const tc of item.targetCommits) {
      const pid = patchIdBySha.get(tc)
      if (pid) targetPatchIds.add(pid)
    }
    if (targetPatchIds.size === 0) return

    const allCommitsApplied = item.branchCommits.every((bc) => {
      const pid = patchIdBySha.get(bc)
      return Boolean(pid && targetPatchIds.has(pid))
    })
    if (allCommitsApplied) {
      matches.set(item.sha, { matchKind: 'patch-id', unmergedCommitCount: item.branchCommits.length })
      return
    }

    if (item.branchCommits.length > 1) {
      const combinedPid = await computeDiffPatchId(repo, item.mergeBase, item.sha)
      if (combinedPid && targetPatchIds.has(combinedPid)) {
        matches.set(item.sha, { matchKind: 'squash', unmergedCommitCount: item.branchCommits.length })
      }
    }
  })

  return matches
}

/**
 * Find all local and remote branches whose commits are completely included in `target`.
 * Checks direct ancestry (`--merged`), merge-tip identical-tree equivalence (for pull-merges
 * or back-merges with identical trees), per-commit patch-ID equivalence (for rebased or
 * cherry-picked branches), and combined diff patch-ID equivalence (for squash-merged branches).
 */
export async function findMergedBranches(
  repo: Repo,
  target: string,
  options: FindMergedBranchesOptions = {},
): Promise<MergedBranchesResult> {
  // Prune stale worktree registrations (e.g. directories deleted manually) so they do not block cleanup.
  await pruneWorktrees(repo).catch(() => undefined)

  const [branches, worktrees, refMetaOut, repoCanonicalRoot, defaultBranchOverride] = await Promise.all([
    listBranches(repo),
    listWorktrees(repo),
    repo.run([
      'for-each-ref',
      'refs/heads',
      'refs/remotes',
      '--sort=refname',
      `--format=%(refname)${NUL}%(objectname)${NUL}%(symref)${NUL}%(committerdate:unix)${NUL}%(authorname)${NUL}%(contents:subject)${NUL}%(tree)${NUL}%(parent)${NUL}`,
    ]),
    canonicalPath(repo.rootDir),
    getDefaultBranchOverride(repo),
  ])

  const defaultRefs = new Set<string>()
  const tipMetaByRef = new Map<string, TipMeta>()
  const tipInfoBySha = new Map<Sha, TipInfo>()

  for (const [refName, objectName, symref, time, authorName, summary, tree, parent] of parseNulRecords(refMetaOut.stdout, 8)) {
    const remoteHeadMatch = REMOTE_HEAD_REF.exec(refName)
    if (remoteHeadMatch) {
      const remotePrefix = `refs/remotes/${remoteHeadMatch[1]}/`
      if (symref.startsWith(remotePrefix)) {
        defaultRefs.add(symref)
        const shortName = symref.slice(remotePrefix.length)
        if (shortName) defaultRefs.add(`refs/heads/${shortName}`)
      }
      continue
    }
    const seconds = Number(time)
    tipMetaByRef.set(refName, {
      commitDate: Number.isFinite(seconds) ? seconds * 1000 : 0,
      authorName,
      summary,
    })
    if (objectName && !tipInfoBySha.has(objectName)) {
      tipInfoBySha.set(objectName, {
        tree,
        isMerge: parent.trim().includes(' '),
      })
    }
  }

  if (defaultBranchOverride) {
    defaultRefs.add(`refs/heads/${defaultBranchOverride}`)
    for (const b of branches) {
      if (b.isRemote && b.shortName === defaultBranchOverride) {
        defaultRefs.add(fullRefOf(b))
      }
    }
  }

  // Resolve target branch (prefer local branch on ambiguous short name).
  const matchedTarget =
    branches.find((b) => fullRefOf(b) === target) ??
    branches.find((b) => b.isLocal && b.name === target) ??
    branches.find((b) => b.name === target)

  const targetFullRef = matchedTarget ? fullRefOf(matchedTarget) : target
  const targetSha = matchedTarget ? matchedTarget.sha : await revParse(repo, target)
  if (targetSha === null) {
    throw new GitError(`not a commit: ${target}`, ['rev-parse', '--verify', target], 128, '', '', repo.rootDir)
  }

  // Fast direct ancestry check in one git command.
  const mergedOut = await repo.run(['for-each-ref', `--merged=${targetSha}`, '--format=%(refname)', 'refs/heads', 'refs/remotes'])
  const ancestorRefs = new Set(
    mergedOut.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean),
  )

  // Map branches checked out in other worktrees.
  const otherWorktreeByBranch = new Map<string, Worktree>()
  await Promise.all(
    worktrees.map(async (wt) => {
      if (wt.isBare || !wt.branch) return
      const wtCanonical = await canonicalPath(wt.path)
      if (wtCanonical !== repoCanonicalRoot) {
        otherWorktreeByBranch.set(wt.branch, wt)
      }
    }),
  )

  // Track counterpart refs of the target branch (upstream of local target, or locals tracking remote target).
  const targetCounterpartRefs = new Set<string>()
  if (matchedTarget?.isLocal && matchedTarget.upstream) {
    targetCounterpartRefs.add(
      matchedTarget.upstreamRemote ? `refs/remotes/${matchedTarget.upstream}` : `refs/heads/${matchedTarget.upstream}`,
    )
  } else if (matchedTarget?.isRemote) {
    for (const b of branches) {
      if (b.isLocal && b.upstream === matchedTarget.name) {
        targetCounterpartRefs.add(`refs/heads/${b.name}`)
      }
    }
  }

  const candidateBranches = branches.filter((b) => fullRefOf(b) !== targetFullRef)
  const unmergedCandidates: Branch[] = []

  for (const b of candidateBranches) {
    if (!ancestorRefs.has(fullRefOf(b))) unmergedCandidates.push(b)
  }

  const nonAncestorMatches = await detectNonAncestorMerges(
    repo,
    targetSha,
    unmergedCandidates.map((b) => b.sha),
    {
      tipInfoBySha,
      ...(options.maxTargetCommits !== undefined ? { maxTargetCommits: options.maxTargetCommits } : {}),
    },
  )

  const matchedEntries: Array<{
    branch: Branch
    fullRef: string
    matchInfo: { matchKind: MergedBranchMatch; unmergedCommitCount: number }
    otherWt: Worktree | undefined
  }> = []
  const linkedWorktreePaths = new Set<string>()

  for (const b of candidateBranches) {
    const fullRef = fullRefOf(b)
    const matchInfo = ancestorRefs.has(fullRef) ? { matchKind: 'ancestor' as const, unmergedCommitCount: 0 } : nonAncestorMatches.get(b.sha)
    if (!matchInfo) continue

    const otherWt = b.isLocal && !b.isCurrent ? otherWorktreeByBranch.get(b.name) : undefined
    if (otherWt && !otherWt.isMain && !otherWt.isBare) {
      linkedWorktreePaths.add(otherWt.path)
    }
    matchedEntries.push({ branch: b, fullRef, matchInfo, otherWt })
  }

  const worktreeDirtyByPath = new Map<string, boolean>()
  if (linkedWorktreePaths.size > 0) {
    const paths = [...linkedWorktreePaths]
    const cleanStates = await mapConcurrent(paths, UNMERGED_INSPECT_CONCURRENCY, (wtPath) =>
      isWorktreeClean(repo, wtPath).catch(() => false),
    )
    for (let i = 0; i < paths.length; i++) {
      if (!cleanStates[i]) worktreeDirtyByPath.set(paths[i], true)
    }
  }

  const matched: MergedBranchCandidate[] = []
  for (const { branch: b, fullRef, matchInfo, otherWt } of matchedEntries) {
    const meta = tipMetaByRef.get(fullRef)

    matched.push({
      name: b.name,
      shortName: b.shortName,
      fullRef,
      sha: b.sha,
      isLocal: b.isLocal,
      isRemote: b.isRemote,
      ...(b.remote !== undefined ? { remote: b.remote } : {}),
      isCurrent: b.isCurrent,
      ...(otherWt
        ? {
            worktreePath: otherWt.path,
            worktreeName: otherWt.name,
            ...(otherWt.isMain ? { worktreeIsMain: true } : {}),
            ...(otherWt.locked ? { worktreeLocked: true } : {}),
            ...(!otherWt.isMain && worktreeDirtyByPath.get(otherWt.path) ? { worktreeDirty: true } : {}),
          }
        : {}),
      ...(b.upstream !== undefined ? { upstream: b.upstream } : {}),
      gone: b.gone,
      isTargetCounterpart: targetCounterpartRefs.has(fullRef),
      isDefaultBranch: defaultRefs.has(fullRef),
      matchKind: matchInfo.matchKind,
      unmergedCommitCount: matchInfo.unmergedCommitCount,
      commitDate: meta?.commitDate ?? 0,
      authorName: meta?.authorName ?? '',
      summary: meta?.summary ?? '',
    })
  }

  matched.sort((a, b) => {
    if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1
    return a.name.localeCompare(b.name)
  })

  return {
    target,
    targetFullRef,
    targetSha,
    branches: matched,
    totalChecked: candidateBranches.length,
  }
}
