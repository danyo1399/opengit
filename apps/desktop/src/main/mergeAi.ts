/**
 * Context gathering and diff3 enrichment for AI merge-conflict resolution.
 *
 * Supplies the model with the git operation in progress (merge, rebase,
 * cherry-pick, revert, or stash), per-side branch labels and recent
 * per-file commit history, and per-conflict common-ancestor (base) lines
 * synthesized with `git merge-file --diff3`.
 */
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseConflicts, type ConflictBlock } from '@opengit/core'
import * as core from '@opengit/core/git'

export interface MergeOperationContext {
  kind: 'merge' | 'rebase' | 'cherry-pick' | 'revert' | 'stash' | 'unknown'
  oursLabel: string
  theirsLabel: string
  oursCommits: string[]
  theirsCommits: string[]
  note?: string
}

export type EnrichedConflictBlock = ConflictBlock & {
  /** Common-ancestor lines for this block, attached from the diff3 output. */
  resolvedBase: string[] | null
}

/** Longest single commit summary (subject + body) fed into the context section. */
const MAX_COMMIT_SUMMARY_CHARS = 400
/** Maximum combined character budget for the common-ancestor base section. */
const MAX_BASE_CONTEXT_CHARS = 12_000

function linesEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/** Synthesize diff3 conflict blocks (with common ancestor lines) using `git merge-file --diff3 -p`. */
export async function computeDiff3Blocks(repo: core.Repo, base: string, ours: string, theirs: string): Promise<ConflictBlock[]> {
  let dir: string | null = null
  try {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-merge-ai-'))
    const basePath = path.join(dir, 'base')
    const oursPath = path.join(dir, 'ours')
    const theirsPath = path.join(dir, 'theirs')
    await Promise.all([fs.writeFile(basePath, base), fs.writeFile(oursPath, ours), fs.writeFile(theirsPath, theirs)])
    const result = await repo.run(['merge-file', '--diff3', '-p', oursPath, basePath, theirsPath], { allowFailure: true })
    if (result.exitCode <= 0 || result.exitCode > 127 || !result.stdout) return []
    return parseConflicts(result.stdout).conflicts
  } catch {
    return []
  } finally {
    if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

/**
 * Attach common-ancestor (`base`) lines from `diff3Blocks` to 2-way conflict
 * blocks, preserving any `block.base` that is already present. Only confident
 * matches are attached: exact ours+theirs matches across all blocks first
 * (closest to the block), then a positional one-side match when both lists have
 * equal length.
 */
export function attachDiff3Bases(
  blocks: readonly ConflictBlock[],
  diff3Blocks: readonly ConflictBlock[],
): EnrichedConflictBlock[] {
  const used = new Set<number>()
  const resolved: (string[] | null)[] = blocks.map((block) => block.base)

  const pickClosest = (candidates: number[], targetIndex: number): number => {
    let best = candidates[0]!
    let bestDist = Math.abs(best - targetIndex)
    for (let i = 1; i < candidates.length; i++) {
      const candidate = candidates[i]!
      const dist = Math.abs(candidate - targetIndex)
      if (dist < bestDist) {
        best = candidate
        bestDist = dist
      }
    }
    return best
  }

  // Pass 1: claim all exact ours+theirs matches first so positional fallback never steals them.
  for (let index = 0; index < blocks.length; index++) {
    if (resolved[index] !== null) continue
    const block = blocks[index]!
    const exactMatches: number[] = []
    for (let j = 0; j < diff3Blocks.length; j++) {
      if (used.has(j)) continue
      const candidate = diff3Blocks[j]!
      if (candidate.base === null) continue
      if (linesEqual(block.ours, candidate.ours) && linesEqual(block.theirs, candidate.theirs)) {
        exactMatches.push(j)
      }
    }
    if (exactMatches.length > 0) {
      const chosen = pickClosest(exactMatches, index)
      used.add(chosen)
      resolved[index] = diff3Blocks[chosen]!.base
    }
  }

  // Pass 2: positional one-side fallback for remaining unmatched blocks when counts match.
  if (blocks.length === diff3Blocks.length) {
    for (let index = 0; index < blocks.length; index++) {
      if (resolved[index] !== null) continue
      const block = blocks[index]!
      const candidate = diff3Blocks[index]
      if (
        candidate &&
        !used.has(index) &&
        candidate.base !== null &&
        (linesEqual(block.ours, candidate.ours) || linesEqual(block.theirs, candidate.theirs))
      ) {
        used.add(index)
        resolved[index] = candidate.base
      }
    }
  }

  return blocks.map((block, index) => ({ ...block, resolvedBase: resolved[index]! }))
}

function formatCommitBullet(summary: string): string {
  return `  - ${summary.replace(/\r?\n/g, '\n    ')}`
}

/** Render the "Operation & Git Context" prompt section for the model. */
export function formatOperationContext(context: MergeOperationContext): string {
  const lines: string[] = [
    '=== Operation & Git Context ===',
    `Operation: ${context.kind}`,
    `OURS: ${context.oursLabel}`,
  ]
  if (context.oursCommits.length > 0) {
    lines.push('OURS recent commits:')
    for (const c of context.oursCommits) lines.push(formatCommitBullet(c))
  }
  lines.push(`THEIRS: ${context.theirsLabel}`)
  if (context.theirsCommits.length > 0) {
    lines.push('THEIRS recent commits:')
    for (const c of context.theirsCommits) lines.push(formatCommitBullet(c))
  }
  if (context.note) {
    lines.push(`Note: ${context.note}`)
  }
  return lines.join('\n')
}

/**
 * Render the common-ancestor prompt section for the requested conflict blocks.
 * Skips blocks that already carry inline diff3 base lines, enforces `maxChars`,
 * falls back to the whole-file base when no block matched, and notes the absence
 * of a base when there is none.
 */
export function formatBaseContext(
  blocks: readonly EnrichedConflictBlock[],
  targetIndices: readonly number[],
  wholeBase: string | null,
  maxChars = MAX_BASE_CONTEXT_CHARS,
): string {
  const requested = targetIndices.map((index) => blocks[index]).filter((block): block is EnrichedConflictBlock => block !== undefined)
  if (requested.length > 0 && requested.every((block) => block.base !== null)) {
    return ''
  }

  const sections: string[] = []
  let totalChars = 0
  for (const index of targetIndices) {
    const block = blocks[index]
    if (!block || block.base !== null || block.resolvedBase === null) continue
    const header = `--- Common ancestor (BASE) for conflict #${index} ---\n`
    const body = block.resolvedBase.length === 0 ? '(empty in the common ancestor)' : block.resolvedBase.join('\n')
    const section = `${header}${body}`
    const separatorLen = sections.length > 0 ? 2 : 0
    const remaining = maxChars - totalChars - separatorLen
    if (remaining <= 0) break
    if (section.length <= remaining) {
      sections.push(section)
      totalChars += separatorLen + section.length
    } else {
      if (remaining > header.length + 1) {
        sections.push(`${section.slice(0, remaining - 1)}…`)
      } else if (sections.length === 0) {
        sections.push(remaining > 1 ? `${section.slice(0, remaining - 1)}…` : section.slice(0, remaining))
      }
      break
    }
  }
  if (sections.length > 0) return sections.join('\n\n')
  if (wholeBase !== null) return `Common ancestor (base):\n${wholeBase.slice(0, maxChars)}`
  return 'Note: No common ancestor (base) exists for this file (add/add or unrelated histories conflict).'
}

function splitNonEmptyLines(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
}

async function resolveRefLabel(repo: core.Repo, sha: string): Promise<string> {
  const out = await repo
    .text(['for-each-ref', '--points-at', sha, '--format=%(refname:short)', 'refs/heads', 'refs/remotes'])
    .catch(() => '')
  const refs = splitNonEmptyLines(out).filter((name) => name !== 'HEAD' && !name.endsWith('/HEAD'))
  return refs[0] ?? sha.slice(0, 7)
}

async function recentFileCommits(repo: core.Repo, filePath: string, range = 'HEAD'): Promise<string[]> {
  const out = await repo.text(['log', '-n', '5', '--format=%h %s', range, '--', filePath]).catch(() => '')
  return splitNonEmptyLines(out)
}

async function commitSummaryText(repo: core.Repo, ref: string): Promise<string> {
  const raw = await repo.text(['show', '-s', '--format=%h %s%n%b', ref]).catch(() => '')
  const trimmed = raw.trim()
  if (!trimmed) return ''
  return trimmed.length > MAX_COMMIT_SUMMARY_CHARS ? `${trimmed.slice(0, MAX_COMMIT_SUMMARY_CHARS)}…` : trimmed
}

/** Gather operation kind, side labels, and commit history relevant to `filePath`. */
export async function gatherMergeContext(repo: core.Repo, filePath: string): Promise<MergeOperationContext> {
  const [operation, rawBranch] = await Promise.all([
    core.getOperation(repo).catch(() => null),
    repo.text(['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => 'HEAD'),
  ])
  const headBranch = rawBranch.trim() || 'HEAD'

  if (!operation) {
    const hasStash = (await repo.run(['rev-parse', '--verify', '--quiet', 'refs/stash'], { allowFailure: true })).exitCode === 0
    return hasStash
      ? {
          kind: 'stash',
          oursLabel: headBranch,
          theirsLabel: 'stashed changes',
          oursCommits: [],
          theirsCommits: [],
        }
      : {
          kind: 'unknown',
          oursLabel: headBranch,
          theirsLabel: 'theirs',
          oursCommits: [],
          theirsCommits: [],
        }
  }

  if (operation.type === 'merge') {
    const theirsHead = operation.heads[0]
    const mergeBase = theirsHead ? await repo.text(['merge-base', 'HEAD', theirsHead]).catch(() => '') : ''
    const [oursCommits, theirsCommits, theirsLabel, headSubject, theirsSubject] = await Promise.all([
      mergeBase ? recentFileCommits(repo, filePath, `${mergeBase.trim()}..HEAD`) : Promise.resolve([]),
      mergeBase && theirsHead ? recentFileCommits(repo, filePath, `${mergeBase.trim()}..${theirsHead}`) : Promise.resolve([]),
      theirsHead ? resolveRefLabel(repo, theirsHead) : Promise.resolve('theirs'),
      repo.text(['show', '-s', '--format=%h %s', 'HEAD']).catch(() => ''),
      theirsHead ? repo.text(['show', '-s', '--format=%h %s', theirsHead]).catch(() => '') : Promise.resolve(''),
    ])
    if (oursCommits.length === 0 && headSubject.trim()) oursCommits.push(headSubject.trim())
    if (theirsCommits.length === 0 && theirsSubject.trim()) theirsCommits.push(theirsSubject.trim())
    return {
      kind: 'merge',
      oursLabel: headBranch,
      theirsLabel,
      oursCommits,
      theirsCommits,
      ...(operation.message ? { note: `Merge message: ${operation.message}` } : {}),
    }
  }

  if (operation.type === 'rebase') {
    const [ontoLabel, stoppedSummary, oursCommits, headSubject] = await Promise.all([
      operation.onto ? resolveRefLabel(repo, operation.onto) : Promise.resolve(headBranch),
      operation.stoppedSha ? commitSummaryText(repo, operation.stoppedSha) : Promise.resolve(''),
      recentFileCommits(repo, filePath, 'HEAD'),
      repo.text(['show', '-s', '--format=%h %s', 'HEAD']).catch(() => ''),
    ])
    if (oursCommits.length === 0 && headSubject.trim()) oursCommits.push(headSubject.trim())
    const theirsCommits = stoppedSummary ? [stoppedSummary] : []
    const sha7 = operation.stoppedSha ? operation.stoppedSha.slice(0, 7) : ''
    const theirsLabel =
      sha7 && operation.branch
        ? `${sha7} (from ${operation.branch})`
        : sha7 || operation.branch || 'replayed commit'
    return {
      kind: 'rebase',
      oursLabel: ontoLabel,
      theirsLabel,
      oursCommits,
      theirsCommits,
      note: 'This is a rebase: OURS is the upstream target branch onto which commits are being replayed, and THEIRS is the commit currently being replayed.',
    }
  }

  if (operation.type === 'cherry-pick') {
    const targetSha = operation.heads[0]
    const [oursCommits, headSubject, pickSummary] = await Promise.all([
      recentFileCommits(repo, filePath, 'HEAD'),
      repo.text(['show', '-s', '--format=%h %s', 'HEAD']).catch(() => ''),
      targetSha ? commitSummaryText(repo, targetSha) : Promise.resolve(''),
    ])
    if (oursCommits.length === 0 && headSubject.trim()) oursCommits.push(headSubject.trim())
    return {
      kind: 'cherry-pick',
      oursLabel: headBranch,
      theirsLabel: targetSha ? targetSha.slice(0, 7) : 'cherry-picked commit',
      oursCommits,
      theirsCommits: pickSummary ? [pickSummary] : [],
    }
  }

  const revertSha = operation.heads[0]
  const [oursCommits, headSubject, revertSummary] = await Promise.all([
    recentFileCommits(repo, filePath, 'HEAD'),
    repo.text(['show', '-s', '--format=%h %s', 'HEAD']).catch(() => ''),
    revertSha ? commitSummaryText(repo, revertSha) : Promise.resolve(''),
  ])
  if (oursCommits.length === 0 && headSubject.trim()) oursCommits.push(headSubject.trim())
  return {
    kind: 'revert',
    oursLabel: headBranch,
    theirsLabel: revertSha ? `revert ${revertSha.slice(0, 7)}` : 'revert',
    oursCommits,
    theirsCommits: revertSummary ? [revertSummary] : [],
    note: 'This is a revert: the goal is to undo the changes introduced by the reverted commit while preserving unrelated work in OURS.',
  }
}
