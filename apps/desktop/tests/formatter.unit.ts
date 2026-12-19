import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import {
  EXTENSION_FORMATTERS,
  findRepoLocalPrettierDir,
  findRepoLocalPrettierDirs,
  formatDocument,
  formattersForPath,
  resolveRepoFilePath,
} from '../src/main/formatter'
import { isFormatDocumentShortcut, noFormatterDetail } from '../src/renderer/src/components/code/editorFormat'
import { normalizeEditorText } from '../src/renderer/src/util/fileText'

const tempDirs: string[] = []

function makeTempDir(prefix = 'opengit-formatter-test-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function writeFile(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, content, 'utf8')
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('formatter extension table and path validation', () => {
  const EXPECTED_PRETTIER_EXTENSIONS = [
    '.js',
    '.jsx',
    '.ts',
    '.tsx',
    '.json',
    '.css',
    '.scss',
    '.less',
    '.html',
    '.md',
    '.mdx',
    '.yaml',
    '.yml',
    '.graphql',
  ]

  test('maps all 14 Prettier extensions case-insensitively and returns empty for unsupported extensions', () => {
    expect(Object.keys(EXTENSION_FORMATTERS).sort()).toEqual([...EXPECTED_PRETTIER_EXTENSIONS].sort())
    for (const ext of EXPECTED_PRETTIER_EXTENSIONS) {
      expect(formattersForPath(`src/example${ext}`)).toEqual(['prettier'])
      expect(formattersForPath(`src/EXAMPLE${ext.toUpperCase()}`)).toEqual(['prettier'])
    }
    for (const unsupported of ['notes.txt', 'script.py', 'main.go', 'lib.rs', 'Makefile', '.gitignore']) {
      expect(formattersForPath(unsupported)).toEqual([])
    }
  })

  test('validates file paths remain inside the repository root', () => {
    const repo = makeTempDir()
    expect(resolveRepoFilePath(repo, 'src/index.ts')).toEqual({
      repoRoot: path.resolve(repo),
      fullPath: path.resolve(repo, 'src/index.ts'),
    })
    expect(resolveRepoFilePath(repo, '')).toBeNull()
    expect(resolveRepoFilePath(repo, '.')).toBeNull()
    expect(resolveRepoFilePath(repo, '../outside.ts')).toBeNull()
    expect(resolveRepoFilePath(repo, path.resolve(repo, '../outside.ts'))).toBeNull()
    expect(resolveRepoFilePath(repo, 'bad\0file.ts')).toBeNull()
  })
})

describe('repo-local Prettier discovery', () => {
  test('walks upward from nested file to repo root and stops at the repo root boundary', () => {
    const parent = makeTempDir()
    // An unrelated prettier above the repository root must never be picked up.
    writeFile(path.join(parent, 'node_modules', 'prettier', 'package.json'), JSON.stringify({ name: 'prettier', main: 'index.js' }))

    const repo = path.join(parent, 'my-repo')
    const nestedFile = path.join(repo, 'packages', 'web', 'src', 'App.tsx')
    writeFile(nestedFile, 'export const x=1\n')

    // No repo-local prettier inside repo yet: must NOT escape to parent/node_modules/prettier.
    expect(findRepoLocalPrettierDir(nestedFile, repo)).toBeNull()

    // Repo root prettier is discovered.
    const rootPrettier = path.join(repo, 'node_modules', 'prettier')
    writeFile(path.join(rootPrettier, 'package.json'), JSON.stringify({ name: 'prettier', main: 'index.js' }))
    expect(findRepoLocalPrettierDir(nestedFile, repo)).toBe(rootPrettier)

    // Closer workspace prettier takes priority over repo root prettier.
    const pkgPrettier = path.join(repo, 'packages', 'web', 'node_modules', 'prettier')
    writeFile(path.join(pkgPrettier, 'package.json'), JSON.stringify({ name: 'prettier', main: 'index.js' }))
    expect(findRepoLocalPrettierDir(nestedFile, repo)).toBe(pkgPrettier)
    expect(findRepoLocalPrettierDirs(nestedFile, repo)).toEqual([pkgPrettier, rootPrettier])
  })
})

describe('formatDocument resolution and execution', () => {
  test('prefers repo-local CommonJS (sync) Prettier over bundled Prettier without writing to disk', async () => {
    const repo = makeTempDir()
    const filePath = 'src/app.ts'
    const diskContent = 'const   x=1;\n'
    writeFile(path.join(repo, filePath), diskContent)
    writeFile(path.join(repo, '.prettierrc'), JSON.stringify({ singleQuote: true, semi: false }))

    // Simulate a Prettier v2-style synchronous CommonJS package in repo node_modules.
    writeFile(
      path.join(repo, 'node_modules', 'prettier', 'package.json'),
      JSON.stringify({ name: 'prettier', version: '2.8.8', main: 'index.js' }),
    )
    writeFile(
      path.join(repo, 'node_modules', 'prettier', 'index.js'),
      `module.exports = {
        resolveConfig: async () => ({ marker: 'from-repo-config' }),
        format: (src, opts) => '// repo-cjs:' + opts.marker + '\\n' + src.trim() + '\\n',
      }\n`,
    )

    const result = await formatDocument(repo, filePath, 'const   y=2;\n')
    expect(result).toEqual({
      status: 'formatted',
      text: '// repo-cjs:from-repo-config\nconst   y=2;\n',
      formatter: 'prettier',
      source: 'repo-local',
    })
    // Disk content must remain completely untouched.
    expect(readFileSync(path.join(repo, filePath), 'utf8')).toBe(diskContent)
  })

  test('prefers nearest workspace ESM (async) Prettier over repo-root and bundled Prettier', async () => {
    const repo = makeTempDir()
    const filePath = 'packages/ui/src/Button.tsx'
    writeFile(path.join(repo, filePath), 'export const Button=()=>null\n')

    // Repo root prettier
    writeFile(
      path.join(repo, 'node_modules', 'prettier', 'package.json'),
      JSON.stringify({ name: 'prettier', main: 'index.cjs' }),
    )
    writeFile(
      path.join(repo, 'node_modules', 'prettier', 'index.cjs'),
      `module.exports = { format: async (src) => '// root\\n' + src }\n`,
    )

    // Closer workspace ESM prettier
    writeFile(
      path.join(repo, 'packages', 'ui', 'node_modules', 'prettier', 'package.json'),
      JSON.stringify({ name: 'prettier', type: 'module', exports: { '.': { import: './index.mjs' } } }),
    )
    writeFile(
      path.join(repo, 'packages', 'ui', 'node_modules', 'prettier', 'index.mjs'),
      `export async function format(src, opts) { return '// workspace-esm:' + opts.filepath.endsWith('Button.tsx') + '\\n' + src }\n`,
    )

    const result = await formatDocument(repo, filePath, 'const a=1\n')
    expect(result).toEqual({
      status: 'formatted',
      text: '// workspace-esm:true\nconst a=1\n',
      formatter: 'prettier',
      source: 'repo-local',
    })
  })

  test('falls back to bundled Prettier, applies repo .prettierrc, and picks up config edits without cache staleness', async () => {
    const repo = makeTempDir()
    const filePath = 'src/index.ts'
    const original = 'const   greeting="hello";\n'
    writeFile(path.join(repo, filePath), original)
    writeFile(path.join(repo, '.prettierrc'), JSON.stringify({ semi: false, singleQuote: true }))

    const first = await formatDocument(repo, filePath, original)
    expect(first).toEqual({
      status: 'formatted',
      text: "const greeting = 'hello'\n",
      formatter: 'prettier',
      source: 'bundled',
    })

    // Update .prettierrc and ensure the new config applies immediately (no stale cache).
    writeFile(path.join(repo, '.prettierrc'), JSON.stringify({ semi: true, singleQuote: false }))
    const second = await formatDocument(repo, filePath, original)
    expect(second).toEqual({
      status: 'formatted',
      text: 'const greeting = "hello";\n',
      formatter: 'prettier',
      source: 'bundled',
    })

    // Disk file must remain untouched.
    expect(readFileSync(path.join(repo, filePath), 'utf8')).toBe(original)

    // CRLF Prettier output normalizes cleanly to LF for the editor buffer.
    writeFile(path.join(repo, '.prettierrc'), JSON.stringify({ endOfLine: 'crlf', semi: true }))
    const crlfResult = await formatDocument(repo, filePath, 'const a=1\nconst b=2\n')
    expect(crlfResult.status).toBe('formatted')
    if (crlfResult.status === 'formatted') {
      expect(crlfResult.text).toBe('const a = 1;\r\nconst b = 2;\r\n')
      expect(normalizeEditorText(crlfResult.text)).toBe('const a = 1;\nconst b = 2;\n')
    }
  })

  test('formats valid content across all 14 Prettier-supported extensions using bundled fallback', async () => {
    const repo = makeTempDir()
    const samples: readonly (readonly [string, string, string])[] = [
      ['a.js', 'const a=1', 'const a = 1;\n'],
      ['a.jsx', 'const el=<div  id="x"/>', 'const el = <div id="x" />;\n'],
      ['a.ts', 'const a:number=1', 'const a: number = 1;\n'],
      ['a.tsx', 'const el:JSX.Element=<span  />', 'const el: JSX.Element = <span />;\n'],
      ['a.json', '{"b":1,"a":2}', '{ "b": 1, "a": 2 }\n'],
      ['a.css', 'body{color:red}', 'body {\n  color: red;\n}\n'],
      ['a.scss', '$c:red;body{color:$c}', '$c: red;\nbody {\n  color: $c;\n}\n'],
      ['a.less', '@c:red;body{color:@c}', '@c: red;\nbody {\n  color: @c;\n}\n'],
      ['a.html', '<div   class="a">hi</div>', '<div class="a">hi</div>\n'],
      ['a.md', '#   Title\n\n-   item', '# Title\n\n- item\n'],
      ['a.mdx', '#  Title\n\n<Box  />', '# Title\n\n<Box />\n'],
      ['a.yaml', 'a:   1\nb:   2', 'a: 1\nb: 2\n'],
      ['a.yml', 'a:   1\nb:   2', 'a: 1\nb: 2\n'],
      ['a.graphql', 'type   Query{hello:String}', 'type Query {\n  hello: String\n}\n'],
    ]

    for (const [file, input, expected] of samples) {
      const result = await formatDocument(repo, file, input)
      expect(result).toEqual({
        status: 'formatted',
        text: expected,
        formatter: 'prettier',
        source: 'bundled',
      })
    }
  })

  test('returns no-formatter for unsupported extensions and when neither repo-local nor bundled Prettier is available', async () => {
    const repo = makeTempDir()
    expect(await formatDocument(repo, 'notes.txt', 'hello   world\n')).toEqual({ status: 'no-formatter' })
    expect(await formatDocument(repo, 'script.py', 'x=1\n')).toEqual({ status: 'no-formatter' })
    expect(
      await formatDocument(repo, 'src/app.ts', 'const x=1\n', {
        loadBundledPrettier: async () => null,
      }),
    ).toEqual({ status: 'no-formatter' })
  })

  test('returns structured error for syntax errors, invalid .prettierrc, and escaping paths', async () => {
    const repo = makeTempDir()

    const syntaxError = await formatDocument(repo, 'broken.ts', 'const x = (\n')
    expect(syntaxError.status).toBe('error')
    if (syntaxError.status === 'error') {
      expect(syntaxError.message).toMatch(/Unexpected token|Expression expected/i)
    }

    const escaping = await formatDocument(repo, '../outside.ts', 'const x = 1\n')
    expect(escaping.status).toBe('error')

    writeFile(path.join(repo, '.prettierrc'), '{ invalid json')
    const badConfig = await formatDocument(repo, 'valid.ts', 'const x = 1\n')
    expect(badConfig.status).toBe('error')
  })
})

describe('editor Format Document shortcut and toast helpers', () => {
  test('matches Option+Shift+F on macOS (remapped character) and Alt+Shift+F on Linux/Windows', () => {
    // macOS US layout: Option+Shift+F produces 'Ï' with code 'KeyF'
    expect(
      isFormatDocumentShortcut({ key: 'Ï', code: 'KeyF', altKey: true, shiftKey: true, metaKey: false, ctrlKey: false }),
    ).toBe(true)
    // Standard Alt+Shift+F
    expect(
      isFormatDocumentShortcut({ key: 'F', code: 'KeyF', altKey: true, shiftKey: true, metaKey: false, ctrlKey: false }),
    ).toBe(true)
    expect(
      isFormatDocumentShortcut({ key: 'f', code: '', altKey: true, shiftKey: true, metaKey: false, ctrlKey: false }),
    ).toBe(true)

    // Must not match with extra or missing modifiers
    expect(
      isFormatDocumentShortcut({ key: 'F', code: 'KeyF', altKey: true, shiftKey: false, metaKey: false, ctrlKey: false }),
    ).toBe(false)
    expect(
      isFormatDocumentShortcut({ key: 'F', code: 'KeyF', altKey: false, shiftKey: true, metaKey: false, ctrlKey: false }),
    ).toBe(false)
    expect(
      isFormatDocumentShortcut({ key: 'F', code: 'KeyF', altKey: true, shiftKey: true, metaKey: true, ctrlKey: false }),
    ).toBe(false)
    expect(
      isFormatDocumentShortcut({ key: 'F', code: 'KeyF', altKey: true, shiftKey: true, metaKey: false, ctrlKey: true }),
    ).toBe(false)

    // Must not falsely match another ASCII letter even if physical key is KeyF (e.g. non-QWERTY layout)
    expect(
      isFormatDocumentShortcut({ key: 'U', code: 'KeyF', altKey: true, shiftKey: true, metaKey: false, ctrlKey: false }),
    ).toBe(false)
  })

  test('formats informative no-formatter detail messages', () => {
    expect(noFormatterDetail('docs/notes.txt')).toBe('No formatter is available for .txt files.')
    expect(noFormatterDetail('script.PY')).toBe('No formatter is available for .py files.')
    expect(noFormatterDetail('Makefile')).toBe('No formatter is available for this file.')
    expect(noFormatterDetail('.gitignore')).toBe('No formatter is available for this file.')
  })
})
