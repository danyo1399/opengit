import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { buildHunkPatch, regroupHunks, splitRows, wordChanges, type LineSelection } from '../src/diff/patch'
import type { DiffLine, DiffLineType, FileDiff, Hunk } from '../src/types'

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

function line(type: DiffLineType, text: string, oldNumber: number | null, newNumber: number | null): DiffLine {
  return { type, text, oldLineNumber: oldNumber, newLineNumber: newNumber, noNewline: false }
}

const context = (text: string, number: number) => line('context', text, number, number)
const removed = (text: string, number: number) => line('delete', text, number, null)
const added = (text: string, number: number) => line('insert', text, null, number)

/** The same line, now without a newline at the end of the file. */
function unterminated(target: DiffLine): DiffLine {
  return { ...target, noNewline: true }
}

function hunk(oldStart: number, newStart: number, lines: DiffLine[], section?: string): Hunk {
  return {
    oldStart,
    newStart,
    section,
    oldLines: lines.filter((item) => item.type !== 'insert').length,
    newLines: lines.filter((item) => item.type !== 'delete').length,
    lines,
  }
}

/** A pseudo random generator, so randomised cases repeat the same way when they fail. */
function random(seed: number): (max: number) => number {
  let state = seed
  return (max) => {
    state = (state * 1103515245 + 12345) >>> 0
    return state % max
  }
}

// ---------------------------------------------------------------------------
// splitRows
// ---------------------------------------------------------------------------

describe('splitRows', () => {
  const block: Hunk = {
    oldStart: 10,
    oldLines: 7,
    newStart: 10,
    newLines: 8,
    section: 'render()',
    lines: [
      context('a', 10),
      removed('b', 11),
      removed('c', 12),
      added('B', 11),
      added('C', 12),
      added('D', 13),
      line('context', 'e', 13, 14),
      added('E', 15),
      line('context', 'f', 14, 16),
      removed('g', 15),
      line('context', 'h', 16, 17),
    ],
  }
  const shape = (row: { old: DiffLine | null; new: DiffLine | null; changed: boolean }) => [
    row.old?.text ?? null,
    row.new?.text ?? null,
    row.changed,
    row.old?.oldLineNumber ?? null,
    row.new?.newLineNumber ?? null,
  ]

  test('pairs deletions with additions and gives context both sides', () => {
    const rows = splitRows(block)
    expect(rows.map(shape)).toEqual([
      ['a', 'a', false, 10, 10],
      ['b', 'B', true, 11, 11],
      ['c', 'C', true, 12, 12],
      [null, 'D', true, null, 13],
      ['e', 'e', false, 13, 14],
      [null, 'E', true, null, 15],
      ['f', 'f', false, 14, 16],
      ['g', null, true, 15, null],
      ['h', 'h', false, 16, 17],
    ])
    // A context row is one line shown on both sides; a change pairs two different lines.
    expect(rows[0]?.old).toBe(rows[0]?.new)
    expect(rows[1]?.old).not.toBe(rows[1]?.new)
    expect(rows[0]?.old?.oldLineNumber).toBe(10)
    expect(rows[0]?.new?.newLineNumber).toBe(10)
  })

  test('handles hunks without changes, and hunks with only additions or deletions', () => {
    expect(splitRows({ ...block, lines: [context('x', 1), context('y', 2)] }).map(shape)).toEqual([
      ['x', 'x', false, 1, 1],
      ['y', 'y', false, 2, 2],
    ])
    expect(splitRows({ ...block, lines: [] })).toEqual([])
    expect(splitRows({ ...block, lines: [added('only', 1), added('other', 2)] }).map(shape)).toEqual([
      [null, 'only', true, null, 1],
      [null, 'other', true, null, 2],
    ])
    expect(splitRows({ ...block, lines: [removed('only', 1)] }).map(shape)).toEqual([['only', null, true, 1, null]])
  })
})

// ---------------------------------------------------------------------------
// wordChanges
// ---------------------------------------------------------------------------

type Tagged = { text: string; removed?: boolean; added?: boolean }

/** Everything that is not tagged, read back as text. */
const common = (changes: Tagged[]) => changes.filter((item) => !item.removed && !item.added).map((item) => item.text)
/** Everything that is tagged, as [text, 'removed' | 'added']. */
const tagged = (changes: Tagged[]) =>
  changes.filter((item) => item.removed || item.added).map((item) => [item.text, item.removed ? 'removed' : 'added'])

function longestCommonSubsequence(a: string[], b: string[]): number {
  const table = new Array<number>(a.length + 1).fill(0).map(() => new Array<number>(b.length + 1).fill(0))
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      table[i][j] = a[i - 1] === b[j - 1] ? table[i - 1][j - 1] + 1 : Math.max(table[i - 1][j], table[i][j - 1])
    }
  }
  return table[a.length][b.length]
}

describe('wordChanges', () => {
  test('tags nothing on equal lines', () => {
    const { old, new: next } = wordChanges('const total = items.length * 2;', 'const total = items.length * 2;')
    expect(tagged(old)).toEqual([])
    expect(tagged(next)).toEqual([])
    expect(old.map((item) => item.text).join('')).toBe('const total = items.length * 2;')
    expect(next.map((item) => item.text).join('')).toBe('const total = items.length * 2;')
  })

  test('tags every token of totally different lines', () => {
    const { old, new: next } = wordChanges('width: 100%;', 'return(items.name)')
    expect(tagged(old)).toEqual([
      ['width', 'removed'],
      [':', 'removed'],
      [' ', 'removed'],
      ['100', 'removed'],
      ['%', 'removed'],
      [';', 'removed'],
    ])
    expect(tagged(next)).toEqual([
      ['return', 'added'],
      ['(', 'added'],
      ['items', 'added'],
      ['.', 'added'],
      ['name', 'added'],
      [')', 'added'],
    ])
    expect(common(next)).toEqual([])
  })

  test('tags only the word that changed inside a sentence', () => {
    const { old, new: next } = wordChanges('The quick brown fox jumps over the lazy dog.', 'The quick red fox jumps over the lazy dog.')
    expect(tagged(old)).toEqual([['brown', 'removed']])
    expect(tagged(next)).toEqual([['red', 'added']])
    expect(common(old)).toEqual(['The', ' ', 'quick', ' ', ' ', 'fox', ' ', 'jumps', ' ', 'over', ' ', 'the', ' ', 'lazy', ' ', 'dog', '.'])
  })

  test('tags two separate changes in one line and nothing between them', () => {
    const { old, new: next } = wordChanges('const width = 100; // in pixels', 'const height = 200; // in pixels')
    expect(tagged(old)).toEqual([
      ['width', 'removed'],
      ['100', 'removed'],
    ])
    expect(tagged(next)).toEqual([
      ['height', 'added'],
      ['200', 'added'],
    ])
  })

  test('keeps punctuation that both lines share', () => {
    // `getUser(` becomes `fetchUser(`: the word changes, the bracket and the argument do not.
    const { old, new: next } = wordChanges('const user = getUser(name);', 'const user = fetchUser(name);')
    expect(tagged(old)).toEqual([['getUser', 'removed']])
    expect(tagged(next)).toEqual([['fetchUser', 'added']])
    // Spaces removed around punctuation are the only change here.
    expect(tagged(wordChanges('if (x) {', 'if(x){').old)).toEqual([
      [' ', 'removed'],
      [' ', 'removed'],
    ])
    expect(tagged(wordChanges('if (x) {', 'if(x){').new)).toEqual([])
  })

  test('tags whitespace-only differences, down to indentation', () => {
    expect(wordChanges('a  b', 'a    b')).toEqual({
      old: [{ text: 'a' }, { text: '  ', removed: true }, { text: 'b' }],
      new: [{ text: 'a' }, { text: '    ', added: true }, { text: 'b' }],
    })
    expect(tagged(wordChanges('  return x;', '    return x;').old)).toEqual([['  ', 'removed']])
    expect(tagged(wordChanges('  return x;', '    return x;').new)).toEqual([['    ', 'added']])
    expect(wordChanges('a\tb', 'a b')).toEqual({
      old: [{ text: 'a' }, { text: '\t', removed: true }, { text: 'b' }],
      new: [{ text: 'a' }, { text: ' ', added: true }, { text: 'b' }],
    })
  })

  test('reads both lines back from their tokens', () => {
    const lines = ['', ' ', 'a', 'Größe = "日本語";', 'x=-1, y => z...', '\tindent', '🙂 emoji']
    for (const a of lines) {
      for (const b of lines) {
        const { old, new: next } = wordChanges(a, b)
        expect(old.map((item) => item.text).join('')).toBe(a)
        expect(next.map((item) => item.text).join('')).toBe(b)
      }
    }
    expect(wordChanges('', '')).toEqual({ old: [], new: [] })
    expect(wordChanges('', 'new')).toEqual({ old: [], new: [{ text: 'new', added: true }] })
  })

  test('agrees with a longest common subsequence on random input', () => {
    const next = random(7)
    // Word, punctuation and whitespace tokens alternate, so joining them keeps every token intact.
    const classes = [
      ['ab', 'cd', 'ef'],
      [',', ';', '='],
      [' ', '\t', '  '],
    ]
    for (let round = 0; round < 400; round++) {
      const a: string[] = []
      const b: string[] = []
      for (const [target, length] of [
        [a, next(14)],
        [b, next(14)],
      ] as const) {
        let kind = next(3)
        for (let i = 0; i < length; i++) {
          target.push(classes[kind][next(3)])
          kind = (kind + 1 + next(2)) % 3
        }
      }
      const { old, new: addedTokens } = wordChanges(a.join(''), b.join(''))
      // The untagged tokens are one common sequence, in order, on both sides...
      expect(common(addedTokens)).toEqual(common(old))
      expect(a.filter((_, index) => !old[index]?.removed)).toEqual(common(old))
      expect(b.filter((_, index) => !addedTokens[index]?.added)).toEqual(common(addedTokens))
      // ...and as long as the longest one.
      expect(common(old).length, `${a.join('')} | ${b.join('')}`).toBe(longestCommonSubsequence(a, b))
    }
  })

  test('finds a small change inside long lines and gives up on hopeless ones', () => {
    const filler = Array.from({ length: 4000 }, (_, index) => `v${index}`)
    const before = [...filler, 'END']
    const after = [...filler]
    after[2500] = 'CHANGED'
    after.push('TAIL')
    const { old, new: next } = wordChanges(before.join(' '), after.join(' '))
    expect(tagged(old)).toEqual([
      ['v2500', 'removed'],
      ['END', 'removed'],
    ])
    expect(tagged(next)).toEqual([
      ['CHANGED', 'added'],
      ['TAIL', 'added'],
    ])

    const noise = (offset: number) => Array.from({ length: 3000 }, (_, index) => `t${index * 7919 + offset}`).join(' ')
    const hopeless = wordChanges(noise(1), noise(2))
    expect(hopeless.old.every((item) => item.removed)).toBe(true)
    expect(hopeless.new.every((item) => item.added)).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// buildHunkPatch: text
// ---------------------------------------------------------------------------

describe('buildHunkPatch', () => {
  const file: FileDiff = {
    path: 'src/app.ts',
    oldPath: 'src/app.ts',
    status: 'modified',
    binary: false,
    oldMode: '100644',
    newMode: '100644',
    oldSha: 'a1b2c3d',
    newSha: 'e4f5a6b',
    additions: 3,
    deletions: 3,
    isImage: false,
    truncated: false,
    hunks: [
      hunk(4, 4, [context('one', 4), removed('two', 5), added('TWO', 4), context('three', 5), context('four', 6)], 'function greet() {'),
      hunk(20, 20, [context('alpha', 20), context('alpha 2', 21), added('beta', 22), added('gamma', 23), context('omega', 22)], 'export function later() {'),
      hunk(30, 32, [context('x', 30), removed('y', 31), removed('z', 32), context('w', 33)]),
    ],
  }
  const header = ['diff --git a/src/app.ts b/src/app.ts', 'index a1b2c3d..e4f5a6b 100644', '--- a/src/app.ts', '+++ b/src/app.ts']
  /** The hunks of a patch, without the file header. */
  const hunksOf = (patch: string) => {
    const lines = patch.split('\n')
    return lines.slice(lines.findIndex((item) => item.startsWith('@@')))
  }

  test('renders every hunk with its section', () => {
    expect(buildHunkPatch(file, [0, 1, 2])).toBe(
      [
        ...header,
        '@@ -4,4 +4,4 @@ function greet() {',
        ' one',
        '-two',
        '+TWO',
        ' three',
        ' four',
        '@@ -20,3 +20,5 @@ export function later() {',
        ' alpha',
        ' alpha 2',
        '+beta',
        '+gamma',
        ' omega',
        '@@ -30,4 +32,2 @@',
        ' x',
        '-y',
        '-z',
        ' w',
        '',
      ].join('\n'),
    )
  })

  test('moves a hunk up by the changes left out before it', () => {
    // Hunks 0 and 1 would have added two lines before hunk 2, which is why git put it at new line 32.
    expect(buildHunkPatch(file, [2])).toBe([...header, '@@ -30,4 +30,2 @@', ' x', '-y', '-z', ' w', ''].join('\n'))
    // With hunk 1 in the patch its two lines are back.
    expect(buildHunkPatch(file, [1, 2]).split('\n').filter((item) => item.startsWith('@@'))).toEqual([
      '@@ -20,3 +20,5 @@ export function later() {',
      '@@ -30,4 +32,2 @@',
    ])
    expect(buildHunkPatch(file, [0, 2]).split('\n').filter((item) => item.startsWith('@@'))).toEqual([
      '@@ -4,4 +4,4 @@ function greet() {',
      '@@ -30,4 +30,2 @@',
    ])
  })

  test('keeps the context of a hunk and only one of its changed lines', () => {
    // Only `y` (line 1 of hunk 2) is picked: `z` stays in the file and becomes context.
    expect(hunksOf(buildHunkPatch(file, [2], [{ hunk: 2, lines: [1] }]))).toEqual(['@@ -30,4 +30,3 @@', ' x', '-y', ' z', ' w', ''])
    // Only `gamma` (line 3 of hunk 1) is picked; the hunk shrinks by one line.
    expect(hunksOf(buildHunkPatch(file, [1], [{ hunk: 1, lines: [3] }]))).toEqual([
      '@@ -20,3 +20,4 @@ export function later() {',
      ' alpha',
      ' alpha 2',
      '+gamma',
      ' omega',
      '',
    ])
    // Only the addition of the replaced line is picked: the old line stays, above the new one.
    expect(hunksOf(buildHunkPatch(file, [0], [{ hunk: 0, lines: [2] }]))).toEqual([
      '@@ -4,4 +4,5 @@ function greet() {',
      ' one',
      ' two',
      '+TWO',
      ' three',
      ' four',
      '',
    ])
  })

  test('returns nothing when no change is picked', () => {
    expect(buildHunkPatch(file, [])).toBe('')
    expect(buildHunkPatch(file, [2], [{ hunk: 2, lines: [] }])).toBe('')
    // Context lines are never part of a selection.
    expect(buildHunkPatch(file, [1], [{ hunk: 1, lines: [0, 4] }])).toBe('')
    expect(buildHunkPatch({ ...file, hunks: [] }, [0])).toBe('')
  })

  test('ignores context lines and unknown indices in a selection', () => {
    expect(buildHunkPatch(file, [2], [{ hunk: 9, lines: [1] }])).toContain('-y')
    expect(hunksOf(buildHunkPatch(file, [2], [{ hunk: 2, lines: [0, 99, 1] }]))).toEqual(['@@ -30,4 +30,3 @@', ' x', '-y', ' z', ' w', ''])
    // A selection for a hunk that is not picked does not bring the hunk in.
    expect(hunksOf(buildHunkPatch(file, [1], [{ hunk: 2, lines: [1] }]))).toEqual([
      '@@ -20,3 +20,5 @@ export function later() {',
      ' alpha',
      ' alpha 2',
      '+beta',
      '+gamma',
      ' omega',
      '',
    ])
  })

  test('keeps the newline markers of the lines that stay', () => {
    const last: FileDiff = {
      ...file,
      hunks: [hunk(1, 1, [context('head', 1), unterminated(removed('old last', 2)), added('new last', 2), added('extra', 3)])],
    }
    // Picking the deletion leaves `head` as a file without a final newline.
    expect(hunksOf(buildHunkPatch(last, [0], [{ hunk: 0, lines: [1] }]))).toEqual([
      '@@ -1,2 +1 @@',
      ' head',
      '-old last',
      '\\ No newline at end of file',
      '',
    ])
    // Picking only the addition keeps the old last line, which now needs a newline of its own.
    expect(hunksOf(buildHunkPatch(last, [0], [{ hunk: 0, lines: [3] }]))).toEqual([
      '@@ -1,2 +1,3 @@',
      ' head',
      '-old last',
      '\\ No newline at end of file',
      '+old last',
      '+extra',
      '',
    ])
  })

  test('counts the lines of files that only gain or lose lines', () => {
    const fresh: FileDiff = {
      ...file,
      status: 'added',
      oldPath: '',
      oldSha: '0000000',
      hunks: [hunk(0, 1, [added('one', 1), added('two', 2), added('three', 3)])],
    }
    // The old range of a new file is empty and starts before the first line.
    expect(hunksOf(buildHunkPatch(fresh, [0], [{ hunk: 0, lines: [1] }]))).toEqual(['@@ -0,0 +1 @@', '+two', ''])
    const gone: FileDiff = {
      ...file,
      status: 'deleted',
      newSha: '0000000',
      newMode: undefined,
      hunks: [hunk(1, 0, [removed('one', 1), removed('two', 2), removed('three', 3)])],
    }
    // Deleting every line removes the file; keeping one turns the patch into a modification.
    expect(buildHunkPatch(gone, [0]).split('\n').slice(0, 6)).toEqual([
      'diff --git a/src/app.ts b/src/app.ts',
      'deleted file mode 100644',
      'index a1b2c3d..0000000',
      '--- a/src/app.ts',
      '+++ /dev/null',
      '@@ -1,3 +0,0 @@',
    ])
    expect(buildHunkPatch(gone, [0], [{ hunk: 0, lines: [0] }]).split('\n').slice(0, 8)).toEqual([
      'diff --git a/src/app.ts b/src/app.ts',
      'index a1b2c3d..0000000',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1,3 +1,2 @@',
      '-one',
      ' two',
      ' three',
    ])
  })

  test('describes added, renamed and mode-changed files', () => {
    const headerOf = (status: FileDiff['status'], extra: Partial<FileDiff>) => buildHunkPatch({ ...file, status, ...extra }, [0, 1, 2]).split('\n').slice(0, 5)
    expect(headerOf('added', { oldPath: '', oldSha: '0000000', oldMode: undefined })).toEqual([
      'diff --git a/src/app.ts b/src/app.ts',
      'new file mode 100644',
      'index 0000000..e4f5a6b 100644',
      '--- /dev/null',
      '+++ b/src/app.ts',
    ])
    expect(headerOf('renamed', { oldPath: 'src/old name.ts', similarity: 90 })).toEqual([
      'diff --git a/src/old name.ts b/src/app.ts',
      'rename from src/old name.ts',
      'rename to src/app.ts',
      'index a1b2c3d..e4f5a6b 100644',
      '--- a/src/old name.ts\t',
    ])
    expect(buildHunkPatch({ ...file, status: 'copied', oldPath: 'src/old name.ts' }, [0])).toContain('copy from src/old name.ts')
    expect(headerOf('modified', { newMode: '100755' })).toEqual([
      'diff --git a/src/app.ts b/src/app.ts',
      'old mode 100644',
      'new mode 100755',
      'index a1b2c3d..e4f5a6b',
      '--- a/src/app.ts',
    ])
    expect(headerOf('modified', { oldSha: undefined, newSha: undefined })).toEqual([
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -4,4 +4,4 @@ function greet() {',
      ' one',
    ])
  })

  test('quotes paths the way git does', () => {
    const exotic = 'docs/Ü "n".txt'
    const quoted = 'docs/\\303\\234 \\"n\\".txt'
    const odd: FileDiff = { ...file, path: exotic, oldPath: exotic, oldSha: undefined, newSha: undefined }
    expect(buildHunkPatch(odd, [2]).split('\n').slice(0, 3)).toEqual([
      `diff --git "a/${quoted}" "b/${quoted}"`,
      `--- "a/${quoted}"\t`,
      `+++ "b/${quoted}"\t`,
    ])
    // An ordinary path is left alone, with or without spaces.
    expect(buildHunkPatch({ ...file, path: 'my notes.txt', oldPath: 'my notes.txt' }, [2]).split('\n').slice(0, 4)).toEqual([
      'diff --git a/my notes.txt b/my notes.txt',
      'index a1b2c3d..e4f5a6b 100644',
      '--- a/my notes.txt\t',
      '+++ b/my notes.txt\t',
    ])
  })
})

// ---------------------------------------------------------------------------
// buildHunkPatch: proof against real git
// ---------------------------------------------------------------------------

interface Repo {
  dir: string
  write(relative: string, content: string): void
  /** Run git in the repository; `input` is piped to it. */
  git(args: string[], input?: string): string
}

const repos: string[] = []

afterEach(() => {
  for (const dir of repos.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

/** A throwaway repository with an identity and no configuration of its own. */
function createRepo(): Repo {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opengit-diff-patch-'))
  repos.push(dir)
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: path.join(dir, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Ada Author',
    GIT_AUTHOR_EMAIL: 'ada@example.com',
    GIT_COMMITTER_NAME: 'Cal Committer',
    GIT_COMMITTER_EMAIL: 'cal@example.com',
    GIT_AUTHOR_DATE: '2026-01-01T12:00:00+0000',
    GIT_COMMITTER_DATE: '2026-01-01T12:00:00+0000',
  }
  const git = (args: string[], input?: string): string => {
    try {
      return execFileSync('git', args, { cwd: dir, env, encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (error) {
      throw new Error(`git ${args.join(' ')} failed:\n${(error as { stderr?: string }).stderr ?? String(error)}`)
    }
  }
  git(['init', '-q', '-b', 'main'])
  return {
    dir,
    write(relative, content) {
      const file = path.join(dir, relative)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, content)
    },
    git,
  }
}

/** Undo git's quoting of a path in a diff header. */
function unquote(value: string): string {
  if (!value.startsWith('"')) return value
  const bytes: number[] = []
  for (let i = 1; i < value.length - 1; i++) {
    if (value[i] !== '\\') {
      bytes.push(...Buffer.from(value[i], 'utf8'))
      continue
    }
    const escape = value[++i]
    if (escape === 'n') bytes.push(10)
    else if (escape === 't') bytes.push(9)
    else if (escape >= '0' && escape <= '7') {
      bytes.push(Number.parseInt(value.slice(i, i + 3), 8))
      i += 2
    } else bytes.push(escape.charCodeAt(0))
  }
  return Buffer.from(bytes).toString('utf8')
}

/** Read git's unified diff of text files back into `FileDiff`s. */
function parseDiff(patch: string): FileDiff[] {
  const files: FileDiff[] = []
  const strip = (label: string) => {
    const name = unquote(label.replace(/\t$/, ''))
    return name === '/dev/null' ? '' : name.replace(/^[ab]\//, '')
  }
  let file: FileDiff | undefined
  let current: Hunk | undefined
  let remaining = 0
  let oldNumber = 0
  let newNumber = 0
  let last: DiffLine | undefined
  for (const raw of patch.split('\n')) {
    if (raw.startsWith('diff --git ')) {
      file = { path: '', oldPath: '', status: 'modified', binary: false, additions: 0, deletions: 0, hunks: [], isImage: false, truncated: false }
      files.push(file)
    } else if (!file) continue
    else if (raw.startsWith('\\')) {
      // The marker follows the line it belongs to, even when that line closed the hunk.
      if (last) last.noNewline = true
    } else if (current) {
      const type: DiffLineType = raw[0] === '+' ? 'insert' : raw[0] === '-' ? 'delete' : 'context'
      last = line(type, raw.slice(1), type === 'insert' ? null : oldNumber++, type === 'delete' ? null : newNumber++)
      current.lines.push(last)
      if (type === 'insert') file.additions++
      if (type === 'delete') file.deletions++
      if (type !== 'insert') remaining--
      if (type !== 'delete') remaining--
      if (remaining === 0) current = undefined
    } else if (raw.startsWith('@@ ')) {
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(raw)
      if (!match) throw new Error(`bad hunk header: ${raw}`)
      oldNumber = Number(match[1])
      newNumber = Number(match[3])
      current = {
        oldStart: oldNumber,
        oldLines: match[2] === undefined ? 1 : Number(match[2]),
        newStart: newNumber,
        newLines: match[4] === undefined ? 1 : Number(match[4]),
        section: match[5].trim() || undefined,
        lines: [],
      }
      file.hunks.push(current)
      remaining = current.oldLines + current.newLines
    } else if (raw.startsWith('new file mode ')) {
      file.status = 'added'
      file.newMode = raw.slice(14)
      file.oldPath = ''
    } else if (raw.startsWith('deleted file mode ')) {
      file.status = 'deleted'
      file.oldMode = raw.slice(18)
      file.newMode = undefined
    } else if (raw.startsWith('old mode ')) file.oldMode = raw.slice(9)
    else if (raw.startsWith('new mode ')) file.newMode = raw.slice(9)
    else if (raw.startsWith('rename from ')) {
      file.status = 'renamed'
      file.oldPath = unquote(raw.slice(12).replace(/\t$/, ''))
    } else if (raw.startsWith('rename to ')) file.path = unquote(raw.slice(10).replace(/\t$/, ''))
    else if (raw.startsWith('index ')) {
      const match = /^index ([0-9a-f]+)\.\.([0-9a-f]+)(?: (\d+))?/.exec(raw)
      if (!match) throw new Error(`bad index line: ${raw}`)
      file.oldSha = match[1]
      file.newSha = match[2]
      if (match[3]) {
        file.oldMode ??= match[3]
        file.newMode ??= match[3]
      }
    } else if (raw.startsWith('--- ')) file.oldPath = strip(raw.slice(4)) || file.path
    else if (raw.startsWith('+++ ')) file.path = strip(raw.slice(4)) || file.oldPath
  }
  return files
}

/** The text of a file: its lines, and whether the last one ends with a newline. */
function content(text: string): { lines: string[]; terminated: boolean } {
  if (text === '') return { lines: [], terminated: true }
  const lines = text.split('\n')
  const terminated = text.endsWith('\n')
  if (terminated) lines.pop()
  return { lines, terminated }
}

/**
 * What is left of `original` once only the picked hunks and lines are
 * applied, worked out line by line without git.
 */
function applied(original: string, file: FileDiff, hunks: readonly number[], picked: readonly LineSelection[]): string {
  const { lines: source, terminated: endsWithNewline } = content(original)
  const lines: string[] = []
  const terminated: boolean[] = []
  let cursor = 0
  const copy = () => {
    lines.push(source[cursor])
    terminated.push(cursor < source.length - 1 || endsWithNewline)
    cursor++
  }
  const wanted = new Set(hunks)
  const selection = new Map(picked.map((item) => [item.hunk, new Set(item.lines)]))
  for (const [index, item] of file.hunks.entries()) {
    while (cursor < item.oldStart - (item.oldLines > 0 ? 1 : 0)) copy()
    for (const [i, line] of item.lines.entries()) {
      const use = wanted.has(index) && (line.type === 'context' || (selection.get(index)?.has(i) ?? true))
      if (line.type === 'insert') {
        if (use) {
          lines.push(line.text)
          terminated.push(!line.noNewline)
        }
      } else if (line.type === 'delete' && use) cursor++
      else copy()
    }
  }
  while (cursor < source.length) copy()
  return lines.map((line, index) => line + (index < lines.length - 1 || terminated[index] ? '\n' : '')).join('')
}

/**
 * Stages the patch for a selection with `git apply --cached`, first as a
 * plain check of its line counts and then with `--recount`, and compares
 * the index with `applied`.
 */
function expectStages(
  repo: Repo,
  path: string,
  original: string,
  file: FileDiff,
  hunks: readonly number[],
  picked: readonly LineSelection[],
  label: string,
): void {
  const patch = buildHunkPatch(file, hunks, picked)
  repo.git(['reset', '-q'])
  if (!patch) {
    expect(repo.git(['diff', '--cached', '--name-only']), label).toBe('')
    return
  }
  repo.git(['apply', '--cached', '--check'], patch)
  repo.git(['apply', '--cached', '--recount'], patch)
  const expected = applied(original, file, hunks, picked)
  const present = repo.git(['ls-files', '--', path]).trim() !== ''
  if (expected === '' && original !== '') expect(present, label).toBe(false)
  else expect(present ? repo.git(['show', `:${path}`]) : null, label).toBe(expected)
  expect(
    repo
      .git(['diff', '--cached', '--name-only'])
      .trim()
      .split('\n')
      .map(unquote),
    label,
  ).toEqual([path])
}

/** Every way to pick from `items`, from none to all. */
function subsets<T>(items: readonly T[]): T[][] {
  return Array.from({ length: 2 ** items.length }, (_, mask) => items.filter((_, bit) => mask & (1 << bit)))
}

const changedLines = (hunk: Hunk) => hunk.lines.flatMap((line, index) => (line.type === 'context' ? [] : [index]))

describe('buildHunkPatch in a real repository', () => {
  /** A committed file, changed in its working tree in three places: a line replaced, two lines inserted, and two replaced by one. */
  function mixedChange(repo: Repo): { file: string; original: string; changed: string } {
    const before = Array.from({ length: 40 }, (_, index) => `line ${String(index + 1).padStart(2, '0')}`)
    const after = [
      before[0],
      'line 02 changed',
      before[2],
      before[3],
      'inserted A',
      'inserted B',
      ...before.slice(4, 17),
      'line 18 tweaked',
      ...before.slice(18, 29),
      'replacement for lines 30 and 31',
      ...before.slice(31),
    ]
    const file = 'notes.txt'
    const original = `${before.join('\n')}\n`
    const changed = `${after.join('\n')}\n`
    repo.write(file, original)
    repo.git(['add', '-A'])
    repo.git(['commit', '-q', '-m', 'before'])
    repo.write(file, changed)
    return { file, original, changed }
  }

  /**
   * Every way to pick from a diff: each set of hunks, each changed line alone, and random selections
   * of hunks and of their lines.
   */
  function selectionCases(diff: FileDiff): Array<{ hunks: number[]; picked: LineSelection[] }> {
    const cases: Array<{ hunks: number[]; picked: LineSelection[] }> = subsets(diff.hunks.map((_, index) => index)).map((hunks) => ({ hunks, picked: [] }))
    for (const [hunk, index] of diff.hunks.flatMap((item, h) => changedLines(item).map((i) => [h, i] as const))) {
      cases.push({ hunks: [hunk], picked: [{ hunk, lines: [index] }] })
    }
    const next = random(11)
    for (let round = 0; round < 40; round++) {
      const hunks = diff.hunks.map((_, index) => index).filter(() => next(2) === 1)
      const picked = hunks
        .filter(() => next(2) === 1)
        .map((hunk) => ({ hunk, lines: changedLines(diff.hunks[hunk]).filter(() => next(2) === 1) }))
      cases.push({ hunks, picked })
    }
    return cases
  }

  /**
   * What stays once a selection is taken out: every hunk it names without some of its lines, and the
   * other lines of the ones it names with some. The hunks it does not name are left whole, which is
   * what `applied` does with a hunk it has no selection for.
   */
  const remaining = (file: FileDiff, hunks: readonly number[], picked: readonly LineSelection[]): LineSelection[] =>
    hunks.map((hunk) => {
      const taken = picked.find((item) => item.hunk === hunk)?.lines ?? changedLines(file.hunks[hunk])
      return { hunk, lines: changedLines(file.hunks[hunk]).filter((index) => !taken.includes(index)) }
    })

  /**
   * With every change made, each selection is taken out by its patch applied in reverse, from the
   * index (`index`) or from the working tree (`worktree`), and what is left must be the rest of the
   * changes and nothing else.
   */
  function expectTakenOut(repo: Repo, file: string, original: string, changed: string, where: 'index' | 'worktree'): void {
    repo.write(file, changed)
    repo.git(['add', '-A'])
    const [diff] = parseDiff(repo.git(['diff', '--cached']))
    const left = () =>
      where === 'index'
        ? (repo.git(['ls-files', '--', file]).trim() ? repo.git(['show', `:${file}`]) : null)
        : fs.existsSync(path.join(repo.dir, file))
          ? fs.readFileSync(path.join(repo.dir, file), 'utf8')
          : null
    const untouched = () =>
      where === 'index'
        ? fs.readFileSync(path.join(repo.dir, file), 'utf8')
        : repo.git(['show', `:${file}`])
    for (const [index, { hunks, picked }] of selectionCases(diff).entries()) {
      const label = `${where} case ${index}: hunks ${hunks} lines ${JSON.stringify(picked)}`
      repo.write(file, changed)
      repo.git(['add', '-A'])
      const patch = buildHunkPatch(diff, hunks, picked, { mirror: true })
      if (!patch) {
        expect(left(), label).toBe(changed)
        continue
      }
      // Checked as it stands first, which tries the line counts, then applied for real.
      repo.git(['apply', ...(where === 'index' ? ['--cached'] : []), '--reverse', '--check'], patch)
      repo.git(['apply', ...(where === 'index' ? ['--cached'] : []), '--reverse', '--recount'], patch)
      expect(left(), label).toBe(applied(original, diff, diff.hunks.map((_, h) => h), remaining(diff, hunks, picked)))
      expect(untouched(), label).toBe(changed)
    }
  }

  test('unstakes exactly the picked hunks and lines, next to changes that stay staged', () => {
    const repo = createRepo()
    const { file, original, changed } = mixedChange(repo)
    expectTakenOut(repo, file, original, changed, 'index')
  })

  test('discards exactly the picked hunks and lines from the working tree, next to changes that stay', () => {
    const repo = createRepo()
    const { file, original, changed } = mixedChange(repo)
    expectTakenOut(repo, file, original, changed, 'worktree')
  })

  test('takes lines out of a file that ended without a newline and gained lines after its last', () => {
    const repo = createRepo()
    const file = 'end.txt'
    const lines = Array.from({ length: 10 }, (_, index) => `line ${String(index + 1).padStart(2, '0')}`)
    const original = lines.join('\n')
    const changed = [lines[0], 'line 02 changed', ...lines.slice(2), 'line 11'].join('\n') + '\n'
    repo.write(file, original)
    repo.git(['add', '-A'])
    repo.git(['commit', '-q', '-m', 'before'])
    expectTakenOut(repo, file, original, changed, 'index')
    expectTakenOut(repo, file, original, changed, 'worktree')
  })

  test('keeps track of a missing newline at the end of file', () => {
    const repo = createRepo()
    const file = 'tail.txt'
    const variants: Array<[string, string]> = [
      ['last line rewritten', 'a\nb\nC'],
      ['lines appended', 'a\nb\nc\nd\n'],
      ['last line deleted', 'a\nb'],
      ['line inserted before the end', 'a\nb\ninserted\nc'],
    ]
    repo.write(file, 'a\nb\nc')
    repo.git(['add', '-A'])
    repo.git(['commit', '-q', '-m', 'without newline'])
    for (const [label, after] of variants) {
      repo.git(['reset', '-q'])
      repo.write(file, after)
      const [diff] = parseDiff(repo.git(['diff']))
      expect(diff.hunks, label).toHaveLength(1)
      for (const lines of subsets(changedLines(diff.hunks[0]))) {
        expectStages(repo, file, 'a\nb\nc', diff, [0], [{ hunk: 0, lines }], `${label}: lines ${lines}`)
      }
    }
  })

  test('creates an added file from the picked lines', () => {
    const repo = createRepo()
    repo.write('README.md', 'hello\n')
    repo.git(['add', '-A'])
    repo.git(['commit', '-q', '-m', 'start'])
    const file = 'docs/new file.txt'
    for (const text of ['one\ntwo\nthree\n', 'one\ntwo\nthree']) {
      repo.git(['reset', '-q'])
      repo.write(file, text)
      repo.git(['add', '-A'])
      const [diff] = parseDiff(repo.git(['diff', '--cached']))
      expect([diff.status, diff.oldSha, diff.newMode, diff.path]).toEqual(['added', '0000000', '100644', file])
      for (const lines of subsets([0, 1, 2])) {
        expectStages(repo, file, '', diff, [0], [{ hunk: 0, lines }], `${JSON.stringify(text)}: lines ${lines}`)
      }
    }
  })

  test('deletes a whole file, or only some of its lines', () => {
    const repo = createRepo()
    const file = 'obsolete.txt'
    const original = 'one\ntwo\nthree\nfour\n'
    repo.write(file, original)
    repo.git(['add', '-A'])
    repo.git(['commit', '-q', '-m', 'with file'])
    repo.git(['rm', '-q', file])
    const [diff] = parseDiff(repo.git(['diff', '--cached']))
    expect([diff.status, diff.newSha, diff.oldMode]).toEqual(['deleted', '0000000', '100644'])
    expect(buildHunkPatch(diff, [0])).toBe(repo.git(['diff', '--cached']))
    for (const lines of subsets([0, 1, 2, 3])) {
      expectStages(repo, file, original, diff, [0], [{ hunk: 0, lines }], `lines ${lines}`)
    }
  })

  test('renames a file, quoting names that need it, and applies part of its changes', () => {
    const repo = createRepo()
    const before = Array.from({ length: 20 }, (_, index) => `row ${index + 1}`)
    const after = [...before]
    after[4] = 'row five'
    after[14] = 'row fifteen'
    const oldPath = 'drafts/my notes.md'
    const newPath = 'docs/Überblick.md'
    const original = `${before.join('\n')}\n`
    repo.write(oldPath, original)
    repo.write('docs/.keep', '')
    repo.git(['add', '-A'])
    repo.git(['commit', '-q', '-m', 'before'])
    repo.git(['mv', oldPath, newPath])
    repo.write(newPath, `${after.join('\n')}\n`)
    repo.git(['add', '-A'])

    const [diff] = parseDiff(repo.git(['diff', '--cached', '-M']))
    expect([diff.status, diff.oldPath, diff.path]).toEqual(['renamed', oldPath, newPath])
    expect(diff.hunks).toHaveLength(2)
    expect(buildHunkPatch(diff, [0, 1]).split('\n').slice(0, 6)).toEqual([
      'diff --git a/drafts/my notes.md "b/docs/\\303\\234berblick.md"',
      'rename from drafts/my notes.md',
      'rename to "docs/\\303\\234berblick.md"',
      `index ${diff.oldSha}..${diff.newSha} 100644`,
      '--- a/drafts/my notes.md\t',
      '+++ "b/docs/\\303\\234berblick.md"',
    ])
    const cases: Array<[string, number[], LineSelection[]]> = [
      ['both hunks', [0, 1], []],
      ['second hunk', [1], []],
      ['one deletion', [0, 1], [{ hunk: 0, lines: [0] }]],
      ['one addition', [0, 1], [{ hunk: 1, lines: [1] }]],
    ]
    for (const [label, hunks, picked] of cases) {
      expectStages(repo, newPath, original, diff, hunks, picked, label)
      expect(repo.git(['ls-files', '--', oldPath]).trim(), label).toBe('')
    }
  })

  test('carries a mode change along with the picked lines', () => {
    const repo = createRepo()
    const file = 'tool.sh'
    const original = 'one\ntwo\nthree\n'
    repo.write(file, original)
    repo.git(['add', '-A'])
    repo.git(['commit', '-q', '-m', 'before'])
    fs.chmodSync(path.join(repo.dir, file), 0o755)
    repo.write(file, 'one\nTWO\nthree\n')

    const [diff] = parseDiff(repo.git(['diff']))
    expect([diff.oldMode, diff.newMode]).toEqual(['100644', '100755'])
    expectStages(repo, file, original, diff, [0], [{ hunk: 0, lines: [2] }], 'only the addition')
    expect(repo.git(['show', `:${file}`])).toBe('one\ntwo\nTWO\nthree\n')
    expect(repo.git(['ls-files', '--stage', '--', file])).toMatch(/^100755 [0-9a-f]+ 0\ttool\.sh$/m)
  })
})

describe('regroupHunks', () => {
  /** Hunks without git's section headings, which `regroupHunks` does not work out. */
  const plain = (hunks: Hunk[]) => hunks.map(({ section: _section, ...rest }) => rest)

  test("makes git's hunks out of a diff of the whole file", () => {
    const repo = createRepo()
    const before = Array.from({ length: 60 }, (_, index) => `line ${String(index + 1).padStart(2, '0')}`)
    const after = [
      'new first line',
      ...before.slice(0, 5),
      'line 06 changed',
      ...before.slice(6, 8),
      'line 09 changed',
      ...before.slice(9, 20),
      ...before.slice(22, 40),
      'inserted A',
      'inserted B',
      ...before.slice(40, 59),
      'line 60 changed',
    ]
    repo.write('notes.txt', `${before.join('\n')}\n`)
    repo.git(['add', '-A'])
    repo.git(['commit', '-q', '-m', 'before'])
    repo.write('notes.txt', `${after.join('\n')}`)

    const [whole] = parseDiff(repo.git(['diff', '-U100000']))
    expect(whole.hunks).toHaveLength(1)
    for (const context of [0, 1, 2, 3, 5, 10, 100]) {
      const [expected] = parseDiff(repo.git(['diff', `-U${context}`]))
      expect(plain(regroupHunks(whole.hunks, context)), `${context} lines of context`).toEqual(plain(expected.hunks))
    }
  })

  test('regroups an added file and a deleted one', () => {
    const repo = createRepo()
    repo.write('gone.txt', 'a\nb\nc\n')
    repo.git(['add', '-A'])
    repo.git(['commit', '-q', '-m', 'before'])
    fs.rmSync(path.join(repo.dir, 'gone.txt'))
    repo.write('new.txt', 'x\ny\n')
    repo.git(['add', '-A'])
    for (const file of ['gone.txt', 'new.txt']) {
      const [whole] = parseDiff(repo.git(['diff', '--cached', '-U100000', '--', file]))
      const [expected] = parseDiff(repo.git(['diff', '--cached', '-U3', '--', file]))
      expect(plain(regroupHunks(whole.hunks, 3)), file).toEqual(plain(expected.hunks))
    }
  })

  test('has no hunks without changes', () => {
    expect(regroupHunks([hunk(1, 1, [context('a', 1), context('b', 2)])], 3)).toEqual([])
  })
})
