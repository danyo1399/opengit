import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { BlobContent, FileDiff, Hunk } from '../src/types'
import { blame, diffAgainstWorkingTree, diffBetween, diffCommit, diffUntracked, diffWorkingTree, getBlobContent, getFileContent, getFileHistory, mergeStageShas, readBlob, searchText, workingTreePatch } from '../src/git/diff'
import { applyPatch } from '../src/git/staging'
import { getStatus } from '../src/git/status'
import { GitError, Repo } from '../src/git/repo'
import { createRepoTemplate, createTempRepo, type RepoTemplate, type TestRepo } from './helpers'

const NO_SHA = '0'.repeat(40)

/** The diff of `path`, asserting that there is one. */
function file(files: FileDiff[], path: string): FileDiff {
  const found = files.find((entry) => entry.path === path)
  expect(found, `no diff for ${path}; got [${files.map((entry) => entry.path).join(', ')}]`).toBeDefined()
  return found!
}

/** A hunk's lines as `[type, old line, new line, text]`. */
function rows(hunk: Hunk): (string | number | null)[][] {
  return hunk.lines.map((line) => [line.type, line.oldLineNumber, line.newLineNumber, line.text])
}

/**
 * The id of a blob as `git diff` abbreviates it in an `index` line. `object`
 * is a `<rev>:<path>` expression or a blob id, or else a file in the working tree.
 */
async function blob(t: TestRepo, object: string): Promise<string> {
  const committed = object.includes(':') || /^[0-9a-f]{40}$/.test(object)
  const id = (await t.git(committed ? ['rev-parse', '--short', object] : ['hash-object', object])).trim()
  return id.slice(0, 7)
}

let diffRepoTemplate: RepoTemplate<{ base: string }> | null = null

beforeAll(async () => {
  diffRepoTemplate = await createRepoTemplate(async (t) => {
    await t.write('mod.txt', 'l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n')
    await t.write('del.txt', 'bye\n')
    await t.write('keep.txt', 'same\n')
    await t.write('dir with space/ünï file.txt', 'one\ntwo\n')
    await t.write('old name.txt', 'to be renamed\nsecond line\nthird line\nfourth line\n')
    await t.write('nonl.txt', 'no newline at end')
    await t.write('crlf.txt', 'a\r\nb\r\nc\r\n')
    await t.write('blank.txt', 'one\n\n\nfour\n')
    await t.write('img.png', '\u0089PNG\r\n\u001a\n\u0000\u0001image')
    await t.write('logo.svg', '<svg>text</svg>\n')
    const base = await t.commit('base', '2024-01-01 10:00:00 +0000')
    return { base }
  })
})

afterAll(async () => {
  await diffRepoTemplate?.cleanup()
  diffRepoTemplate = null
})

/** A repository with one commit and the files the diff tests change. */
async function diffRepo() {
  const t = await diffRepoTemplate!.clone()
  return { t, base: diffRepoTemplate!.data.base }
}

describe('diffWorkingTree', () => {
  it('returns nothing for a clean working tree', async () => {
    const { t } = await diffRepo()
    expect(await diffWorkingTree(t.repo, 'unstaged')).toEqual([])
    expect(await diffWorkingTree(t.repo, 'staged')).toEqual([])
    expect(await diffWorkingTree(t.repo, 'worktree')).toEqual([])
  })

  it('shows an unstaged change against the index, line by line', async () => {
    const { t, base } = await diffRepo()
    await t.write('mod.txt', 'l1\nl2\nl3 CHANGED\nl4\nl5\nl6\nl7\nl8\n')

    expect(await diffWorkingTree(t.repo, 'unstaged')).toEqual([
      {
        path: 'mod.txt',
        oldPath: 'mod.txt',
        status: 'modified',
        binary: false,
        oldMode: '100644',
        newMode: '100644',
        oldSha: await blob(t, `${base}:mod.txt`),
        newSha: await blob(t, 'mod.txt'),
        additions: 1,
        deletions: 1,
        hunks: [
          {
            oldStart: 1,
            oldLines: 6,
            newStart: 1,
            newLines: 6,
            lines: [
              { type: 'context', oldLineNumber: 1, newLineNumber: 1, text: 'l1', noNewline: false },
              { type: 'context', oldLineNumber: 2, newLineNumber: 2, text: 'l2', noNewline: false },
              { type: 'delete', oldLineNumber: 3, newLineNumber: null, text: 'l3', noNewline: false },
              { type: 'insert', oldLineNumber: null, newLineNumber: 3, text: 'l3 CHANGED', noNewline: false },
              { type: 'context', oldLineNumber: 4, newLineNumber: 4, text: 'l4', noNewline: false },
              { type: 'context', oldLineNumber: 5, newLineNumber: 5, text: 'l5', noNewline: false },
              { type: 'context', oldLineNumber: 6, newLineNumber: 6, text: 'l6', noNewline: false },
            ],
          },
        ],
        isImage: false,
        truncated: false,
      },
    ])
  })

  it('numbers the lines of several hunks and of a change at the top and the bottom', async () => {
    const t = await createTempRepo()
    // The changes are more than twice the context apart, so they stay three hunks.
    const lines = Array.from({ length: 20 }, (_, index) => `${index + 1}`)
    await t.write('f.txt', `${lines.join('\n')}\n`)
    await t.commit('base')
    const changed = lines.map((line) => ({ 1: 'ONE', 10: 'TEN', 20: 'TWENTY' })[Number(line)] ?? line)
    await t.write('f.txt', `${changed.join('\n')}\n`)

    const [first, second, third] = file(await diffWorkingTree(t.repo, 'unstaged'), 'f.txt').hunks
    expect([first, second, third].map((hunk) => [hunk.oldStart, hunk.oldLines, hunk.newStart, hunk.newLines])).toEqual([
      [1, 4, 1, 4],
      [7, 7, 7, 7],
      [17, 4, 17, 4],
    ])
    expect(rows(first)).toEqual([
      ['delete', 1, null, '1'],
      ['insert', null, 1, 'ONE'],
      ['context', 2, 2, '2'],
      ['context', 3, 3, '3'],
      ['context', 4, 4, '4'],
    ])
    expect(rows(second)).toEqual([
      ['context', 7, 7, '7'],
      ['context', 8, 8, '8'],
      ['context', 9, 9, '9'],
      ['delete', 10, null, '10'],
      ['insert', null, 10, 'TEN'],
      ['context', 11, 11, '11'],
      ['context', 12, 12, '12'],
      ['context', 13, 13, '13'],
    ])
    expect(rows(third)).toEqual([
      ['context', 17, 17, '17'],
      ['context', 18, 18, '18'],
      ['context', 19, 19, '19'],
      ['delete', 20, null, '20'],
      ['insert', null, 20, 'TWENTY'],
    ])
  })

  it('marks lines that end without a newline', async () => {
    const { t } = await diffRepo()

    // Changed on both sides: still no newline.
    await t.write('nonl.txt', 'no newline at end!')
    let [hunk] = file(await diffWorkingTree(t.repo, 'unstaged'), 'nonl.txt').hunks
    expect(rows(hunk)).toEqual([
      ['delete', 1, null, 'no newline at end'],
      ['insert', null, 1, 'no newline at end!'],
    ])
    expect(hunk.lines.map((line) => line.noNewline)).toEqual([true, true])

    // A newline is added at the end.
    await t.write('nonl.txt', 'now with newline\n')
    ;[hunk] = file(await diffWorkingTree(t.repo, 'unstaged'), 'nonl.txt').hunks
    expect(hunk.lines.map((line) => [line.type, line.text, line.noNewline])).toEqual([
      ['delete', 'no newline at end', true],
      ['insert', 'now with newline', false],
    ])

    // An unchanged last line without a newline is context, and is marked too.
    await t.write('tail.txt', 'first\nlast')
    await t.git(['add', 'tail.txt'])
    await t.write('tail.txt', 'FIRST\nlast')
    ;[hunk] = file(await diffWorkingTree(t.repo, 'unstaged'), 'tail.txt').hunks
    expect(hunk.lines.map((line) => [line.type, line.text, line.noNewline, line.oldLineNumber, line.newLineNumber])).toEqual([
      ['delete', 'first', false, 1, null],
      ['insert', 'FIRST', false, null, 1],
      ['context', 'last', true, 2, 2],
    ])
  })

  it('keeps the carriage returns of CRLF content', async () => {
    const { t } = await diffRepo()
    await t.write('crlf.txt', 'a\r\nB\r\nc\r\n')
    const [hunk] = file(await diffWorkingTree(t.repo, 'unstaged'), 'crlf.txt').hunks
    expect(rows(hunk)).toEqual([
      ['context', 1, 1, 'a\r'],
      ['delete', 2, null, 'b\r'],
      ['insert', null, 2, 'B\r'],
      ['context', 3, 3, 'c\r'],
    ])
  })

  it('reads empty context lines, also without their leading space', async () => {
    const { t } = await diffRepo()
    await t.write('blank.txt', 'one\n \n\nfour\n')
    const expected = [
      ['context', 1, 1, 'one'],
      ['delete', 2, null, ''],
      ['insert', null, 2, ' '],
      ['context', 3, 3, ''],
      ['context', 4, 4, 'four'],
    ]
    expect(rows(file(await diffWorkingTree(t.repo, 'unstaged'), 'blank.txt').hunks[0])).toEqual(expected)
    // A repository setting makes git print empty context lines as empty lines.
    await t.git(['config', 'diff.suppressBlankEmpty', 'true'])
    expect(rows(file(await diffWorkingTree(t.repo, 'unstaged'), 'blank.txt').hunks[0])).toEqual(expected)
  })

  it('takes as much context as asked for', async () => {
    const { t } = await diffRepo()
    await t.write('mod.txt', 'l1\nl2\nl3 CHANGED\nl4\nl5\nl6\nl7\nl8\n')
    const hunks = async (contextLines: number) => file(await diffWorkingTree(t.repo, 'unstaged', { contextLines }), 'mod.txt').hunks

    expect((await hunks(0)).map((hunk) => [hunk.oldStart, hunk.oldLines, hunk.newStart, hunk.newLines])).toEqual([[3, 1, 3, 1]])
    expect(rows((await hunks(0))[0])).toEqual([
      ['delete', 3, null, 'l3'],
      ['insert', null, 3, 'l3 CHANGED'],
    ])
    expect((await hunks(1)).map((hunk) => [hunk.oldStart, hunk.oldLines])).toEqual([[2, 3]])
    expect((await hunks(50)).map((hunk) => [hunk.oldStart, hunk.oldLines, hunk.newStart, hunk.newLines])).toEqual([[1, 8, 1, 8]])
  })

  it('names the function a hunk is in', async () => {
    const t = await createTempRepo()
    // Git looks for the function above the hunk, so the change sits more than
    // three lines below the `def` line.
    await t.write('code.py', 'def greet(name):\n    a = 1\n    b = 2\n    c = 3\n    d = 4\n    e = 5\n    return e\n')
    await t.commit('base')
    await t.write('code.py', 'def greet(name):\n    a = 1\n    b = 2\n    c = 3\n    d = 4\n    e = 6\n    return e\n')
    const [hunk] = file(await diffWorkingTree(t.repo, 'unstaged'), 'code.py').hunks
    expect([hunk.oldStart, hunk.section]).toEqual([3, 'def greet(name):'])
  })

  it('leaves out a change that is whitespace only when asked', async () => {
    const t = await createTempRepo()
    await t.write('ws.txt', 'a\nb\n\nc\n')
    await t.commit('base')
    await t.write('ws.txt', 'a  \n b\n\nc\n')

    expect((await diffWorkingTree(t.repo, 'unstaged')).map((entry) => entry.path)).toEqual(['ws.txt'])
    // Git prints nothing at all for a file whose diff comes out empty.
    expect(await diffWorkingTree(t.repo, 'unstaged', { ignoreWhitespace: true })).toEqual([])
    expect(await diffWorkingTree(t.repo, 'unstaged', { ignoreWhitespace: true, path: 'ws.txt' })).toEqual([])
  })

  it('shows staged additions, modifications and deletions against HEAD', async () => {
    const { t, base } = await diffRepo()
    await t.write('new staged.txt', 'first\nsecond\n')
    await t.write('mod.txt', 'l1\nl2\nl3\nl4\nl5\nl6\nl7\nEIGHT\n')
    await t.remove('del.txt')
    await t.git(['add', '-A'])

    const files = await diffWorkingTree(t.repo, 'staged')
    expect(files.map((entry) => [entry.path, entry.status])).toEqual([
      ['del.txt', 'deleted'],
      ['mod.txt', 'modified'],
      ['new staged.txt', 'added'],
    ])

    expect(file(files, 'new staged.txt')).toEqual({
      path: 'new staged.txt',
      oldPath: 'new staged.txt',
      status: 'added',
      binary: false,
      newMode: '100644',
      newSha: await blob(t, 'new staged.txt'),
      additions: 2,
      deletions: 0,
      hunks: [
        {
          oldStart: 0,
          oldLines: 0,
          newStart: 1,
          newLines: 2,
          lines: [
            { type: 'insert', oldLineNumber: null, newLineNumber: 1, text: 'first', noNewline: false },
            { type: 'insert', oldLineNumber: null, newLineNumber: 2, text: 'second', noNewline: false },
          ],
        },
      ],
      isImage: false,
      truncated: false,
    })

    expect(file(files, 'del.txt')).toEqual({
      path: 'del.txt',
      oldPath: 'del.txt',
      status: 'deleted',
      binary: false,
      oldMode: '100644',
      oldSha: await blob(t, `${base}:del.txt`),
      additions: 0,
      deletions: 1,
      hunks: [{ oldStart: 1, oldLines: 1, newStart: 0, newLines: 0, lines: [{ type: 'delete', oldLineNumber: 1, newLineNumber: null, text: 'bye', noNewline: false }] }],
      isImage: false,
      truncated: false,
    })

    // The last line is outside the default context of three.
    expect(rows(file(files, 'mod.txt').hunks[0])).toEqual([
      ['context', 5, 5, 'l5'],
      ['context', 6, 6, 'l6'],
      ['context', 7, 7, 'l7'],
      ['delete', 8, null, 'l8'],
      ['insert', null, 8, 'EIGHT'],
    ])
  })

  it('shows a permission change without any hunk', async () => {
    const { t } = await diffRepo()
    await fs.chmod(path.join(t.dir, 'mod.txt'), 0o755)
    await t.git(['add', 'mod.txt'])
    expect(await diffWorkingTree(t.repo, 'staged')).toEqual([
      {
        path: 'mod.txt',
        oldPath: 'mod.txt',
        status: 'modified',
        binary: false,
        oldMode: '100644',
        newMode: '100755',
        additions: 0,
        deletions: 0,
        hunks: [],
        isImage: false,
        truncated: false,
      },
    ])
  })

  it('shows a staged rename with its similarity and the lines changed on the way', async () => {
    const { t, base } = await diffRepo()
    await t.git(['mv', 'old name.txt', 'new name.txt'])
    await t.write('new name.txt', 'to be renamed\nSECOND line\nthird line\nfourth line\n')
    await t.git(['add', '-A'])
    // `R087` in the raw output is the similarity index.
    const score = Number((await t.git(['diff', '--cached', '--raw', '-M'])).match(/R(\d+)/)![1])

    const files = await diffWorkingTree(t.repo, 'staged')
    expect(files).toHaveLength(1)
    expect(file(files, 'new name.txt')).toEqual({
      path: 'new name.txt',
      oldPath: 'old name.txt',
      status: 'renamed',
      binary: false,
      oldMode: '100644',
      newMode: '100644',
      oldSha: await blob(t, `${base}:old name.txt`),
      newSha: await blob(t, 'new name.txt'),
      similarity: score,
      additions: 1,
      deletions: 1,
      hunks: [
        {
          oldStart: 1,
          oldLines: 4,
          newStart: 1,
          newLines: 4,
          lines: [
            { type: 'context', oldLineNumber: 1, newLineNumber: 1, text: 'to be renamed', noNewline: false },
            { type: 'delete', oldLineNumber: 2, newLineNumber: null, text: 'second line', noNewline: false },
            { type: 'insert', oldLineNumber: null, newLineNumber: 2, text: 'SECOND line', noNewline: false },
            { type: 'context', oldLineNumber: 3, newLineNumber: 3, text: 'third line', noNewline: false },
            { type: 'context', oldLineNumber: 4, newLineNumber: 4, text: 'fourth line', noNewline: false },
          ],
        },
      ],
      isImage: false,
      truncated: false,
    })
  })

  it('shows a rename without changes as a similarity of 100 and no hunk', async () => {
    const { t } = await diffRepo()
    await t.git(['mv', 'old name.txt', 'renamed.txt'])
    const files = await diffWorkingTree(t.repo, 'staged')
    expect(files).toHaveLength(1)
    const renamed = file(files, 'renamed.txt')
    expect(renamed).toMatchObject({ oldPath: 'old name.txt', status: 'renamed', similarity: 100, hunks: [], additions: 0, deletions: 0 })
    // Git prints no `index` line for a rename without changes, so there are no blob ids.
    expect('oldSha' in renamed).toBe(false)
    expect('newSha' in renamed).toBe(false)
  })

  it('shows a copy as an addition under the default setting, which detects renames only', async () => {
    const { t } = await diffRepo()
    await t.write('copy.txt', 'same\n')
    await t.git(['add', 'copy.txt'])
    const files = await diffWorkingTree(t.repo, 'staged')
    expect(files.map((entry) => [entry.path, entry.status])).toEqual([['copy.txt', 'added']])
    expect(rows(file(files, 'copy.txt').hunks[0])).toEqual([['insert', null, 1, 'same']])
  })

  it('leaves rename detection to diff.renames, as the status does', async () => {
    const { t } = await diffRepo()
    await t.git(['mv', 'old name.txt', 'new name.txt'])
    // A file is modified, and a near copy of its old content is added next to it.
    await t.write('keep.txt', 'SAME\n')
    await t.write('copy.txt', 'same\n')
    await t.git(['add', '-A'])
    const statuses = async () => (await diffWorkingTree(t.repo, 'staged')).map((entry) => [entry.path, entry.status, entry.oldPath])
    const kinds = async () => (await getStatus(t.repo)).files.map((entry) => entry.kind)

    // The default detects renames, and renames only.
    expect(await statuses()).toEqual([
      ['copy.txt', 'added', 'copy.txt'],
      ['keep.txt', 'modified', 'keep.txt'],
      ['new name.txt', 'renamed', 'old name.txt'],
    ])
    expect(await kinds()).toEqual(['added', 'modified', 'renamed'])

    // Switched off, the rename is an addition and a deletion, in the status too.
    await t.git(['config', 'diff.renames', 'false'])
    expect(await statuses()).toEqual([
      ['copy.txt', 'added', 'copy.txt'],
      ['keep.txt', 'modified', 'keep.txt'],
      ['new name.txt', 'added', 'new name.txt'],
      ['old name.txt', 'deleted', 'old name.txt'],
    ])
    expect(await kinds()).toEqual(['added', 'modified', 'added', 'deleted'])

    // With copies detected, the added file is reported as copied from the modified one.
    await t.git(['config', 'diff.renames', 'copies'])
    const files = await diffWorkingTree(t.repo, 'staged')
    expect(files.map((entry) => [entry.path, entry.status, entry.oldPath])).toEqual([
      ['copy.txt', 'copied', 'keep.txt'],
      ['keep.txt', 'modified', 'keep.txt'],
      ['new name.txt', 'renamed', 'old name.txt'],
    ])
    // Identical content makes for a copy without an `index` line, as with a rename.
    expect(file(files, 'copy.txt')).toMatchObject({ similarity: 100, binary: false, hunks: [] })
    expect('oldSha' in file(files, 'copy.txt')).toBe(false)
    expect(await kinds()).toEqual(['copied', 'modified', 'renamed'])
  })

  it('shows the modes of a rename that also changes permissions', async () => {
    const { t, base } = await diffRepo()
    await t.git(['mv', 'old name.txt', 'renamed.txt'])
    await fs.chmod(path.join(t.dir, 'renamed.txt'), 0o755)
    await t.git(['add', '-A'])
    expect(await diffWorkingTree(t.repo, 'staged')).toMatchObject([
      { path: 'renamed.txt', oldPath: 'old name.txt', status: 'renamed', similarity: 100, oldMode: '100644', newMode: '100755', hunks: [] },
    ])
    expect(base).toMatch(/^[0-9a-f]{40}$/)
  })

  it('describes binary files without hunks', async () => {
    const { t, base } = await diffRepo()
    await t.write('img.png', '\u0089PNG\r\n\u001a\n\u0000\u0002other image')
    await t.write('logo.svg', '<svg>changed</svg>\n')

    const files = await diffWorkingTree(t.repo, 'unstaged')
    expect(file(files, 'img.png')).toEqual({
      path: 'img.png',
      oldPath: 'img.png',
      status: 'modified',
      binary: true,
      oldMode: '100644',
      newMode: '100644',
      oldSha: await blob(t, `${base}:img.png`),
      newSha: await blob(t, 'img.png'),
      additions: 0,
      deletions: 0,
      hunks: [],
      isImage: true,
      truncated: false,
    })
    // SVG is text, not an image.
    expect(file(files, 'logo.svg')).toMatchObject({ binary: false, isImage: false, additions: 1, deletions: 1 })
  })

  it('recognises images by extension whatever the case', async () => {
    const t = await createTempRepo()
    for (const name of ['a.PNG', 'b.jpeg', 'c.tiff', 'd.webp', 'e.avif', 'f.ico', 'g.bmp', 'h.gif', 'text.svg', 'image.png.txt', 'png']) {
      await t.write(name, 'x\n')
    }
    await t.commit('base')
    for (const name of ['a.PNG', 'b.jpeg', 'c.tiff', 'd.webp', 'e.avif', 'f.ico', 'g.bmp', 'h.gif', 'text.svg', 'image.png.txt', 'png']) {
      await t.write(name, 'y\n')
    }
    const images = (await diffWorkingTree(t.repo, 'unstaged')).filter((entry) => entry.isImage).map((entry) => entry.path)
    expect(images).toEqual(['a.PNG', 'b.jpeg', 'c.tiff', 'd.webp', 'e.avif', 'f.ico', 'g.bmp', 'h.gif'])
  })

  it('shows everything against HEAD with `worktree`, staged or not', async () => {
    const { t } = await diffRepo()
    await t.write('new.txt', 'new\n')
    await t.git(['add', 'new.txt'])
    await t.write('mod.txt', 'l1\nl2\nl3 CHANGED\nl4\nl5\nl6\nl7\nl8\n')
    await t.git(['add', 'mod.txt'])
    await t.write('mod.txt', 'l1\nl2\nl3 CHANGED TWICE\nl4\nl5\nl6\nl7\nl8\n')

    // Unstaged: only the second edit. Staged: the first. Worktree: both edits as one.
    expect((await diffWorkingTree(t.repo, 'unstaged')).map((entry) => entry.path)).toEqual(['mod.txt'])
    expect(rows(file(await diffWorkingTree(t.repo, 'unstaged'), 'mod.txt').hunks[0])).toEqual([
      ['context', 1, 1, 'l1'],
      ['context', 2, 2, 'l2'],
      ['delete', 3, null, 'l3 CHANGED'],
      ['insert', null, 3, 'l3 CHANGED TWICE'],
      ['context', 4, 4, 'l4'],
      ['context', 5, 5, 'l5'],
      ['context', 6, 6, 'l6'],
    ])
    expect(rows(file(await diffWorkingTree(t.repo, 'staged'), 'mod.txt').hunks[0])).toEqual([
      ['context', 1, 1, 'l1'],
      ['context', 2, 2, 'l2'],
      ['delete', 3, null, 'l3'],
      ['insert', null, 3, 'l3 CHANGED'],
      ['context', 4, 4, 'l4'],
      ['context', 5, 5, 'l5'],
      ['context', 6, 6, 'l6'],
    ])
    const worktree = await diffWorkingTree(t.repo, 'worktree')
    expect(worktree.map((entry) => entry.path)).toEqual(['mod.txt', 'new.txt'])
    expect(rows(file(worktree, 'mod.txt').hunks[0])).toEqual([
      ['context', 1, 1, 'l1'],
      ['context', 2, 2, 'l2'],
      ['delete', 3, null, 'l3'],
      ['insert', null, 3, 'l3 CHANGED TWICE'],
      ['context', 4, 4, 'l4'],
      ['context', 5, 5, 'l5'],
      ['context', 6, 6, 'l6'],
    ])
    expect(file(worktree, 'new.txt').status).toBe('added')
  })

  it('works on an unborn branch', async () => {
    const t = await createTempRepo()
    await t.write('a.txt', 'a\n')
    await t.git(['add', 'a.txt'])
    await t.write('a.txt', 'a\nmore\n')

    expect(await diffWorkingTree(t.repo, 'staged')).toMatchObject([{ path: 'a.txt', status: 'added', hunks: [{ lines: [{ text: 'a' }] }] }])
    expect(await diffWorkingTree(t.repo, 'unstaged')).toMatchObject([{ path: 'a.txt', status: 'modified', additions: 1, deletions: 0 }])
    // Nothing is committed, so every tracked file counts as added, with what the working tree holds.
    const worktree = await diffWorkingTree(t.repo, 'worktree')
    expect(worktree).toMatchObject([{ path: 'a.txt', status: 'added', hunks: [{ lines: [{ text: 'a' }, { text: 'more' }] }] }])
    expect(await diffWorkingTree(t.repo, 'worktree', { path: 'other.txt' })).toEqual([])
  })

  it('limits the diff of a file to maxBytes and says so', async () => {
    const t = await createTempRepo()
    await t.write('big.txt', Array.from({ length: 40 }, (_, index) => `line ${index}\n`).join(''))
    await t.commit('base')
    await t.write('big.txt', Array.from({ length: 40 }, (_, index) => `LINE ${index}\n`).join(''))

    const whole = file(await diffWorkingTree(t.repo, 'unstaged'), 'big.txt')
    expect(whole).toMatchObject({ additions: 40, deletions: 40, truncated: false })
    expect(whole.hunks[0].lines).toHaveLength(80)

    const cut = file(await diffWorkingTree(t.repo, 'unstaged', { maxBytes: 50 }), 'big.txt')
    expect(cut.truncated).toBe(true)
    expect(cut.hunks).toHaveLength(1)
    // Whole lines are kept until the limit is passed.
    expect(cut.hunks[0].lines.length).toBeGreaterThan(0)
    expect(cut.hunks[0].lines.length).toBeLessThan(80)
    expect(cut.additions + cut.deletions).toBe(cut.hunks[0].lines.length)
    // The next file is still read in full.
    await t.write('small.txt', 'x\n')
    await t.git(['add', 'small.txt'])
    await t.write('small.txt', 'y\n')
    const files = await diffWorkingTree(t.repo, 'worktree', { maxBytes: 50 })
    expect(file(files, 'small.txt')).toMatchObject({ status: 'added', truncated: false, additions: 1, deletions: 0 })
    expect(file(files, 'big.txt').truncated).toBe(true)
  })

  describe('paths', () => {
    it('reads paths with spaces and unicode from the `---` and `+++` lines', async () => {
      const { t } = await diffRepo()
      await t.write('dir with space/ünï file.txt', 'one\nTWO\n')
      const files = await diffWorkingTree(t.repo, 'unstaged')
      expect(files.map((entry) => entry.path)).toEqual(['dir with space/ünï file.txt'])
      expect(file(files, 'dir with space/ünï file.txt')).toMatchObject({
        oldPath: 'dir with space/ünï file.txt',
        status: 'modified',
        oldMode: '100644',
        newMode: '100644',
        additions: 1,
        deletions: 1,
      })
      expect(rows(file(files, 'dir with space/ünï file.txt').hunks[0])).toEqual([
        ['context', 1, 1, 'one'],
        ['delete', 2, null, 'two'],
        ['insert', null, 2, 'TWO'],
      ])
    })

    it('unquotes names with a tab, a quote or a backslash', async () => {
      const t = await createTempRepo()
      const names = ['tab\there.txt', 'quote"here.txt', 'back\\slash.txt', 'ünï "na me"\t.txt']
      for (const name of names) await t.write(name, 'a\n')
      await t.commit('base')
      for (const name of names) await t.write(name, 'b\n')

      const files = await diffWorkingTree(t.repo, 'unstaged')
      expect(files.map((entry) => entry.path)).toEqual([...names].sort())
      for (const name of names) {
        expect(file(files, name), name).toMatchObject({ oldPath: name, status: 'modified', oldMode: '100644', newMode: '100644' })
        expect(rows(file(files, name).hunks[0])).toEqual([
          ['delete', 1, null, 'a'],
          ['insert', null, 1, 'b'],
        ])
      }
    })

    it('finds the path of a permission change whose name has a space', async () => {
      const t = await createTempRepo()
      await t.write('dir with space/my file.txt', 'a\n')
      await t.commit('base')
      await fs.chmod(path.join(t.dir, 'dir with space/my file.txt'), 0o755)
      await t.git(['add', '-A'])
      expect(await diffWorkingTree(t.repo, 'staged')).toMatchObject([{ path: 'dir with space/my file.txt', oldMode: '100644', newMode: '100755', hunks: [] }])
    })

    it('restricts the diff to a path or to several', async () => {
      const { t } = await diffRepo()
      await t.write('mod.txt', 'changed\n')
      await t.write('keep.txt', 'changed\n')
      await t.write('dir with space/ünï file.txt', 'changed\n')

      expect((await diffWorkingTree(t.repo, 'unstaged', { path: 'keep.txt' })).map((entry) => entry.path)).toEqual(['keep.txt'])
      expect((await diffWorkingTree(t.repo, 'unstaged', { paths: ['keep.txt'] })).map((entry) => entry.path)).toEqual(['keep.txt'])
      expect((await diffWorkingTree(t.repo, 'unstaged', { paths: ['keep.txt', 'mod.txt'] })).map((entry) => entry.path)).toEqual(['keep.txt', 'mod.txt'])
      // A directory holds everything below it.
      expect((await diffWorkingTree(t.repo, 'unstaged', { paths: ['dir with space'] })).map((entry) => entry.path)).toEqual(['dir with space/ünï file.txt'])
      expect(await diffWorkingTree(t.repo, 'unstaged', { path: 'dir with space/ünï file.txt' })).toHaveLength(1)
      expect(await diffWorkingTree(t.repo, 'unstaged', { path: 'no such file.txt' })).toEqual([])
    })

    it('matches a path with glob characters exactly', async () => {
      const t = await createTempRepo()
      await t.write('a.txt', 'x\n')
      await t.write('a[b].txt', 'x\n')
      await t.write(':colon.txt', 'x\n')
      await t.commit('base')
      for (const name of ['a.txt', 'a[b].txt', ':colon.txt']) await t.write(name, 'y\n')

      expect((await diffWorkingTree(t.repo, 'unstaged', { path: 'a[b].txt' })).map((entry) => entry.path)).toEqual(['a[b].txt'])
      // A glob matches nothing: the characters are taken as they are.
      expect(await diffWorkingTree(t.repo, 'unstaged', { paths: ['a[ab].txt'] })).toEqual([])
      expect((await diffWorkingTree(t.repo, 'unstaged', { path: ':colon.txt' })).map((entry) => entry.path)).toEqual([':colon.txt'])
    })

    it('rejects with a GitError outside a repository', async () => {
      const t = await createTempRepo({ init: false })
      const dir = path.join(t.dir, '.git')
      const outside = new Repo({ rootDir: t.dir, gitDir: dir, commonDir: dir, isBare: false, isLinkedWorktree: false, env: t.env })
      await expect(diffWorkingTree(outside, 'unstaged')).rejects.toBeInstanceOf(GitError)
    })
  })

  describe('type changes', () => {
    /** A committed symlink `link.txt` to `target.txt`. */
    async function symlinkRepo() {
      const t = await createTempRepo()
      await t.write('target.txt', 'content\n')
      await fs.symlink('target.txt', path.join(t.dir, 'link.txt'))
      await t.commit('base')
      return t
    }

    it.skipIf(process.platform === 'win32')('joins a symlink becoming a file into one type change', async () => {
      const t = await symlinkRepo()
      await t.remove('link.txt')
      await t.write('link.txt', 'now a regular file\n')
      await t.git(['add', '-A'])

      const files = await diffWorkingTree(t.repo, 'staged')
      expect(files).toHaveLength(1)
      expect(files[0]).toMatchObject({
        path: 'link.txt',
        oldPath: 'link.txt',
        status: 'typechange',
        binary: false,
        oldMode: '120000',
        newMode: '100644',
        additions: 1,
        deletions: 1,
        isImage: false,
      })
      // Git shows the old link target as removed and the file as added.
      expect(files[0].hunks.map(rows)).toEqual([
        [['delete', 1, null, 'target.txt']],
        [['insert', null, 1, 'now a regular file']],
      ])
      expect(files[0].hunks[0].lines[0].noNewline).toBe(true)
    })

    it.skipIf(process.platform === 'win32')('joins a file becoming a symlink into one type change', async () => {
      const t = await symlinkRepo()
      await t.remove('target.txt')
      await fs.symlink('link.txt', path.join(t.dir, 'target.txt'))
      await t.git(['add', '-A'])

      const files = await diffWorkingTree(t.repo, 'staged')
      expect(files.map((entry) => [entry.path, entry.status])).toEqual([['target.txt', 'typechange']])
      expect(files[0]).toMatchObject({ oldMode: '100644', newMode: '120000', additions: 1, deletions: 1 })
      expect(files[0].hunks.map(rows)).toEqual([
        [['delete', 1, null, 'content']],
        [['insert', null, 1, 'link.txt']],
      ])
    })

    it.skipIf(process.platform === 'win32')('shows a changed link target as a modification', async () => {
      const t = await symlinkRepo()
      await t.remove('link.txt')
      await fs.symlink('other.txt', path.join(t.dir, 'link.txt'))
      const [entry] = await diffWorkingTree(t.repo, 'unstaged')
      expect(entry).toMatchObject({ path: 'link.txt', status: 'modified', oldMode: '120000', newMode: '120000' })
      expect(entry.hunks.map(rows)).toEqual([[['delete', 1, null, 'target.txt'], ['insert', null, 1, 'other.txt']]])
      expect(entry.hunks[0].lines.map((line) => line.noNewline)).toEqual([true, true])
    })
  })

  describe('unmerged paths', () => {
    let shared: { t: TestRepo; base: string } | null = null

    beforeAll(async () => {
      const t = await createTempRepo({ autoCleanup: false })
      await t.write('conflict.txt', 'base\nline two\n')
      await t.write('theirs.txt', 'base\n')
      const base = await t.commit('base')
      await t.git(['checkout', '-q', '-b', 'feature'])
      await t.write('conflict.txt', 'theirs\nline two\n')
      await t.write('theirs.txt', 'changed by them\n')
      await t.commit('theirs')
      await t.git(['checkout', '-q', 'main'])
      await t.write('conflict.txt', 'ours\nline two\n')
      await t.commit('ours')
      const merge = await t.repo.run(['merge', 'feature'], { allowFailure: true })
      expect(merge.exitCode).toBe(1)
      await t.write('untracked.txt', 'x\n')
      shared = { t, base }
    })

    afterAll(async () => {
      await shared?.t.cleanup()
      shared = null
    })

    /** A repository in a merge with a conflicted file, a cleanly merged file and an untracked one. */
    async function conflictedRepo() {
      return shared!
    }

    it('lists an unmerged path without hunks in the unstaged diff, which is a combined diff', async () => {
      const { t } = await conflictedRepo()
      const files = await diffWorkingTree(t.repo, 'unstaged')
      // The cleanly merged file matches the index, so only the conflict is left.
      expect(files.map((entry) => [entry.path, entry.status])).toEqual([['conflict.txt', 'unmerged']])
      expect(file(files, 'conflict.txt')).toEqual({
        path: 'conflict.txt',
        oldPath: 'conflict.txt',
        status: 'unmerged',
        binary: false,
        additions: 0,
        deletions: 0,
        hunks: [],
        isImage: false,
        truncated: false,
      })
    })

    it('lists an unmerged path without hunks in the staged diff', async () => {
      const { t } = await conflictedRepo()
      const files = await diffWorkingTree(t.repo, 'staged')
      expect(files.map((entry) => [entry.path, entry.status])).toEqual([
        ['conflict.txt', 'unmerged'],
        ['theirs.txt', 'modified'],
      ])
      expect(file(files, 'conflict.txt').hunks).toEqual([])
      expect(file(files, 'theirs.txt')).toMatchObject({ status: 'modified', additions: 1, deletions: 1 })
    })

    it('shows the conflict markers as ordinary text in the diff against HEAD', async () => {
      const { t } = await conflictedRepo()
      const files = await diffWorkingTree(t.repo, 'worktree')
      expect(files.map((entry) => entry.path)).toEqual(['conflict.txt', 'theirs.txt'])
      const conflict = file(files, 'conflict.txt')
      expect(conflict.status).toBe('modified')
      expect(conflict.hunks[0].lines.map((line) => line.text)).toEqual(['<<<<<<< HEAD', 'ours', '=======', 'theirs', '>>>>>>> feature', 'line two'])
      expect(conflict.hunks[0].lines.map((line) => line.type)).toEqual(['insert', 'context', 'insert', 'insert', 'insert', 'context'])
    })
  })
})

describe('diffCommit', () => {
  let historyTemplate: RepoTemplate<{ first: string; second: string }> | null = null
  let mergedShared: { t: TestRepo; merge: string } | null = null

  beforeAll(async () => {
    historyTemplate = await createRepoTemplate(async (t) => {
      await t.write('a.txt', 'one\n')
      await t.write('gone.txt', 'gone\n')
      const first = await t.commit('first', '2024-01-01 10:00:00 +0000')
      await t.write('a.txt', 'one\ntwo\n')
      await t.remove('gone.txt')
      await t.write('b.txt', 'b\n')
      const second = await t.commit('second', '2024-01-02 10:00:00 +0000')
      await t.git(['tag', '-a', 'v1', '-m', 'v1', second])
      return { first, second }
    })
    const mRepo = await historyTemplate.clone(false)
    await mRepo.git(['checkout', '-q', '-b', 'feature', historyTemplate.data.first])
    await mRepo.write('feature.txt', 'feature\n')
    await mRepo.commit('feature work', '2024-01-03 10:00:00 +0000')
    await mRepo.git(['checkout', '-q', 'main'])
    await mRepo.git(['merge', '--no-ff', '-q', 'feature', '-m', 'merge'])
    mergedShared = { t: mRepo, merge: (await mRepo.git(['rev-parse', 'HEAD'])).trim() }
  })

  afterAll(async () => {
    await Promise.all([historyTemplate?.cleanup(), mergedShared?.t.cleanup()])
    historyTemplate = null
    mergedShared = null
  })

  /** `first` adds two files; `second` changes one, deletes one and adds one. */
  async function history() {
    return { t: historyTemplate!.template, ...historyTemplate!.data }
  }

  it('shows the first commit as adding every file', async () => {
    const { t, first } = await history()
    const files = await diffCommit(t.repo, first)
    expect(files.map((entry) => [entry.path, entry.status])).toEqual([
      ['a.txt', 'added'],
      ['gone.txt', 'added'],
    ])
    expect(files[0]).toEqual({
      path: 'a.txt',
      oldPath: 'a.txt',
      status: 'added',
      binary: false,
      newMode: '100644',
      newSha: await blob(t, `${first}:a.txt`),
      additions: 1,
      deletions: 0,
      hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 1, lines: [{ type: 'insert', oldLineNumber: null, newLineNumber: 1, text: 'one', noNewline: false }] }],
      isImage: false,
      truncated: false,
    })
  })

  it('shows what a commit changed', async () => {
    const { t, second } = await history()
    const files = await diffCommit(t.repo, second)
    expect(files.map((entry) => [entry.path, entry.status, entry.additions, entry.deletions])).toEqual([
      ['a.txt', 'modified', 1, 0],
      ['b.txt', 'added', 1, 0],
      ['gone.txt', 'deleted', 0, 1],
    ])
    expect(rows(file(files, 'a.txt').hunks[0])).toEqual([
      ['context', 1, 1, 'one'],
      ['insert', null, 2, 'two'],
    ])
  })

  it('accepts a ref, a tag and an abbreviated sha for the commit', async () => {
    const { t, first, second } = await history()
    const paths = (await diffCommit(t.repo, second)).map((entry) => entry.path)
    expect(paths).toEqual(['a.txt', 'b.txt', 'gone.txt'])
    expect((await diffCommit(t.repo, 'main')).map((entry) => entry.path)).toEqual(paths)
    expect((await diffCommit(t.repo, 'v1')).map((entry) => entry.path)).toEqual(paths)
    expect((await diffCommit(t.repo, second.slice(0, 7))).map((entry) => entry.path)).toEqual(paths)
    expect((await diffCommit(t.repo, 'HEAD~1')).map((entry) => entry.path)).toEqual(['a.txt', 'gone.txt'])
    expect((await diffCommit(t.repo, first.slice(0, 7))).map((entry) => entry.path)).toEqual(['a.txt', 'gone.txt'])
  })

  /** `main` merges `feature`, which branched off the first commit: a merge with two parents. */
  async function merged() {
    return mergedShared!
  }

  it('diffs a merge against its first parent by default', async () => {
    const { t, merge } = await merged()
    expect((await diffCommit(t.repo, merge)).map((entry) => [entry.path, entry.status])).toEqual([['feature.txt', 'added']])
    expect((await diffCommit(t.repo, merge, { parent: 0 })).map((entry) => entry.path)).toEqual(['feature.txt'])
  })

  it('diffs a merge against the parent chosen', async () => {
    const { t, merge } = await merged()
    // Seen from the feature branch, the merge brings everything main did since they forked.
    const files = await diffCommit(t.repo, merge, { parent: 1 })
    expect(files.map((entry) => [entry.path, entry.status, entry.additions, entry.deletions])).toEqual([
      ['a.txt', 'modified', 1, 0],
      ['b.txt', 'added', 1, 0],
      ['gone.txt', 'deleted', 0, 1],
    ])
  })

  it('rejects a parent the commit does not have', async () => {
    const { t, merge } = await merged()
    await expect(diffCommit(t.repo, merge, { parent: 2 })).rejects.toThrow(/no parent 2/)
    await expect(diffCommit(t.repo, merge, { parent: -1 })).rejects.toThrow(/no parent -1/)
    // A commit with a single parent has no second one.
    await expect(diffCommit(t.repo, 'HEAD^', { parent: 1 })).rejects.toThrow(/no parent 1/)
  })

  it('restricts the diff to paths', async () => {
    const { t, second } = await history()
    expect((await diffCommit(t.repo, second, { paths: ['a.txt', 'b.txt'] })).map((entry) => entry.path)).toEqual(['a.txt', 'b.txt'])
    expect((await diffCommit(t.repo, second, { path: 'gone.txt' })).map((entry) => entry.path)).toEqual(['gone.txt'])
    expect(await diffCommit(t.repo, second, { path: 'nope.txt' })).toEqual([])
  })

  it('rejects a revision that does not resolve', async () => {
    const { t } = await history()
    await expect(diffCommit(t.repo, 'f'.repeat(40))).rejects.toBeInstanceOf(GitError)
    await expect(diffCommit(t.repo, 'no such commit')).rejects.toBeInstanceOf(GitError)
  })
})

describe('diffAgainstWorkingTree', () => {
  it('shows every change since a commit, committed since or not', async () => {
    const t = await createTempRepo()
    await t.write('a.txt', 'one\n')
    const first = await t.commit('first', '2024-01-01 10:00:00 +0000')
    await t.write('b.txt', 'b\n')
    await t.commit('second', '2024-01-02 10:00:00 +0000')
    await t.write('a.txt', 'one\ntwo\n')
    await t.write('untracked.txt', 'new\n')
    expect((await diffAgainstWorkingTree(t.repo, first)).map((entry) => [entry.path, entry.status])).toEqual([
      ['a.txt', 'modified'],
      ['b.txt', 'added'],
    ])
    expect((await diffAgainstWorkingTree(t.repo, 'HEAD')).map((entry) => entry.path)).toEqual(['a.txt'])
  })

  it('refuses what is not a commit, an option included', async () => {
    const t = await createTempRepo()
    await t.write('a.txt', 'one\n')
    await t.commit('first')
    await expect(diffAgainstWorkingTree(t.repo, '--output=/tmp/x')).rejects.toThrow(GitError)
  })
})

describe('diffBetween', () => {
  let historyTemplate: RepoTemplate<{ first: string; second: string }> | null = null

  beforeAll(async () => {
    historyTemplate = await createRepoTemplate(async (t) => {
      await t.write('a.txt', 'one\n')
      await t.write('gone.txt', 'gone\n')
      const first = await t.commit('first', '2024-01-01 10:00:00 +0000')
      await t.write('a.txt', 'one\ntwo\n')
      await t.remove('gone.txt')
      await t.write('b.txt', 'b\n')
      const second = await t.commit('second', '2024-01-02 10:00:00 +0000')
      return { first, second }
    })
  })

  afterAll(async () => {
    await historyTemplate?.cleanup()
    historyTemplate = null
  })

  /** `second` changes `a.txt`, adds `b.txt` and deletes `gone.txt` on top of `first`. */
  async function history() {
    return { t: historyTemplate!.template, ...historyTemplate!.data }
  }

  it('shows the changes from one revision to another', async () => {
    const { t, first, second } = await history()
    expect((await diffBetween(t.repo, first, second)).map((entry) => [entry.path, entry.status])).toEqual([
      ['a.txt', 'modified'],
      ['b.txt', 'added'],
      ['gone.txt', 'deleted'],
    ])
    // Ref names and abbreviations work as well as shas.
    const paths = ['a.txt', 'b.txt', 'gone.txt']
    expect((await diffBetween(t.repo, 'main~1', 'main')).map((entry) => entry.path)).toEqual(paths)
    expect((await diffBetween(t.repo, first.slice(0, 8), second.slice(0, 8))).map((entry) => entry.path)).toEqual(paths)
  })

  it('shows the changes the other way round when the revisions are swapped', async () => {
    const { t, first, second } = await history()
    expect((await diffBetween(t.repo, second, first)).map((entry) => [entry.path, entry.status, entry.additions, entry.deletions])).toEqual([
      ['a.txt', 'modified', 0, 1],
      ['b.txt', 'deleted', 0, 1],
      ['gone.txt', 'added', 1, 0],
    ])
  })

  it('returns nothing for equal revisions', async () => {
    const { t, second } = await history()
    expect(await diffBetween(t.repo, second, second)).toEqual([])
    expect(await diffBetween(t.repo, 'main', 'HEAD')).toEqual([])
  })

  it('is not confused by a file named like a revision', async () => {
    const t = await historyTemplate!.clone()
    await t.write('main', 'a file\n')
    const added = await t.commit('add a file called main')
    const before = (await t.git(['rev-parse', 'HEAD~1'])).trim()
    expect((await diffBetween(t.repo, 'main~1', 'main')).map((entry) => [entry.path, entry.status])).toEqual([['main', 'added']])
    expect((await diffBetween(t.repo, before, added)).map((entry) => entry.path)).toEqual(['main'])
  })

  it('shows what a stash changed on top of its base', async () => {
    const t = await createTempRepo()
    await t.write('a.txt', 'a\n')
    const base = await t.commit('base')
    await t.write('a.txt', 'a\nb\n')
    await t.git(['stash', 'push', '-q'])
    const stash = (await t.git(['rev-parse', 'refs/stash'])).trim()

    const files = await diffBetween(t.repo, base, stash)
    expect(files).toHaveLength(1)
    expect(files[0]).toMatchObject({ path: 'a.txt', status: 'modified', additions: 1, deletions: 0 })
    expect(rows(files[0].hunks[0])).toEqual([
      ['context', 1, 1, 'a'],
      ['insert', null, 2, 'b'],
    ])
  })

  it('honours the filters', async () => {
    const { t, first, second } = await history()
    expect((await diffBetween(t.repo, first, second, { path: 'a.txt' })).map((entry) => entry.path)).toEqual(['a.txt'])
    expect((await diffBetween(t.repo, first, second, { paths: ['gone.txt'] })).map((entry) => entry.path)).toEqual(['gone.txt'])
    // Without context only the changed line is left.
    expect(rows(file(await diffBetween(t.repo, first, second, { path: 'a.txt', contextLines: 0 }), 'a.txt').hunks[0])).toEqual([['insert', null, 2, 'two']])
    expect(file(await diffBetween(t.repo, first, second, { path: 'a.txt', maxBytes: 1 }), 'a.txt')).toMatchObject({ truncated: true, hunks: [{ lines: [] }] })
  })

  it('rejects a revision that does not resolve', async () => {
    const { t, second } = await history()
    await expect(diffBetween(t.repo, 'nope', second)).rejects.toBeInstanceOf(GitError)
    await expect(diffBetween(t.repo, second, 'nope')).rejects.toBeInstanceOf(GitError)
  })

  it('rejects a revision that looks like an option instead of applying it', async () => {
    const { t, second } = await history()
    // Applied as an option, this would write the diff to a file.
    await expect(diffBetween(t.repo, '--output=opengit-output', second)).rejects.toBeInstanceOf(GitError)
    await expect(diffBetween(t.repo, second, '--stat')).rejects.toBeInstanceOf(GitError)
    expect(await t.exists('opengit-output')).toBe(false)
  })
})

describe('diffUntracked', () => {
  it('shows an untracked file as an addition, line by line', async () => {
    const t = await createTempRepo()
    await t.write('new.txt', 'first\nsecond\n')
    expect(await diffUntracked(t.repo, 'new.txt')).toEqual([
      {
        path: 'new.txt',
        oldPath: 'new.txt',
        status: 'added',
        binary: false,
        newMode: '100644',
        newSha: await blob(t, 'new.txt'),
        additions: 2,
        deletions: 0,
        hunks: [
          {
            oldStart: 0,
            oldLines: 0,
            newStart: 1,
            newLines: 2,
            lines: [
              { type: 'insert', oldLineNumber: null, newLineNumber: 1, text: 'first', noNewline: false },
              { type: 'insert', oldLineNumber: null, newLineNumber: 2, text: 'second', noNewline: false },
            ],
          },
        ],
        isImage: false,
        truncated: false,
      },
    ])
  })

  it('gives the mode the file would be added with', async () => {
    const t = await createTempRepo()
    await t.write('run.sh', '#!/bin/sh\n')
    await fs.chmod(path.join(t.dir, 'run.sh'), 0o755)
    await fs.symlink('new.txt', path.join(t.dir, 'link.txt'))

    expect((await diffUntracked(t.repo, 'run.sh'))[0]).toMatchObject({ status: 'added', newMode: '100755' })
    // A symbolic link is stored as its target, which has no final newline.
    const link = (await diffUntracked(t.repo, 'link.txt'))[0]
    expect(link).toMatchObject({ status: 'added', newMode: '120000' })
    expect(rows(link.hunks[0])).toEqual([['insert', null, 1, 'new.txt']])
    expect(link.hunks[0].lines[0].noNewline).toBe(true)
  })

  it('marks a binary file, and one that is an image', async () => {
    const t = await createTempRepo()
    await t.write('data.bin', 'a\u0000b\u0000c')
    await t.write('img.png', '\u0089PNG\r\n\u001a\n\u0000\u0001image')
    expect(await diffUntracked(t.repo, 'data.bin')).toEqual([
      {
        path: 'data.bin',
        oldPath: 'data.bin',
        status: 'added',
        binary: true,
        newMode: '100644',
        newSha: await blob(t, 'data.bin'),
        additions: 0,
        deletions: 0,
        hunks: [],
        isImage: false,
        truncated: false,
      },
    ])
    expect(await diffUntracked(t.repo, 'img.png')).toMatchObject([{ binary: true, isImage: true }])
  })

  it('is an addition without lines for an empty file', async () => {
    const t = await createTempRepo()
    await t.write('empty.txt', '')
    expect(await diffUntracked(t.repo, 'empty.txt')).toMatchObject([{ path: 'empty.txt', status: 'added', newMode: '100644', hunks: [] }])
  })

  it('returns the path as given, whatever the file is called', async () => {
    const t = await createTempRepo()
    await t.write('dir/deep file.txt', 'nested\n')
    await t.write('ünï.txt', 'café\n')
    await t.write('-dash.txt', 'dash\n')
    for (const name of ['dir/deep file.txt', 'ünï.txt', '-dash.txt']) {
      expect((await diffUntracked(t.repo, name)).map((entry) => [entry.path, entry.oldPath])).toEqual([[name, name]])
    }
  })

  it('returns nothing for a path that is not a file', async () => {
    const t = await createTempRepo()
    await t.mkdir('dir')
    expect(await diffUntracked(t.repo, 'dir')).toEqual([])
    // Deleted since it was listed.
    expect(await diffUntracked(t.repo, 'gone.txt')).toEqual([])
  })

  it('shows the text the file would be added with, so its line endings follow the repository', async () => {
    const t = await createTempRepo()
    await t.write('crlf.txt', 'a\r\nb\r\n')
    const texts = async () => rows((await diffUntracked(t.repo, 'crlf.txt'))[0].hunks[0]).map((row) => row[3])
    expect(await texts()).toEqual(['a\r', 'b\r'])
    await t.git(['config', 'core.autocrlf', 'input'])
    expect(await texts()).toEqual(['a', 'b'])
  })

  it('stops reading at maxBytes', async () => {
    const t = await createTempRepo()
    await t.write('big.txt', 'line\n'.repeat(1000))
    const [file] = await diffUntracked(t.repo, 'big.txt', { maxBytes: 200 })
    expect(file.truncated).toBe(true)
    expect(file.hunks[0].lines.length).toBeGreaterThan(0)
    expect(file.hunks[0].lines.length).toBeLessThan(1000)
  })
})

describe('getFileContent', () => {
  let contentShared: { t: TestRepo; sha: string; text: string } | null = null

  beforeAll(async () => {
    const t = await createTempRepo({ autoCleanup: false })
    const text = 'héllo wörld\nsecond line\n'
    await t.write('text.txt', text)
    await t.write('empty.txt', '')
    await t.write('bin.dat', 'a\u0000bc\n')
    await t.write('crlf.txt', 'a\r\nb\r\n')
    await t.write('no newline.txt', 'end')
    // The emoji takes four bytes in UTF-8.
    await t.write('emoji.txt', 'a🎉b')
    const sha = await t.commit('files')
    await t.write('text.txt', 'changed since\n')
    contentShared = { t, sha, text }
  })

  afterAll(async () => {
    await contentShared?.t.cleanup()
    contentShared = null
  })

  /** A commit with a text file, an empty one, a binary one and ones with awkward line endings. */
  async function contentRepo() {
    return contentShared!
  }

  it('reads a file at a revision, whatever the working tree holds now', async () => {
    const { t, sha, text } = await contentRepo()
    expect(await getFileContent(t.repo, 'HEAD', 'text.txt')).toEqual({
      path: 'text.txt',
      content: text,
      binary: false,
      size: Buffer.byteLength(text),
      truncated: false,
    })
    for (const rev of [sha, sha.slice(0, 7), 'main', 'HEAD~0']) {
      expect(await getFileContent(t.repo, rev, 'text.txt'), rev).toMatchObject({ content: text })
    }
  })

  it('keeps line endings as they are', async () => {
    const { t } = await contentRepo()
    expect(await getFileContent(t.repo, 'HEAD', 'crlf.txt')).toMatchObject({ content: 'a\r\nb\r\n', size: 6 })
    expect(await getFileContent(t.repo, 'HEAD', 'no newline.txt')).toMatchObject({ content: 'end', size: 3 })
  })

  it('reads an empty file as empty, not binary', async () => {
    const { t } = await contentRepo()
    expect(await getFileContent(t.repo, 'HEAD', 'empty.txt')).toEqual({ path: 'empty.txt', content: '', binary: false, size: 0, truncated: false })
  })

  it('flags a file with a NUL byte as binary', async () => {
    const { t } = await contentRepo()
    expect(await getFileContent(t.repo, 'HEAD', 'bin.dat')).toEqual({ path: 'bin.dat', content: '', binary: true, size: 5, truncated: false })
  })

  it('cuts the content at maxBytes and still reports the full size', async () => {
    const { t } = await contentRepo()
    // é and ö take two bytes each; a cut through a character ends before it.
    const cases: [number, string][] = [
      [0, ''],
      [1, 'h'],
      [7, 'héllo '],
      [8, 'héllo w'],
      [9, 'héllo w'],
      [10, 'héllo wö'],
    ]
    for (const [maxBytes, content] of cases) {
      expect(await getFileContent(t.repo, 'HEAD', 'text.txt', { maxBytes }), String(maxBytes)).toEqual({
        path: 'text.txt',
        content,
        binary: false,
        size: Buffer.byteLength('héllo wörld\nsecond line\n'),
        truncated: true,
      })
    }
    expect(await getFileContent(t.repo, 'HEAD', 'text.txt', { maxBytes: 1000 })).toMatchObject({ truncated: false })
    // A cut through a four-byte character leaves the whole character out.
    for (const [maxBytes, content] of [
      [2, 'a'],
      [4, 'a'],
      [5, 'a🎉'],
      [6, 'a🎉b'],
    ] as [number, string][]) {
      expect(await getFileContent(t.repo, 'HEAD', 'emoji.txt', { maxBytes }), String(maxBytes)).toMatchObject({ content, size: 6 })
    }
    expect(await getFileContent(t.repo, 'HEAD', 'bin.dat', { maxBytes: 1 })).toMatchObject({ binary: false, content: 'a', size: 5, truncated: true })
    expect(await getFileContent(t.repo, 'HEAD', 'bin.dat', { maxBytes: 2 })).toMatchObject({ binary: true, content: '', size: 5, truncated: true })
  })

  it('reads a path with spaces and unicode', async () => {
    const { t, base } = await diffRepo()
    const path = 'dir with space/ünï file.txt'
    expect(await getFileContent(t.repo, base, path)).toEqual({ path, content: 'one\ntwo\n', binary: false, size: 8, truncated: false })
    const text = async (blob: string) => Buffer.from((await readBlob(t.repo, blob))!.bytes).toString('utf8')
    expect(await text(`${base}:${path}`)).toBe('one\ntwo\n')
    expect(await text((await t.git(['rev-parse', `${base}:${path}`])).trim())).toBe('one\ntwo\n')
    // An empty path names the tree, which is no blob.
    expect(await getFileContent(t.repo, base, '')).toBeNull()
  })

  it('returns null when there is no such file at the revision', async () => {
    const { t } = await contentRepo()
    expect(await getFileContent(t.repo, 'HEAD', 'nope.txt')).toBeNull()
    expect(await getFileContent(t.repo, 'nope', 'text.txt')).toBeNull()
    expect(await getFileContent(t.repo, '', 'text.txt')).toBeNull()
    // A directory is not a file.
    expect(await getFileContent(t.repo, 'HEAD', '.')).toBeNull()
  })
})

describe('readBlob', () => {
  let blobShared: TestRepo | null = null

  beforeAll(async () => {
    const t = await createTempRepo({ autoCleanup: false })
    await t.write('text.txt', 'héllo\n')
    await fs.writeFile(path.join(t.dir, 'bin.dat'), Buffer.from([0, 1, 2, 0xff, 0x0a]))
    await t.write('empty.txt', '')
    await t.commit('blobs')
    blobShared = t
  })

  afterAll(async () => {
    await blobShared?.cleanup()
    blobShared = null
  })

  /** A commit with a text file and a binary one. */
  async function blobRepo() {
    return blobShared!
  }

  const bytes = (content: BlobContent) => Buffer.from(content.bytes)

  it('reads a blob by id or by revision and path', async () => {
    const t = await blobRepo()
    const id = (await t.git(['rev-parse', 'HEAD:bin.dat'])).trim()
    const expected = Buffer.from([0, 1, 2, 0xff, 0x0a])
    for (const blob of [id, id.toUpperCase(), 'HEAD:bin.dat']) {
      const content = (await readBlob(t.repo, blob))!
      expect(bytes(content).equals(expected), blob).toBe(true)
      expect(content).toMatchObject({ size: 5, truncated: false })
    }
    expect(bytes((await readBlob(t.repo, 'HEAD:text.txt'))!).toString('utf8')).toBe('héllo\n')
    expect(await readBlob(t.repo, 'HEAD:empty.txt')).toEqual({ size: 0, truncated: false, bytes: new Uint8Array() })
  })

  it('cuts the bytes at maxBytes and still reports the full size', async () => {
    const t = await blobRepo()
    const content = (await readBlob(t.repo, 'HEAD:bin.dat', { maxBytes: 3 }))!
    expect(content).toEqual({ size: 5, truncated: true, bytes: new Uint8Array([0, 1, 2]) })
    expect(await readBlob(t.repo, 'HEAD:bin.dat', { maxBytes: 5 })).toMatchObject({ truncated: false })
  })

  it('returns null for what is not a blob', async () => {
    const t = await blobRepo()
    expect(await readBlob(t.repo, 'f'.repeat(40))).toBeNull()
    expect(await readBlob(t.repo, 'not a blob')).toBeNull()
    expect(await readBlob(t.repo, '')).toBeNull()
    expect(await readBlob(t.repo, '-n')).toBeNull()
    // The commit and the root tree are no blobs.
    expect(await readBlob(t.repo, 'HEAD')).toBeNull()
    expect(await readBlob(t.repo, 'HEAD^{tree}')).toBeNull()
    expect(await readBlob(t.repo, 'HEAD:nope.txt')).toBeNull()
  })
})

describe('getBlobContent', () => {
  it('reads blob text by abbreviated oldSha from diffWorkingTree and by full SHA', async () => {
    const t = await createTempRepo()
    await t.write('sample.txt', 'line 1\nline 2\nline 3\n')
    await t.commit('initial')
    await t.write('sample.txt', 'line 1\nline 2 changed\nline 3\n')

    const diff = file(await diffWorkingTree(t.repo, 'unstaged'), 'sample.txt')
    expect(diff.oldSha).toBeTruthy()
    const fullSha = (await t.git(['rev-parse', 'HEAD:sample.txt'])).trim()

    expect(await getBlobContent(t.repo, diff.oldSha!)).toEqual({
      path: diff.oldSha,
      content: 'line 1\nline 2\nline 3\n',
      binary: false,
      size: Buffer.byteLength('line 1\nline 2\nline 3\n'),
      truncated: false,
    })
    expect(await getBlobContent(t.repo, fullSha)).toEqual({
      path: fullSha,
      content: 'line 1\nline 2\nline 3\n',
      binary: false,
      size: Buffer.byteLength('line 1\nline 2\nline 3\n'),
      truncated: false,
    })
  })

  it('detects binary blobs, honors maxBytes, and returns null for invalid blob ids', async () => {
    const t = await createTempRepo()
    await t.write('text.txt', 'héllo wörld\n')
    await fs.writeFile(path.join(t.dir, 'bin.dat'), Buffer.from([0, 1, 2, 0xff, 0x0a]))
    await t.commit('files')

    const textSha = (await t.git(['rev-parse', 'HEAD:text.txt'])).trim()
    const binSha = (await t.git(['rev-parse', 'HEAD:bin.dat'])).trim()

    expect(await getBlobContent(t.repo, binSha)).toEqual({
      path: binSha,
      content: '',
      binary: true,
      size: 5,
      truncated: false,
    })
    expect(await getBlobContent(t.repo, textSha, { maxBytes: 7 })).toEqual({
      path: textSha,
      content: 'héllo ',
      binary: false,
      size: Buffer.byteLength('héllo wörld\n'),
      truncated: true,
    })
    expect(await getBlobContent(t.repo, '')).toBeNull()
    expect(await getBlobContent(t.repo, 'f'.repeat(40))).toBeNull()
    expect(await getBlobContent(t.repo, '-n')).toBeNull()
  })
})

describe('blame', () => {
  let blameTemplate: RepoTemplate<{ first: string; second: string }> | null = null

  beforeAll(async () => {
    blameTemplate = await createRepoTemplate(async (t) => {
      await t.write('f.txt', 'line one\nline two\nline three\n')
      const first = await t.commit('first commit', '2024-01-01 10:00:00 +0000')
      await t.write('f.txt', 'line one\nline two changed\nline three\n')
      await t.repo.run(['add', '-A'])
      const february = '2024-02-02 10:00:00 +0000'
      await t.repo.run(['commit', '-q', '--author=Bob Author <bob@example.com>', '-m', 'second commit'], {
        env: { GIT_AUTHOR_DATE: february, GIT_COMMITTER_DATE: february },
      })
      const second = (await t.git(['rev-parse', 'HEAD'])).trim()
      await t.write('f.txt', 'line one\nline two changed\nline three edited\n')
      return { first, second }
    })
  })

  afterAll(async () => {
    await blameTemplate?.cleanup()
    blameTemplate = null
  })

  /** Three lines: the first commit wrote them all, a second one by another author changed the second, and the third is edited but not committed. */
  async function blameRepo() {
    return { t: blameTemplate!.template, ...blameTemplate!.data }
  }

  const ada = { name: 'Ada Author', email: 'ada@example.com' }
  const bob = { name: 'Bob Author', email: 'bob@example.com' }

  it('attributes each line to the commit and author that last wrote it', async () => {
    const t = await blameTemplate!.clone()
    const { first, second } = blameTemplate!.data
    // The uncommitted line has no sha, and the time is now.
    const uncommitted = { sha: NO_SHA, line: 3, author: { name: 'Not Committed Yet', email: 'not.committed.yet' }, authorDate: expect.any(Number), summary: expect.any(String), text: 'line three edited' }
    expect(await blame(t.repo, 'f.txt')).toEqual([
      { sha: first, line: 1, author: ada, authorDate: Date.UTC(2024, 0, 1, 10), summary: 'first commit', text: 'line one' },
      { sha: second, line: 2, author: bob, authorDate: Date.UTC(2024, 1, 2, 10), summary: 'second commit', text: 'line two changed' },
      uncommitted,
    ])
    // Committed, the line is attributed like any other.
    await t.repo.run(['add', '-A'])
    await t.repo.run(['commit', '-q', '-m', 'third commit'])
    const third = (await t.git(['rev-parse', 'HEAD'])).trim()
    expect((await blame(t.repo, 'f.txt'))[2]).toMatchObject({ sha: third, line: 3, author: ada, summary: 'third commit' })
  })

  it('blames a past revision', async () => {
    const { t, first, second } = await blameRepo()
    // The working tree edit does not exist at HEAD.
    expect((await blame(t.repo, 'f.txt', { rev: 'HEAD' })).map((line) => [line.sha, line.text])).toEqual([
      [first, 'line one'],
      [second, 'line two changed'],
      [first, 'line three'],
    ])
    expect((await blame(t.repo, 'f.txt', { rev: first })).map((line) => line.sha)).toEqual([first, first, first])
    expect(await blame(t.repo, 'f.txt', { rev: 'HEAD~1' })).toHaveLength(3)
  })

  it('stops at maxLines', async () => {
    const { t } = await blameRepo()
    expect((await blame(t.repo, 'f.txt', { maxLines: 2 })).map((line) => line.line)).toEqual([1, 2])
    expect(await blame(t.repo, 'f.txt', { maxLines: 0 })).toEqual([])
    expect(await blame(t.repo, 'f.txt', { maxLines: 100 })).toHaveLength(3)
  })

  it('reads a file with a unicode name, spaces in its text and CRLF line endings', async () => {
    const t = await createTempRepo()
    await t.write('ünï file.txt', '  indented ünï\ttext\r\nsecond\r\nlast')
    await t.commit('unicode')
    const lines = await blame(t.repo, 'ünï file.txt')
    expect(lines.map((line) => line.text)).toEqual(['  indented ünï\ttext\r', 'second\r', 'last'])
    expect(lines.map((line) => line.line)).toEqual([1, 2, 3])
  })

  it('rejects a path that is not tracked', async () => {
    const { t } = await blameRepo()
    await expect(blame(t.repo, 'nope.txt')).rejects.toBeInstanceOf(GitError)
    await expect(blame(t.repo, 'f.txt', { rev: 'nope' })).rejects.toBeInstanceOf(GitError)
  })

  it('rejects a revision that looks like an option instead of applying it', async () => {
    const { t, first } = await blameRepo()
    // Git would take these for options of its own.
    await expect(blame(t.repo, 'f.txt', { rev: '--show-stats' })).rejects.toBeInstanceOf(GitError)
    await expect(blame(t.repo, 'f.txt', { rev: '-L', maxLines: 1 })).rejects.toBeInstanceOf(GitError)
    expect((await blame(t.repo, 'f.txt', { rev: first })).map((line) => line.text)).toEqual(['line one', 'line two', 'line three'])
  })
})

describe('getFileHistory', () => {
  let renameShared: { t: TestRepo; commits: { created: string; edited: string; renamed: string; again: string; unrelated: string } } | null = null

  beforeAll(async () => {
    const t = await createTempRepo({ autoCleanup: false })
    await t.write('old.txt', 'one\n')
    const created = await t.commit('create', '2024-01-01 10:00:00 +0000')
    await t.write('old.txt', 'one\ntwo\n')
    const edited = await t.commit('edit', '2024-01-02 10:00:00 +0000')
    await t.git(['mv', 'old.txt', 'new.txt'])
    const renamed = await t.commit('rename', '2024-01-03 10:00:00 +0000')
    await t.write('new.txt', 'one\ntwo\nthree\n')
    const again = await t.commit('edit again', '2024-01-04 10:00:00 +0000')
    await t.write('unrelated.txt', 'x\n')
    const unrelated = await t.commit('unrelated', '2024-01-05 10:00:00 +0000')
    renameShared = { t, commits: { created, edited, renamed, again, unrelated } }
  })

  afterAll(async () => {
    await renameShared?.t.cleanup()
    renameShared = null
  })

  /** A file is created, edited, renamed and edited again; an unrelated commit follows. */
  async function renameRepo() {
    return renameShared!
  }

  const shas = (commits: { sha: string }[]) => commits.map((commit) => commit.sha)

  it('lists the commits of a file, most recent first, following its renames', async () => {
    const { t, commits } = await renameRepo()
    expect(shas(await getFileHistory(t.repo, 'new.txt'))).toEqual([commits.again, commits.renamed, commits.edited, commits.created])
    expect(shas(await getFileHistory(t.repo, 'unrelated.txt'))).toEqual([commits.unrelated])
  })

  it('starts at a revision and stops at a limit', async () => {
    const { t, commits } = await renameRepo()
    expect(shas(await getFileHistory(t.repo, 'new.txt', { rev: 'HEAD~2' }))).toEqual([commits.renamed, commits.edited, commits.created])
    expect(await getFileHistory(t.repo, 'new.txt', { rev: commits.edited })).toEqual([])
    expect(shas(await getFileHistory(t.repo, 'old.txt', { rev: commits.edited }))).toEqual([commits.edited, commits.created])
    expect(shas(await getFileHistory(t.repo, 'new.txt', { limit: 2 }))).toEqual([commits.again, commits.renamed])
    expect(shas(await getFileHistory(t.repo, 'new.txt', { limit: 2, rev: 'HEAD~2' }))).toEqual([commits.renamed, commits.edited])
  })

  it('returns full commits', async () => {
    const { t, commits } = await renameRepo()
    expect(await getFileHistory(t.repo, 'unrelated.txt')).toEqual([
      {
        sha: commits.unrelated,
        parents: [commits.again],
        author: { name: 'Ada Author', email: 'ada@example.com' },
        authorDate: Date.UTC(2024, 0, 5, 10),
        committer: { name: 'Cal Committer', email: 'cal@example.com' },
        commitDate: Date.UTC(2024, 0, 5, 10),
        message: 'unrelated',
        summary: 'unrelated',
        body: '',
      },
    ])
  })

  it('returns nothing for a path that was never committed or on an unborn branch', async () => {
    const { t } = await renameRepo()
    expect(await getFileHistory(t.repo, 'never.txt')).toEqual([])
    const empty = await createTempRepo()
    await empty.write('a.txt', 'a\n')
    await empty.git(['add', 'a.txt'])
    expect(await getFileHistory(empty.repo, 'a.txt')).toEqual([])
  })

  it('rejects outside a repository', async () => {
    const t = await createTempRepo({ init: false })
    const dir = path.join(t.dir, '.git')
    const outside = new Repo({ rootDir: t.dir, gitDir: dir, commonDir: dir, isBare: false, isLinkedWorktree: false, env: t.env })
    await expect(getFileHistory(outside, 'a.txt')).rejects.toBeInstanceOf(GitError)
  })
})

describe('searchText', () => {
  let searchShared: TestRepo | null = null

  beforeAll(async () => {
    const t = await createTempRepo({ autoCleanup: false })
    await t.write('dir with space/a b.txt', 'foo here\nnothing\nFoo again here\n')
    await t.write('sub/colon:name.txt', 'a: colon: here\nfoo\n')
    await t.write('ünï.txt', 'ünï foo content\n')
    await t.write('tabs.txt', 'x\tfoo\ttabbed\n')
    await t.write('words.txt', 'x foofoo foo bar\n')
    await t.write('bin.bin', 'foo\u0000binary\n')
    await t.write('nonl.txt', 'foo at end without newline')
    await t.write('crlf.txt', 'foo\r\n')
    await t.commit('base')
    await t.write('untracked.txt', 'foo untracked\n')
    await t.write('added later.txt', 'foo added later\n')
    await t.git(['add', 'added later.txt'])
    searchShared = t
  })

  afterAll(async () => {
    await searchShared?.cleanup()
    searchShared = null
  })

  /** Committed files with `foo` in awkward places, plus files that exist in the working tree only. */
  async function searchRepo() {
    return searchShared!
  }

  const match = (path: string, line: number, column: number, text: string) => ({ path, line, column, text })

  /** Every line of the working tree with `foo`, in the order git lists them. */
  const EVERY_FOO = [
    match('added later.txt', 1, 1, 'foo added later'),
    match('crlf.txt', 1, 1, 'foo\r'),
    match('dir with space/a b.txt', 1, 1, 'foo here'),
    match('dir with space/a b.txt', 3, 1, 'Foo again here'),
    match('nonl.txt', 1, 1, 'foo at end without newline'),
    match('sub/colon:name.txt', 2, 1, 'foo'),
    match('tabs.txt', 1, 3, 'x\tfoo\ttabbed'),
    match('untracked.txt', 1, 1, 'foo untracked'),
    match('words.txt', 1, 3, 'x foofoo foo bar'),
    match('ünï.txt', 1, 5, 'ünï foo content'),
  ]

  it('searches the working tree, untracked files included', async () => {
    const t = await searchRepo()
    expect(await searchText(t.repo, { text: 'foo' })).toEqual(EVERY_FOO)
    // Binary files are left out, and the revision "worktree" is the default.
    expect((await searchText(t.repo, { text: 'binary' })).map((found) => found.path)).toEqual([])
    expect(await searchText(t.repo, { text: 'foo', rev: 'worktree' })).toEqual(EVERY_FOO)
  })

  it('ignores case unless asked not to', async () => {
    const t = await searchRepo()
    expect(await searchText(t.repo, { text: 'FOO' })).toEqual(EVERY_FOO)
    expect(await searchText(t.repo, { text: 'Foo' })).toEqual(EVERY_FOO)
    expect(await searchText(t.repo, { text: 'FOO', caseSensitive: true })).toEqual([])
    expect(await searchText(t.repo, { text: 'Foo', caseSensitive: true })).toEqual([match('dir with space/a b.txt', 3, 1, 'Foo again here')])
  })

  it('matches whole words only when asked', async () => {
    const t = await searchRepo()
    const whole = await searchText(t.repo, { text: 'foo', wholeWord: true })
    expect(whole).toHaveLength(EVERY_FOO.length)
    // The first `foo` of `foofoo` is part of a longer word; the one after it stands alone.
    expect(whole.filter((found) => found.path === 'words.txt')).toEqual([match('words.txt', 1, 10, 'x foofoo foo bar')])
    expect(whole.filter((found) => found.path === 'crlf.txt')).toEqual([match('crlf.txt', 1, 1, 'foo\r')])
  })

  it('takes the text literally unless asked for a regular expression', async () => {
    const t = await searchRepo()
    expect(await searchText(t.repo, { text: 'colon: here' })).toEqual([match('sub/colon:name.txt', 1, 4, 'a: colon: here')])
    expect(await searchText(t.repo, { text: 'c.l.n' })).toEqual([])
    expect(await searchText(t.repo, { text: 'c.l.n', regex: true })).toEqual([match('sub/colon:name.txt', 1, 4, 'a: colon: here')])
    // The line of the CRLF file ends with a carriage return, so it does not match.
    expect(await searchText(t.repo, { text: '^foo$', regex: true })).toEqual([match('sub/colon:name.txt', 2, 1, 'foo')])
    // As a regular expression it is invalid and fails; literally it just matches nothing.
    await expect(searchText(t.repo, { text: '(', regex: true })).rejects.toBeInstanceOf(GitError)
    expect(await searchText(t.repo, { text: '(' })).toEqual([])
  })

  it('searches a past revision without the files that are not committed', async () => {
    const t = await searchRepo()
    const atHead = await searchText(t.repo, { text: 'foo', rev: 'HEAD' })
    // Paths are reported without the `HEAD:` git prints in front of them.
    expect(atHead.map((found) => found.path)).not.toContain('untracked.txt')
    expect(atHead).toEqual(EVERY_FOO.filter((found) => found.path !== 'untracked.txt' && found.path !== 'added later.txt'))
    expect(await searchText(t.repo, { text: 'foo', rev: 'main' })).toEqual(atHead)
  })

  it('limits the search to paths or directories, at a revision too', async () => {
    const t = await searchRepo()
    expect((await searchText(t.repo, { text: 'foo', paths: ['sub'] })).map((found) => found.path)).toEqual(['sub/colon:name.txt'])
    expect(await searchText(t.repo, { text: 'foo', rev: 'HEAD', paths: ['sub', 'tabs.txt'] })).toEqual([
      match('sub/colon:name.txt', 2, 1, 'foo'),
      match('tabs.txt', 1, 3, 'x\tfoo\ttabbed'),
    ])
    expect(await searchText(t.repo, { text: 'foo', rev: 'HEAD', paths: ['dir with space/a b.txt'] })).toHaveLength(2)
    expect(await searchText(t.repo, { text: 'foo', rev: 'HEAD', paths: ['no such path'] })).toEqual([])
    expect(await searchText(t.repo, { text: 'foo', paths: ['dir with space/a b.txt'] })).toEqual(EVERY_FOO.slice(2, 4))
    expect(await searchText(t.repo, { text: 'foo', paths: ['sub', 'tabs.txt'] })).toHaveLength(2)
    expect(await searchText(t.repo, { text: 'foo', paths: ['no such path'] })).toEqual([])
  })

  it('counts lines and columns from one, in characters rather than bytes', async () => {
    const t = await searchRepo()
    // ü and ï take two bytes each in UTF-8, so git reports the byte 12 where the text has its 9th character.
    expect(await searchText(t.repo, { text: 'ünï' })).toEqual([match('ünï.txt', 1, 1, 'ünï foo content')])
    expect(await searchText(t.repo, { text: 'content' })).toEqual([match('ünï.txt', 1, 9, 'ünï foo content')])
    expect(await searchText(t.repo, { text: 'foo', paths: ['ünï.txt'] })).toEqual([match('ünï.txt', 1, 5, 'ünï foo content')])
    // The tab counts as one character.
    expect(await searchText(t.repo, { text: 'tabbed' })).toEqual([match('tabs.txt', 1, 7, 'x\tfoo\ttabbed')])
    // Several matches in one file are one line each.
    expect((await searchText(t.repo, { text: 'nothing' })).map((found) => found.line)).toEqual([2])
  })

  it('caps the results', async () => {
    const t = await createTempRepo()
    await t.write('many.txt', Array.from({ length: 2500 }, () => 'foo\n').join(''))
    await t.commit('many')
    expect(await searchText(t.repo, { text: 'foo', maxMatches: 3 })).toHaveLength(3)
    expect(await searchText(t.repo, { text: 'foo' })).toHaveLength(2000)
    expect(await searchText(t.repo, { text: 'foo', maxMatches: 0 })).toEqual([])
  })

  it('returns nothing when nothing matches or when the text is empty', async () => {
    const t = await searchRepo()
    expect(await searchText(t.repo, { text: 'zzz no such text' })).toEqual([])
    // An empty pattern would match every line of every file.
    expect(await searchText(t.repo, { text: '' })).toEqual([])
  })

  it('rejects a revision that does not resolve, and outside a repository', async () => {
    const t = await searchRepo()
    await expect(searchText(t.repo, { text: 'foo', rev: 'nope' })).rejects.toBeInstanceOf(GitError)
    // A revision that looks like an option is rejected, not applied.
    await expect(searchText(t.repo, { text: 'foo', rev: '--cached' })).rejects.toBeInstanceOf(GitError)
    await expect(searchText(t.repo, { text: 'foo', rev: '-i' })).rejects.toBeInstanceOf(GitError)
    const empty = await createTempRepo({ init: false })
    const dir = path.join(empty.dir, '.git')
    const outside = new Repo({ rootDir: empty.dir, gitDir: dir, commonDir: dir, isBare: false, isLinkedWorktree: false, env: empty.env })
    await expect(searchText(outside, { text: 'foo' })).rejects.toBeInstanceOf(GitError)
  })
})

describe('mergeStageShas', () => {
  let stageShared: { t: TestRepo; base: string } | null = null

  beforeAll(async () => {
    const t = await createTempRepo({ autoCleanup: false })
    await t.write('both.txt', 'base\n')
    const base = await t.commit('base')
    await t.git(['checkout', '-q', '-b', 'feature'])
    await t.write('both.txt', 'theirs\n')
    await t.write('new.txt', 'added by them\n')
    await t.commit('theirs')
    await t.git(['checkout', '-q', 'main'])
    await t.write('both.txt', 'ours\n')
    await t.write('new.txt', 'added by us\n')
    await t.commit('ours')
    const merge = await t.repo.run(['merge', 'feature'], { allowFailure: true })
    expect(merge.exitCode).toBe(1)
    stageShared = { t, base }
  })

  afterAll(async () => {
    await stageShared?.t.cleanup()
    stageShared = null
  })

  /** A merge that conflicts on a file both sides changed and on a file both sides added. */
  async function conflictedRepo() {
    return stageShared!
  }

  it('gives the blob ids of the base, ours and theirs stages', async () => {
    const { t, base } = await conflictedRepo()
    const blobAt = async (rev: string, path: string) => (await t.git(['rev-parse', `${rev}:${path}`])).trim()
    expect(await mergeStageShas(t.repo, 'both.txt')).toEqual({
      base: await blobAt(base, 'both.txt'),
      ours: await blobAt('main', 'both.txt'),
      theirs: await blobAt('feature', 'both.txt'),
    })
  })

  it('leaves the base out when both sides added the file', async () => {
    const { t } = await conflictedRepo()
    expect(await mergeStageShas(t.repo, 'new.txt')).toEqual({
      base: null,
      ours: (await t.git(['rev-parse', 'main:new.txt'])).trim(),
      theirs: (await t.git(['rev-parse', 'feature:new.txt'])).trim(),
    })
  })

  it('returns null stages for a path that is not in conflict', async () => {
    const { t } = await conflictedRepo()
    expect(await mergeStageShas(t.repo, 'nope.txt')).toEqual({ base: null, ours: null, theirs: null })
    const clean = await createTempRepo()
    await clean.write('a.txt', 'a\n')
    await clean.commit('base')
    expect(await mergeStageShas(clean.repo, 'a.txt')).toEqual({ base: null, ours: null, theirs: null })
  })
})

describe('workingTreePatch', () => {
  it('builds an applicable patch for staged, unstaged tracked, untracked, and mixed folder paths', async () => {
    const t = await createTempRepo()
    await t.write('docs/tracked.md', 'before\n')
    await t.write('other.txt', 'keep\n')
    await t.commit('base')

    // Staged change
    await t.write('other.txt', 'staged change\n')
    await t.git(['add', 'other.txt'])
    const stagedPatch = await workingTreePatch(t.repo, 'staged', ['other.txt'])
    expect(stagedPatch).toContain('diff --git a/other.txt b/other.txt')
    expect(stagedPatch).toContain('+staged change')

    // Unstaged tracked + untracked changes in a folder
    await t.write('docs/tracked.md', 'after\n')
    await t.write('docs/new.md', 'brand new\n')
    const folderPatch = await workingTreePatch(t.repo, 'unstaged', ['docs/tracked.md', 'docs/new.md'])
    expect(folderPatch).toContain('diff --git a/docs/tracked.md b/docs/tracked.md')
    expect(folderPatch).toContain('+after')
    expect(folderPatch).toContain('diff --git a/docs/new.md b/docs/new.md')
    expect(folderPatch).toContain('+brand new')

    // Reset working tree and re-apply the generated folder patch
    await t.git(['checkout', '--', 'docs/tracked.md'])
    await fs.rm(path.join(t.dir, 'docs/new.md'))
    expect(await applyPatch(t.repo, folderPatch, { check: true })).toBe(true)
    await applyPatch(t.repo, folderPatch)
    expect(await t.read('docs/tracked.md')).toBe('after\n')
    expect(await t.read('docs/new.md')).toBe('brand new\n')

    // Untracked file alone
    const untrackedPatch = await workingTreePatch(t.repo, 'unstaged', ['docs/new.md'])
    expect(untrackedPatch).toContain('diff --git a/docs/new.md b/docs/new.md')
    expect(untrackedPatch).toContain('+brand new')

    // Empty path list
    expect(await workingTreePatch(t.repo, 'unstaged', [])).toBe('')
  })

  it('includes binary files (tracked modified and untracked), multi-folder files, and large patches without truncation, and round-trips cleanly', async () => {
    const t = await createTempRepo()
    const basePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03])
    await fs.mkdir(path.join(t.dir, 'assets'), { recursive: true })
    await fs.writeFile(path.join(t.dir, 'assets/logo.bin'), basePng)
    await t.write('src/a.txt', 'alpha\n')
    await t.write('docs/b.txt', 'beta\n')
    await t.commit('base')

    // Modify binary + tracked text, add untracked binary + large (>256KB) text file across folders
    const updatedPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0xfd, 0x10])
    const untrackedBin = Buffer.from([0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77])
    const largeContent = Array.from({ length: 4000 }, (_, i) => `line-${i}-${'x'.repeat(64)}`).join('\n') + '\n'
    await fs.writeFile(path.join(t.dir, 'assets/logo.bin'), updatedPng)
    await fs.writeFile(path.join(t.dir, 'assets/new.bin'), untrackedBin)
    await t.write('src/a.txt', 'alpha-modified\n')
    await t.write('docs/b.txt', 'beta-modified\n')
    await t.write('big.txt', largeContent)

    const patch = await workingTreePatch(t.repo, 'unstaged', ['assets/logo.bin', 'assets/new.bin', 'src/a.txt', 'docs/b.txt', 'big.txt'])
    expect(patch.length).toBeGreaterThan(256 * 1024)
    expect(patch).toContain('GIT binary patch')
    expect(patch).toContain('diff --git a/assets/logo.bin b/assets/logo.bin')
    expect(patch).toContain('diff --git a/assets/new.bin b/assets/new.bin')
    expect(patch).toContain('diff --git a/src/a.txt b/src/a.txt')
    expect(patch).toContain('diff --git a/docs/b.txt b/docs/b.txt')
    expect(patch).toContain('diff --git a/big.txt b/big.txt')

    // Reset working tree and verify round-trip apply
    await t.git(['checkout', '--', 'assets/logo.bin', 'src/a.txt', 'docs/b.txt'])
    await fs.rm(path.join(t.dir, 'assets/new.bin'))
    await fs.rm(path.join(t.dir, 'big.txt'))

    expect(await applyPatch(t.repo, patch, { check: true })).toBe(true)
    await applyPatch(t.repo, patch)

    expect(await fs.readFile(path.join(t.dir, 'assets/logo.bin'))).toEqual(updatedPng)
    expect(await fs.readFile(path.join(t.dir, 'assets/new.bin'))).toEqual(untrackedBin)
    expect(await t.read('src/a.txt')).toBe('alpha-modified\n')
    expect(await t.read('docs/b.txt')).toBe('beta-modified\n')
    expect(await t.read('big.txt')).toBe(largeContent)
  })
})
