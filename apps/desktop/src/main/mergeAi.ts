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

function linesEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/** Synthesize diff3 conflict blocks (with common ancestor lines) using `git merge-file --diff3 -p`. */
export async function computeDiff3Blocks(repo: core.Repo, base: string, ours: string, theirs: string): Promise<ConflictBlock[]> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-merge-ai-'))
  try {
    const basePath = path.join(dir, 'base')
    const oursPath = path.join(dir, 'ours')
    const theirsPath = path.join(dir, 'theirs')
    await Promise.all([fs.writeFile(basePath, base), fs.writeFile(oursPath, ours), fs.writeFile(theirsPath, theirs)])
    const result = await repo.run(['merge-file', '--diff3', '-p', oursPath, basePath, theirsPath], { allowFailure: true })
    if (result.exitCode < 0 || !result.stdout) return []
    return parseConflicts(result.stdout).conflicts
  } catch {
    return []
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

/**
 * Attach common-ancestor (`base`) lines from `diff3Blocks` to 2-way conflict
 * blocks, preserving any `block.base` that is already present. Only confident
 * matches are attached: exact ours+theirs matches first (closest to the block),
 * then a positional one-side match when both lists have equal length.
 */
export function attachDiff3Bases(
  blocks: readonly ConflictBlock[],
  diff3Blocks: readonly ConflictBlock[],
): EnrichedConflictBlock[] {
  const used = new Set<number>()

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

  return blocks.map((block, index) => {
    if (block.base !== null) {
      return { ...block, resolvedBase: block.base }
    }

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
      return { ...block, resolvedBase: diff3Blocks[chosen]!.base }
    }

    if (blocks.length === diff3Blocks.length) {
      const candidate = diff3Blocks[index]
      if (
        candidate &&
        !used.has(index) &&
        candidate.base !== null &&
        (linesEqual(block.ours, candidate.ours) || linesEqual(block.theirs, candidate.theirs))
      ) {
        used.add(index)
        return { ...block, resolvedBase: candidate.base }
      }
    }

    return { ...block, resolvedBase: null }
  })
}

/** Render the "Operation & Git Context" prompt section for the model. */
export function formatOperationContext(context: MergeOperationContext, hasBaseStage: boolean): string {
  const lines: string[] = [
    '=== Operation & Git Context ===',
    `Operation: ${context.kind}`,
    `OURS: ${context.oursLabel}`,
  ]
  if (context.oursCommits.length > 0) {
    lines.push('OURS recent commits:')
    for (const c of context.oursCommits) lines.push(`  - ${c}`)
  }
  lines.push(`THEIRS: ${context.theirsLabel}`)
  if (context.theirsCommits.length > 0) {
    lines.push('THEIRS recent commits:')
    for (const c of context.theirsCommits) lines.push(`  - ${c}`)
  }
  if (context.note) {
    lines.push(`Note: ${context.note}`)
  } else if (!hasBaseStage) {
    lines.push('Note: No common ancestor (base) exists for this file (add/add or unrelated histories conflict).')
  }
  return lines.join('\n')
}

/**
 * Render the common-ancestor prompt section for the requested conflict blocks.
 * Prefers per-block diff3 bases; falls back to the whole-file base when no
 * block matched, and notes the absence of a base when there is none.
 */
export function formatBaseContext(blocks: readonly EnrichedConflictBlock[], targetIndices: readonly number[], wholeBase: string | null): string {
  const sections: string[] = []
  for (const index of targetIndices) {
    const block = blocks[index]
    if (!block || block.resolvedBase === null) continue
    const body = block.resolvedBase.length === 0 ? '(empty in the common ancestor)' : block.resolvedBase.join('\n')
    sections.push(`--- Common ancestor (BASE) for conflict #${index} ---\n${body}`)
  }
  if (sections.length > 0) return sections.join('\n\n')
  if (wholeBase !== null) return `Common ancestor (base):\n${wholeBase}`
  return 'Note: No common ancestor (base) exists for this file (add/add or unrelated histories conflict).'
}

function splitNonEmptyLines(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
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
    return {
      kind: 'stash',
      oursLabel: headBranch,
      theirsLabel: 'stashed changes',
      oursCommits: [],
      theirsCommits: [],
    }
  }

  if (operation.type === 'merge') {
    const theirsHead = operation.heads[0]
    const mergeBase = theirsHead ? await repo.text(['merge-base', 'HEAD', theirsHead]).catch(() => '') : ''
    const [oursRangeLog, theirsRangeLog, theirsBranch, headSubject, theirsSubject] = await Promise.all([
      mergeBase
        ? repo.text(['log', '-n', '5', '--format=%h %s', `${mergeBase.trim()}..HEAD`, '--', filePath]).catch(() => '')
        : Promise.resolve(''),
      mergeBase && theirsHead
        ? repo.text(['log', '-n', '5', '--format=%h %s', `${mergeBase.trim()}..${theirsHead}`, '--', filePath]).catch(() => '')
        : Promise.resolve(''),
      theirsHead
        ? repo.text(['name-rev', '--name-only', '--no-undefined', '--refs=refs/heads/*', theirsHead]).catch(() => '')
        : Promise.resolve(''),
      repo.text(['show', '-s', '--format=%h %s', 'HEAD']).catch(() => ''),
      theirsHead ? repo.text(['show', '-s', '--format=%h %s', theirsHead]).catch(() => '') : Promise.resolve(''),
    ])
    const oursCommits = splitNonEmptyLines(oursRangeLog)
    if (oursCommits.length === 0 && headSubject.trim()) oursCommits.push(headSubject.trim())
    const theirsCommits = splitNonEmptyLines(theirsRangeLog)
    if (theirsCommits.length === 0 && theirsSubject.trim()) theirsCommits.push(theirsSubject.trim())
    const theirsLabel = theirsBranch.trim() || (theirsHead ? theirsHead.slice(0, 7) : 'theirs')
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
    const [stoppedSummary, headFileLog] = await Promise.all([
      operation.stoppedSha ? commitSummaryText(repo, operation.stoppedSha) : Promise.resolve(''),
      repo.text(['log', '-n', '5', '--format=%h %s', 'HEAD', '--', filePath]).catch(() => ''),
    ])
    const oursCommits = splitNonEmptyLines(headFileLog)
    const theirsCommits = stoppedSummary ? [stoppedSummary] : []
    const targetLabel = operation.branch ? `${headBranch} (rebasing ${operation.branch})` : headBranch
    const theirsLabel = operation.stoppedSha ? operation.stoppedSha.slice(0, 7) : 'replayed commit'
    return {
      kind: 'rebase',
      oursLabel: targetLabel,
      theirsLabel,
      oursCommits,
      theirsCommits,
      note: 'This is a rebase: OURS is the upstream target branch onto which commits are being replayed, and THEIRS is the commit currently being replayed.',
    }
  }

  if (operation.type === 'cherry-pick') {
    const targetSha = operation.heads[0]
    const [headSubject, pickSummary] = await Promise.all([
      repo.text(['show', '-s', '--format=%h %s', 'HEAD']).catch(() => ''),
      targetSha ? commitSummaryText(repo, targetSha) : Promise.resolve(''),
    ])
    return {
      kind: 'cherry-pick',
      oursLabel: headBranch,
      theirsLabel: targetSha ? targetSha.slice(0, 7) : 'cherry-picked commit',
      oursCommits: headSubject.trim() ? [headSubject.trim()] : [],
      theirsCommits: pickSummary ? [pickSummary] : [],
    }
  }

  const revertSha = operation.heads[0]
  const [headSubject, revertSummary] = await Promise.all([
    repo.text(['show', '-s', '--format=%h %s', 'HEAD']).catch(() => ''),
    revertSha ? commitSummaryText(repo, revertSha) : Promise.resolve(''),
  ])
  return {
    kind: 'revert',
    oursLabel: headBranch,
    theirsLabel: revertSha ? `revert ${revertSha.slice(0, 7)}` : 'revert',
    oursCommits: headSubject.trim() ? [headSubject.trim()] : [],
    theirsCommits: revertSummary ? [revertSummary] : [],
    note: 'This is a revert: the goal is to undo the changes introduced by the reverted commit while preserving unrelated work in OURS.',
  }
}
