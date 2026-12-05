import { promises as fs } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { addWorktree } from '../src/git/worktree'
import { detectOverlaps, findLineOverlaps, parseDiffHunkRanges } from '../src/git/overlap'
import { createTempRepo } from './helpers'

describe('parseDiffHunkRanges and findLineOverlaps', () => {
  it('parses modified, deleted, and pure-insertion hunks from -U0 diff output', () => {
    const diff = [
      'diff --git a/src/app.ts b/src/app.ts',
      'index 1111111..2222222 100644',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -10,3 +10,4 @@ function a() {',
      '-old1',
      '-old2',
      '-old3',
      '+new1',
      '+new2',
      '+new3',
      '+new4',
      '@@ -30,0 +31,2 @@ function b() {',
      '+added1',
      '+added2',
      '@@ -45 +47 @@',
      '-singleOld',
      '+singleNew',
    ].join('\n')

    const parsed = parseDiffHunkRanges(diff)
    expect(parsed.get('src/app.ts')).toEqual([
      { start: 10, end: 12 },
      { start: 30, end: 31 },
      { start: 45, end: 45 },
    ])
  })

  it('finds overlapping and near-adjacent line spans while ignoring disjoint spans', () => {
    const a = [
      { start: 10, end: 15 },
      { start: 50, end: 52 },
    ]
    const b = [
      { start: 18, end: 22 }, // within proximity=3 of 15
      { start: 60, end: 65 }, // disjoint
    ]
    expect(findLineOverlaps(a, b, 3)).toEqual([{ start: 10, end: 22 }])
    expect(findLineOverlaps(a, b, 1)).toEqual([])
  })
})

describe('detectOverlaps', () => {
  it('returns empty overlaps on a clean checkout', async () => {
    const t = await createTempRepo()
    await t.write('app.ts', 'line1\nline2\n')
    await t.commit('init')
    expect(await detectOverlaps(t.repo)).toEqual({ baseRef: null, currentFiles: [], overlaps: [] })
  })

  it('detects overlapping files and line ranges against sibling worktrees and active branches, ignoring merged branches', async () => {
    const t = await createTempRepo()
    const initial = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join('\n') + '\n'
    await t.write('shared.ts', initial)
    await t.write('other.ts', 'alpha\n')
    await t.commit('base')

    // A branch already merged into main should not be reported.
    await t.git(['checkout', '-q', '-b', 'merged-old'])
    await t.write('shared.ts', initial.replace('line 5', 'merged-change'))
    await t.commit('merged change')
    await t.git(['checkout', '-q', 'main'])
    await t.git(['merge', '-q', '--no-ff', 'merged-old', '-m', 'merge old'])

    // Branch A: active branch modifying shared.ts near line 20.
    await t.git(['checkout', '-q', '-b', 'feat/branch-a'])
    await t.write('shared.ts', initial.replace('line 20', 'branch-a-edit'))
    await t.commit('branch a edit')

    // Linked worktree on Branch B with uncommitted edit to shared.ts near line 22 (exact line overlap) and clean.ts.
    await t.git(['checkout', '-q', 'main'])
    const wtDir = path.join(path.dirname(t.dir), `wt-${path.basename(t.dir)}`)
    await addWorktree(t.repo, { path: wtDir, newBranch: 'feat/worktree-b' })
    await fs.writeFile(path.join(wtDir, 'shared.ts'), initial.replace('line 21', 'worktree-b-uncommitted'))

    // Current branch: feat/current touching shared.ts near line 20 (committed) and other.ts (uncommitted).
    await t.git(['checkout', '-q', '-b', 'feat/current'])
    await t.write('shared.ts', initial.replace('line 19', 'current-edit'))
    await t.commit('current edit')

    const report = await detectOverlaps(t.repo)
    expect(report.baseRef).toBe('refs/heads/main')
    expect(report.currentFiles).toEqual(['shared.ts'])
    expect(report.overlaps.map((o) => o.source)).toEqual(['worktree', 'local-branch'])

    const wtOverlap = report.overlaps.find((o) => o.source === 'worktree')!
    expect(wtOverlap.files).toHaveLength(1)
    expect(wtOverlap.files[0]!.path).toBe('shared.ts')
    expect(wtOverlap.files[0]!.lineOverlaps.length).toBeGreaterThan(0)

    const branchOverlap = report.overlaps.find((o) => o.source === 'local-branch')!
    expect(branchOverlap.name).toBe('feat/branch-a')
    expect(branchOverlap.files[0]!.path).toBe('shared.ts')
    expect(branchOverlap.files[0]!.lineOverlaps.length).toBeGreaterThan(0)

    // Already-merged branch is excluded.
    expect(report.overlaps.some((o) => o.name === 'merged-old')).toBe(false)

    await fs.rm(wtDir, { recursive: true, force: true })
  })
})
