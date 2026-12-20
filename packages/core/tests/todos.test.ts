import { promises as fs } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { findTodoInLine, scanFileDiffsForTodos } from '../src/todoScan'
import { scanWorkingTreeTodos } from '../src/git/todos'
import { createTempRepo } from './helpers'

describe('findTodoInLine', () => {
  it('matches TODO comments across common comment syntaxes', () => {
    expect(findTodoInLine('// TODO: clean up')).toEqual({ column: 4, length: 4 })
    expect(findTodoInLine('/// TODO handle edge case')).toEqual({ column: 5, length: 4 })
    expect(findTodoInLine('const x = 1 // TODO(alice): remove')).toEqual({ column: 16, length: 4 })
    expect(findTodoInLine('/* TODO: refactor */')).toEqual({ column: 4, length: 4 })
    expect(findTodoInLine('  * TODO: follow up')).toEqual({ column: 5, length: 4 })
    expect(findTodoInLine('/* ok */ const y = 2 // TODO fix')).toEqual({ column: 25, length: 4 })
    expect(findTodoInLine('# TODO: python comment')).toEqual({ column: 3, length: 4 })
    expect(findTodoInLine('x = 1 # TODO inline python')).toEqual({ column: 9, length: 4 })
    expect(findTodoInLine('-- TODO: add index')).toEqual({ column: 4, length: 4 })
    expect(findTodoInLine('<!-- TODO: update docs -->')).toEqual({ column: 6, length: 4 })
    expect(findTodoInLine('; TODO: ini setting')).toEqual({ column: 3, length: 4 })
    expect(findTodoInLine('% TODO: latex note')).toEqual({ column: 3, length: 4 })
    expect(findTodoInLine('// todo: lowercase with colon')).toEqual({ column: 4, length: 4 })
    expect(findTodoInLine('// todo(dan): lowercase with scope')).toEqual({ column: 4, length: 4 })
    expect(findTodoInLine("// don't forget TODO here")).toEqual({ column: 17, length: 4 })
  })

  it('ignores non-comment code, string literals, URLs, prose todo, and other marker words', () => {
    expect(findTodoInLine('const TODO = "value"')).toBeNull()
    expect(findTodoInLine('const todoList = []')).toBeNull()
    expect(findTodoInLine('const msg = "// TODO: inside string"')).toBeNull()
    expect(findTodoInLine("const url = 'https://example.com/TODO'")).toBeNull()
    expect(findTodoInLine('https://example.com/TODO')).toBeNull()
    expect(findTodoInLine('const x = 1; TODO()')).toBeNull()
    expect(findTodoInLine('// render the todo item')).toBeNull()
    expect(findTodoInLine('// TODO_MAX_LIMIT is 500')).toBeNull()
    expect(findTodoInLine('// FIXME: broken')).toBeNull()
    expect(findTodoInLine('// HACK: workaround')).toBeNull()
    expect(findTodoInLine('// XXX: check')).toBeNull()
    expect(findTodoInLine('// NOTE: important')).toBeNull()
  })
})

describe('scanFileDiffsForTodos', () => {
  it('only inspects insert lines and skips context, deleted lines, and binary diffs', () => {
    const result = scanFileDiffsForTodos(
      [
        {
          path: 'src/app.ts',
          oldPath: 'src/app.ts',
          status: 'modified',
          binary: false,
          additions: 2,
          deletions: 1,
          isImage: false,
          truncated: false,
          hunks: [
            {
              oldStart: 1,
              oldLines: 3,
              newStart: 1,
              newLines: 4,
              lines: [
                { type: 'context', oldLineNumber: 1, newLineNumber: 1, text: '// TODO: pre-existing context', noNewline: false },
                { type: 'delete', oldLineNumber: 2, newLineNumber: null, text: '// TODO: removed line', noNewline: false },
                { type: 'insert', oldLineNumber: null, newLineNumber: 2, text: '// TODO: newly added line', noNewline: false },
                { type: 'insert', oldLineNumber: null, newLineNumber: 3, text: 'export const ok = true', noNewline: false },
                { type: 'context', oldLineNumber: 3, newLineNumber: 4, text: '// end', noNewline: false },
              ],
            },
          ],
        },
        {
          path: 'assets/logo.bin',
          oldPath: 'assets/logo.bin',
          status: 'modified',
          binary: true,
          additions: 0,
          deletions: 0,
          isImage: false,
          truncated: false,
          hunks: [],
        },
      ],
      'staged',
    )

    expect(result).toEqual({
      truncated: false,
      matches: [
        {
          path: 'src/app.ts',
          line: 2,
          column: 4,
          text: '// TODO: newly added line',
          source: 'staged',
        },
      ],
    })
  })
})

describe('scanWorkingTreeTodos', () => {
  it('detects TODOs only on added/changed lines across staged, unstaged, and untracked files', async () => {
    const r = await createTempRepo()
    await r.write(
      'existing.ts',
      ['// TODO: old untouched todo on line 1', 'export const a = 1', 'export const b = 2', '// TODO: deleted todo'].join('\n') + '\n',
    )
    await r.write('staged.py', 'def f():\n    return 1\n')
    await r.commit('initial')

    // Staged change introduces a TODO on line 2 and a FIXME (ignored).
    await r.write('staged.py', 'def f():\n    # TODO: optimize query\n    # FIXME: ignored marker\n    return 1\n')
    await r.git(['add', 'staged.py'])

    // Unstaged change leaves line 1's pre-existing TODO untouched, deletes line 4's TODO, and modifies line 3 to add a TODO.
    await r.write(
      'existing.ts',
      ['// TODO: old untouched todo on line 1', 'export const a = 1', 'export const b = 3 // TODO: handle zero'].join('\n') + '\n',
    )

    // Untracked text file with a TODO, plus an untracked binary file containing "TODO" bytes.
    await r.write('new-file.ts', 'export const x = 1\n// TODO: wire up\n')
    await fs.writeFile(path.join(r.dir, 'binary.dat'), Buffer.from([0x00, 0x01, ...Buffer.from('// TODO: binary')]))

    const all = await scanWorkingTreeTodos(r.repo)
    expect(all.truncated).toBe(false)
    expect(all.matches).toEqual([
      {
        path: 'staged.py',
        line: 2,
        column: 7,
        text: '    # TODO: optimize query',
        source: 'staged',
      },
      {
        path: 'existing.ts',
        line: 3,
        column: 23,
        text: 'export const b = 3 // TODO: handle zero',
        source: 'unstaged',
      },
      {
        path: 'new-file.ts',
        line: 2,
        column: 4,
        text: '// TODO: wire up',
        source: 'untracked',
      },
    ])

    const stagedOnly = await scanWorkingTreeTodos(r.repo, { scope: 'staged' })
    expect(stagedOnly.matches).toHaveLength(1)
    expect(stagedOnly.matches[0]?.path).toBe('staged.py')

    const unstagedOnly = await scanWorkingTreeTodos(r.repo, { scope: 'unstaged' })
    expect(unstagedOnly.matches.map((m) => [m.path, m.source])).toEqual([
      ['existing.ts', 'unstaged'],
      ['new-file.ts', 'untracked'],
    ])
  })

  it('caps results at maxMatches and reports truncation', async () => {
    const r = await createTempRepo()
    await r.write('a.ts', 'const x = 1\n')
    await r.commit('initial')
    await r.write('a.ts', '// TODO: one\n// TODO: two\n// TODO: three\n')

    const limited = await scanWorkingTreeTodos(r.repo, { maxMatches: 2 })
    expect(limited.truncated).toBe(true)
    expect(limited.matches).toHaveLength(2)
    expect(limited.matches.map((m) => m.line)).toEqual([1, 2])
  })
})
