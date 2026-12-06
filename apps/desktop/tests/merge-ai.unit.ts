import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseConflicts, type ConflictBlock } from '@opengit/core'
import * as core from '@opengit/core/git'
import { attachDiff3Bases, formatBaseContext, formatOperationContext, gatherMergeContext } from '../src/main/mergeAi'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

function block(ours: string[], theirs: string[], base: string[] | null = null, index = 0): ConflictBlock {
  return {
    index,
    start: 0,
    end: ours.length + theirs.length + (base === null ? 2 : 3),
    ours,
    theirs,
    base,
    oursLabel: 'ours',
    baseLabel: base === null ? '' : 'base',
    theirsLabel: 'theirs',
  }
}

async function initTempRepo(): Promise<{ dir: string; repo: core.Repo; git: (args: string[], allowFailure?: boolean) => Promise<void> }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-merge-ai-test-'))
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))
  const git = (args: string[], allowFailure = false) =>
    new Promise<void>((resolve, reject) => {
      execFile(
        'git',
        args,
        {
          cwd: dir,
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: 'Test',
            GIT_AUTHOR_EMAIL: 'test@example.com',
            GIT_COMMITTER_NAME: 'Test',
            GIT_COMMITTER_EMAIL: 'test@example.com',
          },
        },
        (err) => (err && !allowFailure ? reject(err) : resolve()),
      )
    })
  await git(['init', '-q', '-b', 'main'])
  const repo = await core.openRepo(dir)
  if (!repo) throw new Error('Failed to open test repo')
  return { dir, repo, git }
}

describe('attachDiff3Bases', () => {
  it('preserves a base the block already carries', () => {
    const enriched = attachDiff3Bases([block(['a'], ['b'], ['c'])], [])
    expect(enriched[0]!.resolvedBase).toEqual(['c'])
  })

  it('attaches the base on an exact ours+theirs match', () => {
    const enriched = attachDiff3Bases([block(['a'], ['b'])], [block(['a'], ['b'], ['c'])])
    expect(enriched[0]!.resolvedBase).toEqual(['c'])
  })

  it('picks the closest exact match among duplicates', () => {
    const enriched = attachDiff3Bases(
      [block(['x'], ['x'], null, 0), block(['a'], ['b'], null, 1), block(['x'], ['x'], null, 2)],
      [block(['a'], ['b'], ['far']), block(['a'], ['b'], ['near'])],
    )
    expect(enriched[1]!.resolvedBase).toEqual(['near'])
    expect(enriched[0]!.resolvedBase).toBeNull()
    expect(enriched[2]!.resolvedBase).toBeNull()
  })

  it('never reuses the same diff3 block twice', () => {
    const enriched = attachDiff3Bases([block(['a'], ['b']), block(['a'], ['b'])], [block(['a'], ['b'], ['only'])])
    expect(enriched[0]!.resolvedBase).toEqual(['only'])
    expect(enriched[1]!.resolvedBase).toBeNull()
  })

  it('falls back to a positional one-side match when counts are equal', () => {
    const enriched = attachDiff3Bases([block(['a'], ['new'])], [block(['a'], ['old'], ['c'])])
    expect(enriched[0]!.resolvedBase).toEqual(['c'])
  })

  it('does not let an earlier positional fallback steal an exact match for a later block', () => {
    const enriched = attachDiff3Bases(
      [block(['a'], ['new'], null, 0), block(['a'], ['b'], null, 1)],
      [block(['a'], ['b'], ['exact-for-second']), block(['x'], ['y'], ['unused'])],
    )
    expect(enriched[1]!.resolvedBase).toEqual(['exact-for-second'])
    expect(enriched[0]!.resolvedBase).toBeNull()
  })

  it('leaves blocks unmatched when nothing corresponds', () => {
    const enriched = attachDiff3Bases([block(['a'], ['b'])], [block(['z'], ['y'], ['c'])])
    expect(enriched[0]!.resolvedBase).toBeNull()
  })

  it('parses diff3 output so real merge-file results attach correctly', () => {
    const diff3 = [
      'head',
      '<<<<<<< ours',
      'ours-line',
      '||||||| base',
      'base-line',
      '=======',
      'theirs-line',
      '>>>>>>> theirs',
      'tail',
    ].join('\n')
    const twoWay = ['head', '<<<<<<< ours', 'ours-line', '=======', 'theirs-line', '>>>>>>> theirs', 'tail'].join('\n')
    const enriched = attachDiff3Bases(parseConflicts(twoWay).conflicts, parseConflicts(diff3).conflicts)
    expect(enriched[0]!.resolvedBase).toEqual(['base-line'])
  })
})

describe('formatOperationContext', () => {
  it('renders labels, commits, and the note for a merge', () => {
    const text = formatOperationContext({
      kind: 'merge',
      oursLabel: 'main',
      theirsLabel: 'feature/x',
      oursCommits: ['abc1234 ours work'],
      theirsCommits: ['def5678 theirs work'],
      note: 'Merge message: Merge branch feature/x',
    })
    expect(text).toContain('Operation: merge')
    expect(text).toContain('OURS: main')
    expect(text).toContain('  - abc1234 ours work')
    expect(text).toContain('THEIRS: feature/x')
    expect(text).toContain('Note: Merge message: Merge branch feature/x')
  })

  it('indents continuation lines of multi-line commit summaries', () => {
    const text = formatOperationContext({
      kind: 'cherry-pick',
      oursLabel: 'main',
      theirsLabel: 'abc1234',
      oursCommits: [],
      theirsCommits: ['abc1234 Add validation\n\nBody paragraph line 1\nBody line 2'],
    })
    expect(text).toContain('  - abc1234 Add validation\n    \n    Body paragraph line 1\n    Body line 2')
  })
})

describe('formatBaseContext', () => {
  it('renders per-block sections for matched blocks', () => {
    const blocks = attachDiff3Bases([block(['a'], ['b']), block(['c'], ['d'])], [block(['a'], ['b'], ['x']), block(['c'], ['d'], ['y'])])
    const text = formatBaseContext(blocks, [0, 1], 'whole file')
    expect(text).toContain('--- Common ancestor (BASE) for conflict #0 ---\nx')
    expect(text).toContain('--- Common ancestor (BASE) for conflict #1 ---\ny')
    expect(text).not.toContain('whole file')
  })

  it('returns empty string when requested blocks already have inline diff3 bases', () => {
    const blocks = attachDiff3Bases([block(['a'], ['b'], ['inline-base'])], [])
    expect(formatBaseContext(blocks, [0], 'whole file')).toBe('')
  })

  it('marks a synthesized empty ancestor explicitly', () => {
    const blocks = attachDiff3Bases([block(['a'], ['b'])], [block(['a'], ['b'], [])])
    const text = formatBaseContext(blocks, [0], null)
    expect(text).toContain('(empty in the common ancestor)')
  })

  it('truncates oversized per-block base sections to maxChars', () => {
    const longLine = 'x'.repeat(200)
    const blocks = attachDiff3Bases(
      [block(['a'], ['b'], null, 0), block(['c'], ['d'], null, 1)],
      [block(['a'], ['b'], [longLine]), block(['c'], ['d'], [longLine])],
    )
    const text = formatBaseContext(blocks, [0, 1], null, 100)
    expect(text.length).toBeLessThanOrEqual(100)
    expect(text.endsWith('…')).toBe(true)
    expect(text).not.toContain('conflict #1')
  })

  it('falls back to the whole-file base when no block matched', () => {
    const blocks = attachDiff3Bases([block(['a'], ['b'])], [block(['z'], ['y'], ['c'])])
    const text = formatBaseContext(blocks, [0], 'the whole base')
    expect(text).toBe('Common ancestor (base):\nthe whole base')
  })

  it('notes the absence of a base when there is none', () => {
    const blocks = attachDiff3Bases([block(['a'], ['b'])], [])
    const text = formatBaseContext(blocks, [0], null)
    expect(text).toContain('No common ancestor (base) exists')
  })
})

describe('gatherMergeContext', () => {
  it('gathers rebase target branch and replayed commit context', async () => {
    const { dir, repo, git } = await initTempRepo()
    await fs.writeFile(path.join(dir, 'file.txt'), 'base\n')
    await git(['add', 'file.txt'])
    await git(['commit', '-q', '-m', 'base'])

    await git(['checkout', '-q', '-b', 'topic'])
    await fs.writeFile(path.join(dir, 'file.txt'), 'topic edit\n')
    await git(['commit', '-q', '-am', 'topic change'])

    await git(['checkout', '-q', 'main'])
    await fs.writeFile(path.join(dir, 'file.txt'), 'main edit\n')
    await git(['commit', '-q', '-am', 'main change'])

    await git(['checkout', '-q', 'topic'])
    await git(['rebase', 'main'], true)

    const ctx = await gatherMergeContext(repo, 'file.txt')
    expect(ctx.kind).toBe('rebase')
    expect(ctx.oursLabel).toBe('main')
    expect(ctx.theirsLabel).toContain('from topic')
    expect(ctx.oursCommits.some((c) => c.includes('main change'))).toBe(true)
    expect(ctx.theirsCommits[0]).toContain('topic change')
    expect(ctx.note).toContain('This is a rebase')
  })

  it('gathers per-file OURS history during cherry-pick even when HEAD touched another file', async () => {
    const { dir, repo, git } = await initTempRepo()
    await fs.writeFile(path.join(dir, 'file.txt'), 'base\n')
    await fs.writeFile(path.join(dir, 'other.txt'), 'other\n')
    await git(['add', 'file.txt', 'other.txt'])
    await git(['commit', '-q', '-m', 'base'])

    await git(['checkout', '-q', '-b', 'feature'])
    await fs.writeFile(path.join(dir, 'file.txt'), 'feature edit\n')
    await git(['commit', '-q', '-am', 'feature edit'])
    const pickSha = (await repo.text(['rev-parse', 'HEAD'])).trim()

    await git(['checkout', '-q', 'main'])
    await fs.writeFile(path.join(dir, 'file.txt'), 'main target edit\n')
    await git(['commit', '-q', '-am', 'main touched file.txt'])
    await fs.writeFile(path.join(dir, 'other.txt'), 'unrelated head edit\n')
    await git(['commit', '-q', '-am', 'unrelated head commit'])

    await git(['cherry-pick', pickSha], true)

    const ctx = await gatherMergeContext(repo, 'file.txt')
    expect(ctx.kind).toBe('cherry-pick')
    expect(ctx.oursLabel).toBe('main')
    expect(ctx.oursCommits.some((c) => c.includes('main touched file.txt'))).toBe(true)
    expect(ctx.theirsCommits[0]).toContain('feature edit')
  })

  it('gathers per-file OURS history and revert note during revert', async () => {
    const { dir, repo, git } = await initTempRepo()
    await fs.writeFile(path.join(dir, 'file.txt'), 'v1\n')
    await git(['add', 'file.txt'])
    await git(['commit', '-q', '-m', 'initial'])

    await fs.writeFile(path.join(dir, 'file.txt'), 'v2 from reverted commit\n')
    await git(['commit', '-q', '-am', 'introduce v2'])
    const revertSha = (await repo.text(['rev-parse', 'HEAD'])).trim()

    await fs.writeFile(path.join(dir, 'file.txt'), 'v3 built on v2\n')
    await git(['commit', '-q', '-am', 'build v3 on top'])

    await git(['revert', '--no-edit', revertSha], true)

    const ctx = await gatherMergeContext(repo, 'file.txt')
    expect(ctx.kind).toBe('revert')
    expect(ctx.oursCommits.some((c) => c.includes('build v3 on top'))).toBe(true)
    expect(ctx.theirsCommits[0]).toContain('introduce v2')
    expect(ctx.note).toContain('This is a revert')
  })

  it('resolves remote-tracking branch labels during a merge', async () => {
    const { dir, repo, git } = await initTempRepo()
    await fs.writeFile(path.join(dir, 'file.txt'), 'base\n')
    await git(['add', 'file.txt'])
    await git(['commit', '-q', '-m', 'base'])

    await git(['checkout', '-q', '-b', 'tmp-remote'])
    await fs.writeFile(path.join(dir, 'file.txt'), 'remote edit\n')
    await git(['commit', '-q', '-am', 'remote commit'])
    const remoteSha = (await repo.text(['rev-parse', 'HEAD'])).trim()

    await git(['checkout', '-q', 'main'])
    await git(['branch', '-D', 'tmp-remote'])
    await git(['update-ref', 'refs/remotes/origin/feature', remoteSha])
    await fs.writeFile(path.join(dir, 'file.txt'), 'local edit\n')
    await git(['commit', '-q', '-am', 'local commit'])

    await git(['merge', remoteSha], true)

    const ctx = await gatherMergeContext(repo, 'file.txt')
    expect(ctx.kind).toBe('merge')
    expect(ctx.theirsLabel).toBe('origin/feature')
  })

  it('distinguishes stash from unknown when no operation is in progress', async () => {
    const { dir, repo, git } = await initTempRepo()
    await fs.writeFile(path.join(dir, 'file.txt'), 'base\n')
    await git(['add', 'file.txt'])
    await git(['commit', '-q', '-m', 'base'])

    const withoutStash = await gatherMergeContext(repo, 'file.txt')
    expect(withoutStash.kind).toBe('unknown')

    await fs.writeFile(path.join(dir, 'file.txt'), 'stashed\n')
    await git(['stash', 'push', '-m', 'wip'])

    const withStash = await gatherMergeContext(repo, 'file.txt')
    expect(withStash.kind).toBe('stash')
    expect(withStash.theirsLabel).toBe('stashed changes')
  })
})
