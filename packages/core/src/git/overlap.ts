import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { BranchOverlap, FileOverlap, LineSpanOverlap, OverlapReport } from '../types'
import { getBranchBase } from './branch'
import { getConfig } from './config'
import { openRepo, type Repo } from './repo'
import { getStatus } from './status'
import { listWorktrees } from './worktree'

const DEFAULT_MAX_BRANCHES = 20
const DEFAULT_MAX_AGE_DAYS = 14
const DEFAULT_PROXIMITY = 3
const CONCURRENCY = 4

function normalizePath(target: string): string {
  return path.resolve(target)
}

async function sameRealPath(a: string, b: string): Promise<boolean> {
  const [ra, rb] = await Promise.all([
    fs.realpath(a).catch(() => normalizePath(a)),
    fs.realpath(b).catch(() => normalizePath(b)),
  ])
  return ra === rb
}

/**
 * Parse a `git diff -U0` output into 1-based inclusive base-file line ranges per path.
 */
export function parseDiffHunkRanges(unifiedZeroDiff: string): Map<string, LineSpanOverlap[]> {
  const result = new Map<string, LineSpanOverlap[]>()
  let currentPath: string | null = null

  for (const line of unifiedZeroDiff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      currentPath = null
      // Format: diff --git a/<old> b/<new> (with --no-ext-diff, standard a/ b/ or quoted).
      const match = /^diff --git (?:"a\/(.+?)"|a\/(.+?)) (?:"b\/(.+?)"|b\/(.+?))$/.exec(line)
      if (match) {
        currentPath = match[3] ?? match[4] ?? match[1] ?? match[2] ?? null
      }
      continue
    }
    if (line.startsWith('+++ ')) {
      const rest = line.slice(4).trim()
      if (rest !== '/dev/null') {
        const unquoted = rest.startsWith('"') && rest.endsWith('"') ? rest.slice(1, -1) : rest
        currentPath = unquoted.startsWith('b/') ? unquoted.slice(2) : unquoted
      }
      continue
    }
    if (line.startsWith('@@ ') && currentPath) {
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
      if (!match) continue
      const oldStart = Number(match[1])
      const oldCount = match[2] !== undefined ? Number(match[2]) : 1
      let span: LineSpanOverlap
      if (oldCount === 0) {
        // Pure insertion at line `oldStart` in base: give a 1-line anchor window.
        const at = Math.max(1, oldStart)
        span = { start: at, end: at + 1 }
      } else {
        span = { start: Math.max(1, oldStart), end: Math.max(1, oldStart + oldCount - 1) }
      }
      const list = result.get(currentPath) ?? []
      list.push(span)
      result.set(currentPath, list)
    }
  }

  return result
}

/** Merge overlapping or near-adjacent ranges within a single list. */
function normalizeSpans(spans: readonly LineSpanOverlap[]): LineSpanOverlap[] {
  if (spans.length <= 1) return [...spans]
  const sorted = [...spans].sort((a, b) => a.start - b.start || a.end - b.end)
  const merged: LineSpanOverlap[] = [{ ...sorted[0]! }]
  for (let i = 1; i < sorted.length; i++) {
    const next = sorted[i]!
    const prev = merged[merged.length - 1]!
    if (next.start <= prev.end + 1) {
      prev.end = Math.max(prev.end, next.end)
    } else {
      merged.push({ ...next })
    }
  }
  return merged
}

/**
 * Find overlapping or near-adjacent (within `proximity` lines) base-file spans between two lists.
 */
export function findLineOverlaps(
  a: readonly LineSpanOverlap[],
  b: readonly LineSpanOverlap[],
  proximity = DEFAULT_PROXIMITY,
): LineSpanOverlap[] {
  if (a.length === 0 || b.length === 0) return []
  const left = normalizeSpans(a)
  const right = normalizeSpans(b)
  const overlaps: LineSpanOverlap[] = []

  for (const s1 of left) {
    for (const s2 of right) {
      if (s1.end + proximity < s2.start) break
      if (s2.end + proximity < s1.start) continue
      overlaps.push({
        start: Math.min(s1.start, s2.start),
        end: Math.max(s1.end, s2.end),
      })
    }
  }

  return normalizeSpans(overlaps)
}

async function hasHead(repo: Repo): Promise<boolean> {
  const res = await repo.run(['rev-parse', '--verify', '--quiet', 'HEAD'], { allowFailure: true })
  return res.exitCode === 0
}

async function diffNames(repo: Repo, args: string[]): Promise<string[]> {
  const res = await repo.run(['diff', '--name-only', '--no-color', '--no-ext-diff', '-z', ...args], { allowFailure: true })
  if (res.exitCode !== 0 || !res.stdout) return []
  return res.stdout.split('\0').filter(Boolean)
}

async function diffHunkRanges(repo: Repo, args: string[]): Promise<Map<string, LineSpanOverlap[]>> {
  const res = await repo.run(['diff', '--no-color', '--no-ext-diff', '--no-textconv', '-U0', ...args], { allowFailure: true })
  if (res.exitCode !== 0 || !res.stdout) return new Map()
  return parseDiffHunkRanges(res.stdout)
}

function displayBranchName(fullRef: string): string {
  if (fullRef.startsWith('refs/remotes/')) return fullRef.slice('refs/remotes/'.length)
  if (fullRef.startsWith('refs/heads/')) return fullRef.slice('refs/heads/'.length)
  return fullRef
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await fn(items[index]!)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

function buildFileOverlaps(
  sharedPaths: readonly string[],
  currentRanges: Map<string, LineSpanOverlap[]>,
  otherRanges: Map<string, LineSpanOverlap[]>,
): FileOverlap[] {
  return sharedPaths.map((filePath) => ({
    path: filePath,
    lineOverlaps: findLineOverlaps(currentRanges.get(filePath) ?? [], otherRanges.get(filePath) ?? []),
  }))
}

/**
 * Detect files and line ranges changed in the current checkout that overlap with
 * sibling worktrees or recently active local/remote branches.
 */
export async function detectOverlaps(
  repo: Repo,
  options: { maxBranches?: number; maxAgeDays?: number } = {},
): Promise<OverlapReport> {
  const maxBranches = options.maxBranches ?? DEFAULT_MAX_BRANCHES
  const maxAgeDays = options.maxAgeDays ?? DEFAULT_MAX_AGE_DAYS

  const status = await getStatus(repo)
  const headValid = await hasHead(repo)
  const currentBranch = status.head.type === 'branch' ? status.head.name : null
  const baseRef = currentBranch ? await getBranchBase(repo, currentBranch) : null

  const uncommittedTracked = new Set<string>()
  const untrackedFiles = new Set<string>()
  for (const file of status.files) {
    if (file.untracked) untrackedFiles.add(file.path)
    else uncommittedTracked.add(file.path)
  }

  const committedFiles = baseRef && headValid ? await diffNames(repo, [`${baseRef}...HEAD`]) : []
  const currentTrackedSet = new Set<string>([...uncommittedTracked, ...committedFiles])
  const currentFiles = [...new Set([...currentTrackedSet, ...untrackedFiles])].sort()

  if (currentFiles.length === 0) {
    return { baseRef, currentFiles: [], overlaps: [] }
  }

  // Lazy cache of base-relative hunk ranges for the current checkout.
  let cachedCurrentRanges: Map<string, LineSpanOverlap[]> | null = null
  const getCurrentRanges = async (): Promise<Map<string, LineSpanOverlap[]>> => {
    if (cachedCurrentRanges) return cachedCurrentRanges
    if (!headValid) {
      cachedCurrentRanges = new Map()
      return cachedCurrentRanges
    }
    if (baseRef) {
      // Compare working tree against merge-base(baseRef, HEAD) when possible to capture both committed and uncommitted edits in base coordinates.
      const mbRes = await repo.run(['merge-base', baseRef, 'HEAD'], { allowFailure: true })
      const mergeBase = mbRes.exitCode === 0 ? mbRes.stdout.trim() : ''
      if (mergeBase) {
        cachedCurrentRanges = await diffHunkRanges(repo, [mergeBase])
        return cachedCurrentRanges
      }
    }
    // Fallback: uncommitted changes vs HEAD.
    cachedCurrentRanges = await diffHunkRanges(repo, ['HEAD'])
    return cachedCurrentRanges
  }

  const overlaps: BranchOverlap[] = []
  const worktreeBranches = new Set<string>()

  // 1. Sibling worktrees (catches uncommitted work in parallel agent/feature checkouts).
  const worktrees = (await listWorktrees(repo)).filter((wt) => !wt.isBare)
  for (const wt of worktrees) {
    if (await sameRealPath(wt.path, repo.rootDir)) continue
    if (wt.branch) worktreeBranches.add(wt.branch)
    const sibling = await openRepo(wt.path)
    if (!sibling) continue

    const wtStatus = await getStatus(sibling).catch(() => null)
    if (!wtStatus) continue

    const wtChanged = new Set<string>()
    for (const file of wtStatus.files) wtChanged.add(file.path)

    const wtCommitted =
      baseRef && wt.branch !== currentBranch && (await hasHead(sibling))
        ? await diffNames(sibling, [`${baseRef}...HEAD`])
        : []
    for (const file of wtCommitted) wtChanged.add(file)

    const shared = currentFiles.filter((file) => wtChanged.has(file))
    if (shared.length === 0) continue

    const currentRanges = await getCurrentRanges()
    let wtRanges = new Map<string, LineSpanOverlap[]>()
    if (baseRef && wt.branch !== currentBranch && (await hasHead(sibling))) {
      const mbRes = await sibling.run(['merge-base', baseRef, 'HEAD'], { allowFailure: true })
      const mergeBase = mbRes.exitCode === 0 ? mbRes.stdout.trim() : ''
      if (mergeBase) wtRanges = await diffHunkRanges(sibling, [mergeBase, '--', ...shared])
    } else if (await hasHead(sibling)) {
      wtRanges = await diffHunkRanges(sibling, ['HEAD', '--', ...shared])
    }

    overlaps.push({
      source: 'worktree',
      name: wt.branch ? `${wt.name} (${wt.branch})` : wt.name,
      refOrPath: wt.path,
      files: buildFileOverlaps(shared, currentRanges, wtRanges),
    })
  }

  // 2. Recently active local & remote branches compared against `baseRef`.
  if (baseRef && currentTrackedSet.size > 0) {
    const refRes = await repo.run(
      [
        'for-each-ref',
        '--sort=-committerdate',
        '--format=%(refname)\t%(committerdate:unix)\t%(authorname)\t%(objectname)',
        'refs/heads',
        'refs/remotes',
      ],
      { allowFailure: true },
    )

    if (refRes.exitCode === 0 && refRes.stdout) {
      const nowSec = Math.floor(Date.now() / 1000)
      const cutoffSec = nowSec - maxAgeDays * 86400
      const selfHeadRef = currentBranch ? `refs/heads/${currentBranch}` : null

      let selfUpstreamRef: string | null = null
      if (currentBranch) {
        const [remote, merge] = await Promise.all([
          getConfig(repo, `branch.${currentBranch}.remote`),
          getConfig(repo, `branch.${currentBranch}.merge`),
        ])
        if (remote && remote !== '.' && merge) {
          selfUpstreamRef = `refs/remotes/${remote}/${merge.replace(/^refs\/heads\//, '')}`
        }
      }

      const seenShas = new Set<string>()
      if (headValid) {
        const headSha = (await repo.run(['rev-parse', 'HEAD'], { allowFailure: true })).stdout.trim()
        if (headSha) seenShas.add(headSha)
      }
      const baseShaRes = await repo.run(['rev-parse', '--verify', '--quiet', '--end-of-options', baseRef], { allowFailure: true })
      if (baseShaRes.exitCode === 0 && baseShaRes.stdout.trim()) seenShas.add(baseShaRes.stdout.trim())

      interface CandidateRef {
        refName: string
        source: 'local-branch' | 'remote-branch'
        shortName: string
        updatedAt: number
        author: string
      }

      const candidates: CandidateRef[] = []
      for (const rawLine of refRes.stdout.split('\n')) {
        if (!rawLine) continue
        const [refName = '', tsText = '0', author = '', sha = ''] = rawLine.split('\t')
        if (!refName || refName.endsWith('/HEAD')) continue
        if (refName === baseRef || refName === selfHeadRef || refName === selfUpstreamRef) continue
        const updatedAt = Number(tsText)
        if (Number.isFinite(updatedAt) && updatedAt > 0 && updatedAt < cutoffSec) continue
        if (sha && seenShas.has(sha)) continue

        const isRemote = refName.startsWith('refs/remotes/')
        const shortName = displayBranchName(refName)
        if (!isRemote && worktreeBranches.has(shortName)) continue

        if (sha) seenShas.add(sha)
        candidates.push({
          refName,
          source: isRemote ? 'remote-branch' : 'local-branch',
          shortName,
          updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0,
          author,
        })
        if (candidates.length >= maxBranches) break
      }

      const checked = await mapLimit(candidates, CONCURRENCY, async (candidate): Promise<BranchOverlap | null> => {
        // Skip branches already merged into baseRef.
        const merged = await repo.run(['merge-base', '--is-ancestor', candidate.refName, baseRef], { allowFailure: true })
        if (merged.exitCode === 0) return null

        const changed = await diffNames(repo, [`${baseRef}...${candidate.refName}`])
        const shared = changed.filter((file) => currentTrackedSet.has(file))
        if (shared.length === 0) return null

        const [currentRanges, branchRanges] = await Promise.all([
          getCurrentRanges(),
          diffHunkRanges(repo, [`${baseRef}...${candidate.refName}`, '--', ...shared]),
        ])

        return {
          source: candidate.source,
          name: candidate.shortName,
          refOrPath: candidate.refName,
          author: candidate.author || undefined,
          updatedAt: candidate.updatedAt || undefined,
          files: buildFileOverlaps(shared, currentRanges, branchRanges),
        }
      })

      for (const item of checked) {
        if (item) overlaps.push(item)
      }
    }
  }

  overlaps.sort((a, b) => {
    if (a.source === 'worktree' && b.source !== 'worktree') return -1
    if (b.source === 'worktree' && a.source !== 'worktree') return 1
    const aLineCount = a.files.reduce((sum, f) => sum + f.lineOverlaps.length, 0)
    const bLineCount = b.files.reduce((sum, f) => sum + f.lineOverlaps.length, 0)
    if ((aLineCount > 0) !== (bLineCount > 0)) return aLineCount > 0 ? -1 : 1
    if (a.files.length !== b.files.length) return b.files.length - a.files.length
    return (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
  })

  return { baseRef, currentFiles, overlaps }
}
