import { mkdtempSync, promises as fs, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { copyPath, createDirectory, deletePath, listWorktreeDirectory, listWorktreeEntries, renamePath, resolveWorktreePath } from '../src/main/fileExplorer'
import { useUi } from '../src/renderer/src/state/uiStore'
import { buildWorktreeTree, explorerEntryTooltip, filterWorktreeEntries, rebasePath, symlinkTooltip } from '../src/renderer/src/util/explorerTree'
import { isDraftDirty } from '../src/renderer/src/util/fileText'

vi.mock('@renderer/api/client', () => ({ api: {}, errorMessage: (error: Error) => error.message }))
const { syncClipboardAfterDelete, syncClipboardAfterRename } = await import('@renderer/state/actions/explorer')

const tempDirs: string[] = []

async function makeTempWorktree(): Promise<string> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'opengit-explorer-unit-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.restoreAllMocks()
  useUi.getState().setExplorerClipboard(null)
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('fileExplorer main operations', () => {
  it('validates worktree paths and blocks traversal or .git access', async () => {
    const root = await makeTempWorktree()
    expect(() => resolveWorktreePath(root, '')).toThrow()
    expect(() => resolveWorktreePath(root, '../escape.txt')).toThrow()
    expect(() => resolveWorktreePath(root, 'src/../../escape.txt')).toThrow()
    expect(() => resolveWorktreePath(root, '.git/config')).toThrow()
    expect(() => resolveWorktreePath(root, '.git')).toThrow()
    const ok = resolveWorktreePath(root, '\\src\\app.ts/')
    expect(ok.relative).toBe('src/app.ts')
    expect(ok.target).toBe(path.join(path.resolve(root), 'src', 'app.ts'))
  })

  it('lists files and empty folders including ignored files and lazy ignored dirs while skipping .git', async () => {
    const root = await makeTempWorktree()
    await fs.mkdir(path.join(root, '.git', 'objects'), { recursive: true })
    await fs.writeFile(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    await fs.mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true })
    await fs.writeFile(path.join(root, 'node_modules', 'pkg', 'index.js'), 'x')
    await fs.mkdir(path.join(root, 'src', 'empty-dir'), { recursive: true })
    await fs.writeFile(path.join(root, 'src', 'main.ts'), 'export {}\n')
    await fs.writeFile(path.join(root, 'ignored.log'), 'ignored')
    await fs.writeFile(path.join(root, 'README.md'), '# hi\n')

    const ignoredPaths = {
      dirs: new Set(['node_modules']),
      files: new Set(['ignored.log']),
    }

    const withIgnored = await listWorktreeEntries(root, { ignoredPaths })
    expect(withIgnored).toEqual([
      { path: 'ignored.log', kind: 'file', ignored: true },
      { path: 'node_modules', kind: 'dir', ignored: true, lazy: true },
      { path: 'README.md', kind: 'file' },
      { path: 'src', kind: 'dir' },
      { path: 'src/empty-dir', kind: 'dir' },
      { path: 'src/main.ts', kind: 'file' },
    ])

    const withoutIgnored = await listWorktreeEntries(root, {
      ignoredPaths,
      includeIgnored: false,
    })
    expect(withoutIgnored).toEqual([
      { path: 'README.md', kind: 'file' },
      { path: 'src', kind: 'dir' },
      { path: 'src/empty-dir', kind: 'dir' },
      { path: 'src/main.ts', kind: 'file' },
    ])
  })

  it('lists single-level directory children lazily, blocks traversal and .git, and respects maxEntries', async () => {
    const root = await makeTempWorktree()
    await fs.mkdir(path.join(root, 'node_modules', 'pkg', 'nested'), { recursive: true })
    await fs.mkdir(path.join(root, 'node_modules', '.git'), { recursive: true })
    await fs.writeFile(path.join(root, 'node_modules', '.git', 'HEAD'), 'ref: refs/heads/main\n')
    await fs.writeFile(path.join(root, 'node_modules', 'pkg', 'index.js'), 'export {}\n')
    await fs.writeFile(path.join(root, 'node_modules', '.yarn-integrity'), 'ok\n')
    await fs.mkdir(path.join(root, 'empty-ignored'), { recursive: true })

    const level1 = await listWorktreeDirectory(root, 'node_modules')
    expect(level1).toEqual([
      { path: 'node_modules/.yarn-integrity', kind: 'file', ignored: true },
      { path: 'node_modules/pkg', kind: 'dir', ignored: true, lazy: true },
    ])

    const level2 = await listWorktreeDirectory(root, 'node_modules/pkg')
    expect(level2).toEqual([
      { path: 'node_modules/pkg/index.js', kind: 'file', ignored: true },
      { path: 'node_modules/pkg/nested', kind: 'dir', ignored: true, lazy: true },
    ])

    expect(await listWorktreeDirectory(root, 'empty-ignored')).toEqual([])
    expect(await listWorktreeDirectory(root, 'node_modules', { maxEntries: 1 })).toEqual([
      { path: 'node_modules/.yarn-integrity', kind: 'file', ignored: true },
    ])

    await expect(listWorktreeDirectory(root, '')).rejects.toThrow()
    await expect(listWorktreeDirectory(root, '../escape')).rejects.toThrow()
    await expect(listWorktreeDirectory(root, '.git')).rejects.toThrow()
    await expect(listWorktreeDirectory(root, '.git/objects')).rejects.toThrow()
    await expect(listWorktreeDirectory(root, 'node_modules/.git')).rejects.toThrow()
  })

  it('classifies file, directory, chained, external, ignored, broken, and cyclic symlinks and traverses lazily', async () => {
    const root = await makeTempWorktree()
    const external = await makeTempWorktree()
    await fs.mkdir(path.join(external, '.git'), { recursive: true })
    await fs.writeFile(path.join(external, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    await fs.mkdir(path.join(external, 'nested'), { recursive: true })
    await fs.writeFile(path.join(external, 'nested', 'deep.ts'), 'export const deep = true\n')
    await fs.writeFile(path.join(external, 'note.md'), '# External\n')

    await fs.mkdir(path.join(root, 'src'), { recursive: true })
    await fs.writeFile(path.join(root, 'src', 'app.ts'), 'export const a = 1\n')
    await fs.writeFile(path.join(root, 'README.md'), '# Root\n')
    await fs.mkdir(path.join(root, 'node_modules'), { recursive: true })
    await fs.mkdir(path.join(root, 'packages', 'ui'), { recursive: true })
    await fs.writeFile(path.join(root, 'packages', 'ui', 'index.ts'), 'export {}\n')

    await fs.symlink('README.md', path.join(root, 'readme-link.md'))
    await fs.symlink('readme-link.md', path.join(root, 'chained-readme.md'))
    await fs.symlink('src', path.join(root, 'src-link'))
    await fs.symlink('src-link', path.join(root, 'chained-src'))
    await fs.symlink(external, path.join(root, 'ext-link'))
    await fs.symlink('.', path.join(root, 'cycle-link'))
    await fs.symlink('missing.txt', path.join(root, 'broken-link'))
    await fs.symlink('loop-b', path.join(root, 'loop-a'))
    await fs.symlink('loop-a', path.join(root, 'loop-b'))
    await fs.symlink('src', path.join(root, 'ign-dir-link'))
    await fs.symlink('README.md', path.join(root, 'ign-file-link'))
    await fs.symlink('../packages/ui', path.join(root, 'node_modules', 'ui'))

    // Git reports ignored symlinks (including directory symlinks) without a trailing slash.
    const ignoredPaths = {
      dirs: new Set(['node_modules']),
      files: new Set(['ign-dir-link', 'ign-file-link']),
    }

    const entries = await listWorktreeEntries(root, { ignoredPaths })
    const byPath = new Map(entries.map((entry) => [entry.path, entry]))

    expect(byPath.get('readme-link.md')).toEqual({
      path: 'readme-link.md',
      kind: 'file',
      symlink: true,
      symlinkTarget: 'README.md',
    })
    expect(byPath.get('chained-readme.md')).toEqual({
      path: 'chained-readme.md',
      kind: 'file',
      symlink: true,
      symlinkTarget: 'readme-link.md',
    })
    expect(byPath.get('src-link')).toEqual({
      path: 'src-link',
      kind: 'dir',
      lazy: true,
      symlink: true,
      symlinkTarget: 'src',
    })
    expect(byPath.get('chained-src')).toEqual({
      path: 'chained-src',
      kind: 'dir',
      lazy: true,
      symlink: true,
      symlinkTarget: 'src-link',
    })
    expect(byPath.get('ext-link')).toEqual({
      path: 'ext-link',
      kind: 'dir',
      lazy: true,
      symlink: true,
      symlinkTarget: external,
    })
    expect(byPath.get('cycle-link')).toEqual({
      path: 'cycle-link',
      kind: 'dir',
      lazy: true,
      symlink: true,
      symlinkTarget: '.',
    })
    expect(byPath.get('broken-link')).toEqual({
      path: 'broken-link',
      kind: 'file',
      symlink: true,
      brokenSymlink: true,
      symlinkTarget: 'missing.txt',
    })
    expect(byPath.get('loop-a')).toEqual({
      path: 'loop-a',
      kind: 'file',
      symlink: true,
      brokenSymlink: true,
      symlinkTarget: 'loop-b',
    })
    expect(byPath.get('ign-dir-link')).toEqual({
      path: 'ign-dir-link',
      kind: 'dir',
      ignored: true,
      lazy: true,
      symlink: true,
      symlinkTarget: 'src',
    })
    expect(byPath.get('ign-file-link')).toEqual({
      path: 'ign-file-link',
      kind: 'file',
      ignored: true,
      symlink: true,
      symlinkTarget: 'README.md',
    })

    // Symlinked directories must not be eagerly traversed.
    expect(byPath.has('src-link/app.ts')).toBe(false)
    expect(byPath.has('ext-link/note.md')).toBe(false)
    expect(byPath.has('cycle-link/README.md')).toBe(false)

    // Hiding ignored entries omits ignored file and directory symlinks.
    const withoutIgnored = await listWorktreeEntries(root, { ignoredPaths, includeIgnored: false })
    expect(withoutIgnored.some((entry) => entry.path === 'ign-dir-link' || entry.path === 'ign-file-link')).toBe(false)

    // Lazy listing of a non-ignored external symlink omits ignored flag, marks nested dirs lazy, and skips .git.
    const extChildren = await listWorktreeDirectory(root, 'ext-link', { ignored: false })
    expect(extChildren).toEqual([
      { path: 'ext-link/nested', kind: 'dir', lazy: true },
      { path: 'ext-link/note.md', kind: 'file' },
    ])
    const extNested = await listWorktreeDirectory(root, 'ext-link/nested', { ignored: false })
    expect(extNested).toEqual([{ path: 'ext-link/nested/deep.ts', kind: 'file' }])
    await expect(listWorktreeDirectory(root, 'ext-link/.git', { ignored: false })).rejects.toThrow()

    // Lazy listing of an ignored directory defaults to ignored and expands symlinked child packages as ignored folders.
    const nmChildren = await listWorktreeDirectory(root, 'node_modules')
    expect(nmChildren).toEqual([
      { path: 'node_modules/ui', kind: 'dir', ignored: true, lazy: true, symlink: true, symlinkTarget: '../packages/ui' },
    ])
    const uiChildren = await listWorktreeDirectory(root, 'node_modules/ui')
    expect(uiChildren).toEqual([{ path: 'node_modules/ui/index.ts', kind: 'file', ignored: true }])

    // Lazy listing of a cycle lists one level cleanly without looping.
    const cycleChildren = await listWorktreeDirectory(root, 'cycle-link', { ignored: false })
    expect(cycleChildren.some((entry) => entry.path === 'cycle-link/README.md')).toBe(true)

    // Deleting a symlink removes only the link, preserving its target.
    await deletePath(root, 'ext-link')
    await expect(fs.lstat(path.join(root, 'ext-link'))).rejects.toThrow()
    expect(await fs.readFile(path.join(external, 'note.md'), 'utf8')).toBe('# External\n')

    await deletePath(root, 'readme-link.md')
    await expect(fs.lstat(path.join(root, 'readme-link.md'))).rejects.toThrow()
    expect(await fs.readFile(path.join(root, 'README.md'), 'utf8')).toBe('# Root\n')
  })

  it('creates directories, renames/moves files and folders, handles case-only renames, copies with suffixing, and deletes', async () => {
    const root = await makeTempWorktree()
    await createDirectory(root, 'src/components')
    await fs.writeFile(path.join(root, 'src', 'components', 'Button.tsx'), 'export const Button = 1\n')

    await expect(createDirectory(root, 'src/components')).rejects.toThrow('already exists')

    // Copy in place generates `Button copy.tsx` and `Button copy 2.tsx`.
    const copy1 = await copyPath(root, 'src/components/Button.tsx', 'src/components/Button.tsx')
    expect(copy1).toBe('src/components/Button copy.tsx')
    const copy2 = await copyPath(root, 'src/components/Button.tsx', 'src/components/Button.tsx')
    expect(copy2).toBe('src/components/Button copy 2.tsx')

    // Copy folder to another directory.
    const copiedDir = await copyPath(root, 'src/components', 'src/ui')
    expect(copiedDir).toBe('src/ui')
    expect(await fs.readFile(path.join(root, 'src', 'ui', 'Button.tsx'), 'utf8')).toBe('export const Button = 1\n')

    // Rename & case-only rename.
    await renamePath(root, 'src/ui/Button.tsx', 'src/ui/button.tsx')
    const uiFiles = await fs.readdir(path.join(root, 'src', 'ui'))
    expect(uiFiles).toContain('button.tsx')

    // Move file into new parent directory.
    await renamePath(root, 'src/ui/button.tsx', 'lib/button.tsx')
    expect(await fs.readFile(path.join(root, 'lib', 'button.tsx'), 'utf8')).toBe('export const Button = 1\n')

    // Prevent moving folder into itself.
    await expect(renamePath(root, 'src', 'src/sub')).rejects.toThrow('into itself')

    // Delete directory recursively.
    await deletePath(root, 'src/ui')
    await expect(fs.lstat(path.join(root, 'src', 'ui'))).rejects.toThrow()
  })

  it('copies files and nested folders (including dotfiles) across repositories with collision suffixing and .git exclusion', async () => {
    const repoA = await makeTempWorktree()
    const repoB = await makeTempWorktree()

    await fs.mkdir(path.join(repoA, '.agents', 'skills', 'spec-driven-development', 'references'), { recursive: true })
    await fs.mkdir(path.join(repoA, '.agents', 'skills', 'spec-driven-development', '.git'), { recursive: true })
    await fs.writeFile(path.join(repoA, '.agents', 'skills', 'spec-driven-development', '.git', 'HEAD'), 'ref: refs/heads/main\n')
    await fs.writeFile(path.join(repoA, '.agents', 'skills', 'spec-driven-development', 'SKILL.md'), '# Skill\n')
    await fs.writeFile(path.join(repoA, '.agents', 'skills', 'spec-driven-development', 'references', 'spec-template.md'), '# Template\n')
    await fs.writeFile(path.join(repoA, '.env'), 'SECRET=1\n')
    await fs.writeFile(path.join(repoA, 'README.md'), '# Repo A\n')

    await fs.writeFile(path.join(repoB, 'README.md'), '# Repo B\n')
    await fs.writeFile(path.join(repoB, '.env'), 'EXISTING=1\n')
    await fs.mkdir(path.join(repoB, 'skills'), { recursive: true })

    // Copy nested folder into another repo's folder; nested .git must be excluded and source preserved.
    const copiedFolder = await copyPath(
      repoA,
      '.agents/skills/spec-driven-development',
      'skills/spec-driven-development',
      repoB,
    )
    expect(copiedFolder).toBe('skills/spec-driven-development')
    expect(await fs.readFile(path.join(repoB, 'skills', 'spec-driven-development', 'SKILL.md'), 'utf8')).toBe('# Skill\n')
    expect(
      await fs.readFile(path.join(repoB, 'skills', 'spec-driven-development', 'references', 'spec-template.md'), 'utf8'),
    ).toBe('# Template\n')
    await expect(fs.lstat(path.join(repoB, 'skills', 'spec-driven-development', '.git'))).rejects.toThrow()
    expect(await fs.readFile(path.join(repoA, '.agents', 'skills', 'spec-driven-development', 'SKILL.md'), 'utf8')).toBe('# Skill\n')

    // Second copy onto the same destination folder generates a non-colliding `copy` suffix.
    const copiedFolderAgain = await copyPath(
      repoA,
      '.agents/skills/spec-driven-development',
      'skills/spec-driven-development',
      repoB,
    )
    expect(copiedFolderAgain).toBe('skills/spec-driven-development copy')
    expect(await fs.readFile(path.join(repoB, 'skills', 'spec-driven-development copy', 'SKILL.md'), 'utf8')).toBe('# Skill\n')

    // Copy file onto an existing name in repo B preserves existing file and suffixes the copy.
    const copiedReadme = await copyPath(repoA, 'README.md', 'README.md', repoB)
    expect(copiedReadme).toBe('README copy.md')
    expect(await fs.readFile(path.join(repoB, 'README.md'), 'utf8')).toBe('# Repo B\n')
    expect(await fs.readFile(path.join(repoB, 'README copy.md'), 'utf8')).toBe('# Repo A\n')

    // Dotfiles without another dot keep extensionless suffixing across repos.
    const copiedEnv = await copyPath(repoA, '.env', '.env', repoB)
    expect(copiedEnv).toBe('.env copy')
    expect(await fs.readFile(path.join(repoB, '.env'), 'utf8')).toBe('EXISTING=1\n')
    expect(await fs.readFile(path.join(repoB, '.env copy'), 'utf8')).toBe('SECRET=1\n')

    // Path traversal and .git paths are rejected on both source and destination repos.
    await expect(copyPath(repoA, '../escape.txt', 'escape.txt', repoB)).rejects.toThrow()
    await expect(copyPath(repoA, 'README.md', '../escape.txt', repoB)).rejects.toThrow()
    await expect(copyPath(repoA, '.git/HEAD', 'HEAD', repoB)).rejects.toThrow()
    await expect(copyPath(repoA, 'README.md', '.git/README.md', repoB)).rejects.toThrow()
    await expect(copyPath(repoA, 'sub/.git', 'out', repoB)).rejects.toThrow()

    // Reject copying a folder into a nested repository inside itself.
    const nestedRepo = path.join(repoA, '.agents', 'skills', 'spec-driven-development', 'nested-repo')
    await fs.mkdir(nestedRepo, { recursive: true })
    await expect(
      copyPath(repoA, '.agents/skills/spec-driven-development', 'spec-driven-development', nestedRepo),
    ).rejects.toThrow('into itself')
  })

  it('moves files and folders across repositories, rejects collisions/self-nesting, and falls back on EXDEV', async () => {
    const repoA = await makeTempWorktree()
    const repoB = await makeTempWorktree()

    await fs.mkdir(path.join(repoA, 'pkg', 'sub'), { recursive: true })
    await fs.writeFile(path.join(repoA, 'pkg', 'sub', 'index.ts'), 'export const v = 1\n')
    await fs.writeFile(path.join(repoA, 'notes.txt'), 'from A\n')
    await fs.writeFile(path.join(repoA, 'conflict.txt'), 'A\n')
    await fs.writeFile(path.join(repoB, 'conflict.txt'), 'B\n')

    // Collision in repo B fails without modifying either repo.
    await expect(renamePath(repoA, 'conflict.txt', 'conflict.txt', repoB)).rejects.toThrow('already exists')
    expect(await fs.readFile(path.join(repoA, 'conflict.txt'), 'utf8')).toBe('A\n')
    expect(await fs.readFile(path.join(repoB, 'conflict.txt'), 'utf8')).toBe('B\n')

    // Reject moving a folder into a nested repository inside itself.
    const nestedRepo = path.join(repoA, 'pkg', 'nested-repo')
    await fs.mkdir(nestedRepo, { recursive: true })
    await expect(renamePath(repoA, 'pkg', 'pkg', nestedRepo)).rejects.toThrow('into itself')
    await fs.rm(nestedRepo, { recursive: true, force: true })

    // Move folder from repo A to repo B.
    await renamePath(repoA, 'pkg', 'imported/pkg', repoB)
    await expect(fs.lstat(path.join(repoA, 'pkg'))).rejects.toThrow()
    expect(await fs.readFile(path.join(repoB, 'imported', 'pkg', 'sub', 'index.ts'), 'utf8')).toBe('export const v = 1\n')

    // EXDEV cross-device fallback copies and removes source cleanly.
    const exdevError = Object.assign(new Error('cross-device link not permitted'), { code: 'EXDEV' })
    const renameSpy = vi.spyOn(fs, 'rename').mockRejectedValueOnce(exdevError)
    await renamePath(repoA, 'notes.txt', 'docs/notes.txt', repoB)
    expect(renameSpy).toHaveBeenCalledTimes(1)
    await expect(fs.lstat(path.join(repoA, 'notes.txt'))).rejects.toThrow()
    expect(await fs.readFile(path.join(repoB, 'docs', 'notes.txt'), 'utf8')).toBe('from A\n')
  })

  it('rebases and clears shared explorer clipboard only for matching source repository operations', () => {
    useUi.getState().setExplorerClipboard({
      mode: 'copy',
      repoPath: '/repos/alpha',
      repoName: 'alpha',
      path: 'skills/spec/SKILL.md',
      kind: 'file',
    })

    // Rename in another repo must not touch clipboard.
    syncClipboardAfterRename('/repos/beta', 'skills', 'guides')
    expect(useUi.getState().explorerClipboard?.path).toBe('skills/spec/SKILL.md')

    // Rename of an ancestor folder in the source repo rebases the clipboard path.
    syncClipboardAfterRename('/repos/alpha', 'skills', 'guides')
    expect(useUi.getState().explorerClipboard?.path).toBe('guides/spec/SKILL.md')

    // Delete in another repo must not clear clipboard.
    syncClipboardAfterDelete('/repos/beta', 'guides')
    expect(useUi.getState().explorerClipboard?.path).toBe('guides/spec/SKILL.md')

    // Delete of an ancestor folder in the source repo clears the clipboard.
    syncClipboardAfterDelete('/repos/alpha', 'guides/spec')
    expect(useUi.getState().explorerClipboard).toBeNull()
  })
})

describe('explorerTree & fileText helpers', () => {
  it('builds a tree preserving empty folders and sorting folders before files', () => {
    const tree = buildWorktreeTree([
      { path: 'z.txt', kind: 'file' },
      { path: 'a', kind: 'dir' },
      { path: 'a/empty', kind: 'dir' },
      { path: 'a/file.ts', kind: 'file' },
    ])
    expect(tree).toEqual([
      {
        kind: 'folder',
        path: 'a',
        name: 'a',
        children: [
          { kind: 'folder', path: 'a/empty', name: 'empty', children: [] },
          { kind: 'file', path: 'a/file.ts', name: 'file.ts' },
        ],
      },
      { kind: 'file', path: 'z.txt', name: 'z.txt' },
    ])
  })

  it('filters entries keeping ancestors and matching empty folders', () => {
    const entries = [
      { path: 'src', kind: 'dir' as const },
      { path: 'src/utils', kind: 'dir' as const },
      { path: 'src/utils/date.ts', kind: 'file' as const },
      { path: 'src/empty-match', kind: 'dir' as const },
      { path: 'README.md', kind: 'file' as const },
    ]
    expect(filterWorktreeEntries(entries, 'date')).toEqual([
      { path: 'src', kind: 'dir' },
      { path: 'src/utils', kind: 'dir' },
      { path: 'src/utils/date.ts', kind: 'file' },
    ])
    expect(filterWorktreeEntries(entries, 'empty-match')).toEqual([
      { path: 'src', kind: 'dir' },
      { path: 'src/empty-match', kind: 'dir' },
    ])
    expect(filterWorktreeEntries(entries, '*.ts')).toEqual([
      { path: 'src', kind: 'dir' },
      { path: 'src/utils', kind: 'dir' },
      { path: 'src/utils/date.ts', kind: 'file' },
    ])
    expect(filterWorktreeEntries(entries, 'src/**/*.ts')).toEqual([
      { path: 'src', kind: 'dir' },
      { path: 'src/utils', kind: 'dir' },
      { path: 'src/utils/date.ts', kind: 'file' },
    ])
    expect(filterWorktreeEntries(entries, '!src/**')).toEqual([
      { path: 'README.md', kind: 'file' },
    ])
    expect(filterWorktreeEntries(entries, '/\\.ts$/')).toEqual([
      { path: 'src', kind: 'dir' },
      { path: 'src/utils', kind: 'dir' },
      { path: 'src/utils/date.ts', kind: 'file' },
    ])
    expect(filterWorktreeEntries(entries, '^README', { regex: true })).toEqual([
      { path: 'README.md', kind: 'file' },
    ])
    expect(filterWorktreeEntries(entries, '[unclosed', { regex: true })).toEqual([])
  })

  it('preserves ignored, lazy, and symlink metadata in buildWorktreeTree and filterWorktreeEntries', () => {
    const entries = [
      { path: 'dist', kind: 'dir' as const, ignored: true, lazy: true },
      { path: 'dist/bundle.js', kind: 'file' as const, ignored: true },
      { path: 'ignored.log', kind: 'file' as const, ignored: true },
      { path: 'linked-dir', kind: 'dir' as const, lazy: true, symlink: true, symlinkTarget: 'src' },
      { path: 'linked-file.ts', kind: 'file' as const, symlink: true, symlinkTarget: 'src/app.ts' },
      { path: 'broken.ts', kind: 'file' as const, symlink: true, brokenSymlink: true, symlinkTarget: 'missing.ts' },
      { path: 'src', kind: 'dir' as const },
      { path: 'src/app.ts', kind: 'file' as const },
    ]

    expect(filterWorktreeEntries(entries, 'bundle')).toEqual([
      { path: 'dist', kind: 'dir', ignored: true, lazy: true },
      { path: 'dist/bundle.js', kind: 'file', ignored: true },
    ])
    expect(filterWorktreeEntries(entries, 'broken')).toEqual([
      { path: 'broken.ts', kind: 'file', symlink: true, brokenSymlink: true, symlinkTarget: 'missing.ts' },
    ])

    expect(buildWorktreeTree(entries)).toEqual([
      {
        kind: 'folder',
        path: 'dist',
        name: 'dist',
        ignored: true,
        lazy: true,
        children: [{ kind: 'file', path: 'dist/bundle.js', name: 'bundle.js', ignored: true }],
      },
      {
        kind: 'folder',
        path: 'linked-dir',
        name: 'linked-dir',
        lazy: true,
        symlink: true,
        symlinkTarget: 'src',
        children: [],
      },
      {
        kind: 'folder',
        path: 'src',
        name: 'src',
        children: [{ kind: 'file', path: 'src/app.ts', name: 'app.ts' }],
      },
      { kind: 'file', path: 'broken.ts', name: 'broken.ts', symlink: true, brokenSymlink: true, symlinkTarget: 'missing.ts' },
      { kind: 'file', path: 'ignored.log', name: 'ignored.log', ignored: true },
      { kind: 'file', path: 'linked-file.ts', name: 'linked-file.ts', symlink: true, symlinkTarget: 'src/app.ts' },
    ])
  })

  it('rebases paths across file and folder renames', () => {
    expect(rebasePath('src/a.ts', 'src/a.ts', 'src/b.ts')).toBe('src/b.ts')
    expect(rebasePath('src/nested/a.ts', 'src', 'lib')).toBe('lib/nested/a.ts')
    expect(rebasePath('src2/a.ts', 'src', 'lib')).toBeNull()
  })

  it('formats explorer entry tooltips for regular entries and symlinks', () => {
    expect(explorerEntryTooltip('README.md')).toBe('README.md')
    expect(explorerEntryTooltip('demos/3d-horse__jundot-qwen4-35b-a3b/index.html')).toBe(
      'demos/3d-horse__jundot-qwen4-35b-a3b/index.html',
    )
    expect(explorerEntryTooltip('demos/3d-horse__jundot-qwen4-35b-a3b')).toBe(
      'demos/3d-horse__jundot-qwen4-35b-a3b',
    )
    expect(explorerEntryTooltip('src/app-link.ts', { symlink: true, symlinkTarget: 'src/app.ts' })).toBe(
      'src/app-link.ts\nSymbolic link → src/app.ts',
    )
    expect(explorerEntryTooltip('ext-link', { symlink: true })).toBe('ext-link\nSymbolic link')
    expect(
      explorerEntryTooltip('links/broken-link.txt', {
        symlink: true,
        brokenSymlink: true,
        symlinkTarget: 'missing.txt',
      }),
    ).toBe('links/broken-link.txt\nBroken symbolic link → missing.txt')
    expect(explorerEntryTooltip('links/broken-link.txt', { symlink: true, brokenSymlink: true })).toBe(
      'links/broken-link.txt\nBroken symbolic link',
    )
    expect(symlinkTooltip(false, 'target')).toBe('Symbolic link → target')
    expect(symlinkTooltip(false)).toBe('Symbolic link')
    expect(symlinkTooltip(true, 'missing')).toBe('Broken symbolic link → missing')
    expect(symlinkTooltip(true)).toBe('Broken symbolic link')
  })

  it('detects dirty vs clean drafts accurately', () => {
    expect(isDraftDirty(undefined)).toBe(false)
    expect(
      isDraftDirty({
        text: 'one\ntwo\n',
        base: '\ufeffone\r\ntwo\r\n',
        encoding: 'utf-8-bom',
        readAs: 'utf-8-bom',
      }),
    ).toBe(false)
    expect(
      isDraftDirty({
        text: 'one\ntwo edited\n',
        base: 'one\ntwo\n',
        encoding: 'utf-8',
        readAs: 'utf-8',
      }),
    ).toBe(true)
    expect(
      isDraftDirty({
        text: 'one\ntwo\n',
        base: 'one\ntwo\n',
        encoding: 'utf-16le',
        readAs: 'utf-8',
      }),
    ).toBe(true)
  })
})
