import { describe, expect, it } from 'vitest'
import { ignorePaths, ignoreRule, trackedByIgnore } from '../src/git/ignore'
import { createTempRepo, type TestRepo } from './helpers'

const gitignore = (r: TestRepo) => r.read('.gitignore')
const status = (r: TestRepo) => r.git(['status', '--porcelain'])
const untracked = async (r: TestRepo) =>
  (await r.git(['ls-files', '--others', '--exclude-standard', '-z']))
    .split('\0')
    .filter(Boolean)

describe('ignoreRule', () => {
  it('covers the file itself, anchored at the root', () => {
    expect(ignoreRule('obj/test.txt', 'file')).toBe('/obj/test.txt')
  })

  it('covers every file with the extension, in every folder', () => {
    expect(ignoreRule('build/out.log', 'extension')).toBe('*.log')
    expect(ignoreRule('archive.tar.gz', 'extension')).toBe('*.gz')
    // A name that is only an extension, or none, gives no rule.
    expect(ignoreRule('.env', 'extension')).toBeNull()
    expect(ignoreRule('README', 'extension')).toBeNull()
  })

  it('covers everything in the folder, unless the file is at the root', () => {
    expect(ignoreRule('obj/test.txt', 'directory')).toBe('/obj/')
    expect(ignoreRule('test.txt', 'directory')).toBeNull()
  })

  it('covers a folder itself, stripping leading or trailing slashes', () => {
    expect(ignoreRule('docs', 'folder')).toBe('/docs/')
    expect(ignoreRule('sr-agent-portal-mobile/.expo', 'folder')).toBe('/sr-agent-portal-mobile/.expo/')
    expect(ignoreRule('/docs/', 'folder')).toBe('/docs/')
    expect(ignoreRule('my docs/v2 [1]', 'folder')).toBe('/my\\ docs/v2\\ \\[1\\]/')
    expect(ignoreRule('', 'folder')).toBeNull()
    expect(ignoreRule('.', 'folder')).toBeNull()
  })

  it('takes the characters a pattern gives a meaning to literally', () => {
    expect(ignoreRule('my docs/notes #1 [v2].txt', 'file')).toBe('/my\\ docs/notes\\ \\#1\\ \\[v2\\].txt')
    expect(ignoreRule('my docs/why!.txt', 'directory')).toBe('/my\\ docs/')
    expect(ignoreRule('what?.b?', 'extension')).toBe('*.b\\?')
  })
})

describe('ignorePaths', () => {
  it('creates the .gitignore at the root, after which git leaves the file alone', async () => {
    const r = await createTempRepo()
    await r.write('obj/test.txt', 'x')
    expect(await status(r)).toContain('?? obj/')
    expect(await ignorePaths(r.repo, ['obj/test.txt'], 'file')).toEqual(['/obj/test.txt'])
    expect(await gitignore(r)).toBe('/obj/test.txt\n')
    expect(await status(r)).toBe('?? .gitignore\n')
    expect(await untracked(r)).toEqual(['.gitignore'])
  })

  it('ignores every file with the extension, wherever it is', async () => {
    const r = await createTempRepo()
    await r.write('a.log', 'x')
    await r.write('deep/nested/b.log', 'x')
    await r.write('c.txt', 'x')
    await ignorePaths(r.repo, ['deep/nested/b.log'], 'extension')
    expect(await gitignore(r)).toBe('*.log\n')
    expect(await untracked(r)).toEqual(['.gitignore', 'c.txt'])
  })

  it('ignores everything in the folder, and nothing outside it', async () => {
    const r = await createTempRepo()
    await r.write('obj/a.txt', 'x')
    await r.write('obj/deep/b.txt', 'x')
    await r.write('other/c.txt', 'x')
    await ignorePaths(r.repo, ['obj/a.txt'], 'directory')
    expect(await gitignore(r)).toBe('/obj/\n')
    expect(await untracked(r)).toEqual(['.gitignore', 'other/c.txt'])
  })

  it('adds to a .gitignore that lacks its final newline, and writes no rule twice', async () => {
    const r = await createTempRepo()
    await r.write('.gitignore', 'node_modules')
    await ignorePaths(r.repo, ['obj/a.txt', 'obj/b.txt'], 'file')
    expect(await gitignore(r)).toBe('node_modules\n/obj/a.txt\n/obj/b.txt\n')
    await ignorePaths(r.repo, ['obj/a.txt'], 'file')
    expect(await gitignore(r)).toBe('node_modules\n/obj/a.txt\n/obj/b.txt\n')
  })

  it('is nothing to do for a file that has no extension or folder', async () => {
    const r = await createTempRepo()
    await r.write('README', 'x')
    expect(await ignorePaths(r.repo, ['README'], 'extension')).toEqual([])
    expect(await ignorePaths(r.repo, ['README'], 'directory')).toEqual([])
    expect(await r.exists('.gitignore')).toBe(false)
  })

  it('matches a name with spaces and pattern characters literally', async () => {
    const r = await createTempRepo()
    await r.write('my docs/notes #1 [v2].txt', 'x')
    await r.write('myXdocs/notes.txt', 'x')
    await ignorePaths(r.repo, ['my docs/notes #1 [v2].txt'], 'file')
    expect(await untracked(r)).toEqual(['.gitignore', 'myXdocs/notes.txt'])
  })
})

describe('trackedByIgnore', () => {
  it('lists the files in the index that the rule covers', async () => {
    const r = await createTempRepo()
    await r.write('a/x.log', 'x')
    await r.write('b/y.log', 'y')
    await r.write('b/z.txt', 'z')
    await r.write('kept.log', 'k')
    await r.commit('Track files')
    expect(await trackedByIgnore(r.repo, 'a/x.log', 'file')).toEqual(['a/x.log'])
    expect(await trackedByIgnore(r.repo, 'a/x.log', 'extension')).toEqual(['a/x.log', 'b/y.log', 'kept.log'])
    expect(await trackedByIgnore(r.repo, 'b/y.log', 'directory')).toEqual(['b/y.log', 'b/z.txt'])
    expect(await trackedByIgnore(r.repo, 'b', 'folder')).toEqual(['b/y.log', 'b/z.txt'])
    expect(await trackedByIgnore(r.repo, 'b/', 'folder')).toEqual(['b/y.log', 'b/z.txt'])
    // Not in the index, so not tracked.
    await r.write('new.log', 'n')
    expect(await trackedByIgnore(r.repo, 'a/x.log', 'extension')).toEqual(['a/x.log', 'b/y.log', 'kept.log'])
    expect(await trackedByIgnore(r.repo, 'README', 'extension')).toEqual([])
  })

  it('counts a file staged on a branch without commits', async () => {
    const r = await createTempRepo()
    await r.write('a.log', 'x')
    await r.git(['add', 'a.log'])
    expect(await trackedByIgnore(r.repo, 'a.log', 'file')).toEqual(['a.log'])
    // Removed from the index again, which is all an unborn branch has.
    await ignorePaths(r.repo, ['a.log'], 'file', { untrack: true })
    expect(await status(r)).toBe('?? .gitignore\n')
  })
})

describe('ignorePaths with untrack', () => {
  it('removes the tracked files from the index and leaves them on disk', async () => {
    const r = await createTempRepo()
    await r.write('config.json', '{}')
    await r.write('logs/run.log', 'a')
    await r.write('logs/old.log', 'b')
    await r.commit('Track files')

    // Without untrack, git goes on tracking the file whatever the rule says.
    expect(await ignorePaths(r.repo, ['logs/run.log'], 'file')).toEqual(['/logs/run.log'])
    expect(await status(r)).toBe('?? .gitignore\n')
    expect(await r.git(['ls-files', '--', 'logs/run.log'])).toBe('logs/run.log\n')

    await ignorePaths(r.repo, ['logs/run.log'], 'extension', { untrack: true })
    expect(await gitignore(r)).toBe('/logs/run.log\n*.log\n')
    // Staged as deletions, the files themselves still there.
    expect(await status(r)).toBe('D  logs/old.log\nD  logs/run.log\n?? .gitignore\n')
    expect(await r.exists('logs/run.log')).toBe(true)
    expect(await r.exists('logs/old.log')).toBe(true)
    expect(await r.git(['ls-files', '--', 'config.json'])).toBe('config.json\n')
  })

  it('ignores and optionally untracks a whole folder by folder scope', async () => {
    const r = await createTempRepo()
    await r.write('sr-agent-portal-mobile/.expo/dev/logs/export.log', 'log\n')
    await r.write('docs/guide.md', 'tracked\n')
    await r.commit('Track docs')
    await r.write('docs/extra.md', 'untracked\n')

    expect(await ignorePaths(r.repo, ['sr-agent-portal-mobile/.expo'], 'folder')).toEqual(['/sr-agent-portal-mobile/.expo/'])
    expect(await untracked(r)).toEqual(['.gitignore', 'docs/extra.md'])

    expect(await ignorePaths(r.repo, ['docs'], 'folder', { untrack: true })).toEqual(['/docs/'])
    expect(await gitignore(r)).toBe('/sr-agent-portal-mobile/.expo/\n/docs/\n')
    expect(await status(r)).toBe('D  docs/guide.md\n?? .gitignore\n')
    expect(await r.exists('docs/guide.md')).toBe(true)
    expect(await r.exists('docs/extra.md')).toBe(true)
  })
})
