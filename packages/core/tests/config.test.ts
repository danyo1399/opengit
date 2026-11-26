import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { onTestFinished } from 'vitest'
import { describe, expect, it } from 'vitest'
import { getConfig, init, listConfig, setConfig } from '../src/git/config'
import { GitError, type Repo } from '../src/git/repo'
import { createTempRepo } from './helpers'

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-config-test-'))
  onTestFinished(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

describe('getConfig', () => {
  it('is null until the key is set', async () => {
    const r = await createTempRepo()
    expect(await getConfig(r.repo, 'user.name')).toBeNull()
    await r.git(['config', 'user.name', 'Ada Lovelace'])
    expect(await getConfig(r.repo, 'user.name')).toBe('Ada Lovelace')
  })

  it('returns the last value of a key that was set more than once', async () => {
    const r = await createTempRepo()
    await r.git(['config', '--add', 'user.name', 'First'])
    await r.git(['config', '--add', 'user.name', 'Last'])
    expect(await getConfig(r.repo, 'user.name')).toBe('Last')
  })

  it('returns values that span several scopes by precedence', async () => {
    const r = await createTempRepo()
    await r.git(['config', '--global', 'user.name', 'Global'])
    expect(await getConfig(r.repo, 'user.name')).toBe('Global')
    await r.git(['config', 'user.name', 'Local'])
    expect(await getConfig(r.repo, 'user.name')).toBe('Local')
  })

  it('keeps whitespace and line breaks in values', async () => {
    const r = await createTempRepo()
    for (const value of ['  padded  ', 'line one\nline two\n', 'yes', 'true', '# not a comment', '"quoted"']) {
      await setConfig(r.repo, 'test.value', value)
      expect(await getConfig(r.repo, 'test.value')).toBe(value)
    }
  })

  it('rejects an invalid key', async () => {
    const r = await createTempRepo()
    await expect(getConfig(r.repo, 'nosection')).rejects.toBeInstanceOf(GitError)
    await expect(getConfig(r.repo, 'nosection')).rejects.toThrow(/does not contain a section/)
  })
})

describe('setConfig', () => {
  it('sets a key in the repository config by default', async () => {
    const r = await createTempRepo()
    await setConfig(r.repo, 'user.name', 'Ada Lovelace')
    expect(await getConfig(r.repo, 'user.name')).toBe('Ada Lovelace')
    expect(await fs.readFile(path.join(r.dir, '.git', 'config'), 'utf8')).toContain('name = Ada Lovelace')
  })

  it('sets a key in a subsection and with an empty value', async () => {
    const r = await createTempRepo()
    await setConfig(r.repo, 'remote.upstream.url', '/repos/project.git')
    await setConfig(r.repo, 'test.empty', '')
    expect(await getConfig(r.repo, 'remote.upstream.url')).toBe('/repos/project.git')
    expect(await getConfig(r.repo, 'test.empty')).toBe('')
  })

  it('writes to the global file with scope global', async () => {
    const r = await createTempRepo()
    // The helper points git's global config at a throwaway file, so this never touches ~/.gitconfig.
    await setConfig(r.repo, 'user.name', 'Global Grace', { scope: 'global' })
    expect(await getConfig(r.repo, 'user.name')).toBe('Global Grace')
    expect(await fs.readFile(r.env.GIT_CONFIG_GLOBAL, 'utf8')).toBe('[user]\n\tname = Global Grace\n')
    expect(await fs.readFile(path.join(r.dir, '.git', 'config'), 'utf8')).not.toContain('Global Grace')
  })

  it('writes to the system file with scope system', async () => {
    const r = await createTempRepo()
    const systemFile = path.join(await tempDir(), 'system-gitconfig')
    r.repo.setEnv({ ...r.env, GIT_CONFIG_SYSTEM: systemFile, GIT_CONFIG_NOSYSTEM: undefined })
    await setConfig(r.repo, 'alias.sys', 'status', { scope: 'system' })
    expect(await fs.readFile(systemFile, 'utf8')).toBe('[alias]\n\tsys = status\n')
    expect(await getConfig(r.repo, 'alias.sys')).toBe('status')
    expect(await listConfig(r.repo, { scope: 'system' })).toEqual([{ key: 'alias.sys', value: 'status', scope: 'system', file: systemFile }])
  })

  it('writes to the worktree config with scope worktree', async () => {
    const r = await createTempRepo()
    await r.write('a.txt', 'one\n')
    await r.commit('first')
    const worktree = path.join(r.dir, '..', 'linked')
    onTestFinished(() => fs.rm(worktree, { recursive: true, force: true }))
    await r.git(['worktree', 'add', '-q', worktree])
    const linked = await r.open(worktree)

    // git refuses the worktree config until the repository opts in to it.
    await expect(setConfig(linked, 'test.scope', 'worktree', { scope: 'worktree' })).rejects.toBeInstanceOf(GitError)
    await setConfig(r.repo, 'extensions.worktreeConfig', 'true')

    await setConfig(linked, 'test.scope', 'worktree', { scope: 'worktree' })
    expect(await getConfig(linked, 'test.scope')).toBe('worktree')
    expect(await getConfig(r.repo, 'test.scope')).toBeNull()
    expect((await listConfig(linked, { scope: 'worktree' })).map((entry) => entry.key)).toEqual(['test.scope'])
    expect(await listConfig(r.repo, { scope: 'worktree' })).toEqual([])
  })

  it('unsets a key with null, and accepts one that is not set', async () => {
    const r = await createTempRepo()
    await setConfig(r.repo, 'user.name', 'Ada Lovelace')
    await setConfig(r.repo, 'user.name', null)
    expect(await getConfig(r.repo, 'user.name')).toBeNull()
    expect(await fs.readFile(path.join(r.dir, '.git', 'config'), 'utf8')).not.toContain('user')
    await expect(setConfig(r.repo, 'never.set', null)).resolves.toBeUndefined()
  })

  it('leaves the rest of the config alone', async () => {
    const r = await createTempRepo()
    await setConfig(r.repo, 'test.one', '1')
    await setConfig(r.repo, 'test.two', '2')
    await setConfig(r.repo, 'test.one', null)
    expect(await fs.readFile(path.join(r.dir, '.git', 'config'), 'utf8')).toContain('[test]\n\ttwo = 2\n')
  })

  it('replaces every value of a key that has several', async () => {
    const r = await createTempRepo()
    await r.git(['config', '--add', 'test.multi', 'one'])
    await r.git(['config', '--add', 'test.multi', 'two'])
    await setConfig(r.repo, 'test.multi', 'only')
    expect(await r.git(['config', '--get-all', 'test.multi'])).toBe('only\n')

    await r.git(['config', '--add', 'test.multi', 'more'])
    await setConfig(r.repo, 'test.multi', null)
    expect(await getConfig(r.repo, 'test.multi')).toBeNull()
  })

  it('rejects an invalid key', async () => {
    const r = await createTempRepo()
    await expect(setConfig(r.repo, 'nosection', 'value')).rejects.toBeInstanceOf(GitError)
    await expect(setConfig(r.repo, 'nosection', null)).rejects.toBeInstanceOf(GitError)
    expect(await fs.readFile(path.join(r.dir, '.git', 'config'), 'utf8')).not.toContain('nosection')
  })
})

describe('listConfig', () => {
  it('lists entries from every scope with their file', async () => {
    const r = await createTempRepo()
    await r.git(['config', 'user.name', 'Local Ada'])
    await r.git(['config', '--global', 'user.name', 'Global Grace'])
    const all = await listConfig(r.repo)
    const local = all.filter((entry) => entry.scope === 'local')
    const global = all.filter((entry) => entry.scope === 'global')
    expect(local).toContainEqual({ key: 'user.name', value: 'Local Ada', scope: 'local', file: path.join(r.repo.rootDir, '.git', 'config') })
    expect(global).toEqual([{ key: 'user.name', value: 'Global Grace', scope: 'global', file: r.env.GIT_CONFIG_GLOBAL }])
    // Every entry knows where it comes from.
    expect(all.every((entry) => entry.file !== undefined || entry.scope === 'unknown')).toBe(true)
    expect(all.map((entry) => entry.scope).filter((scope) => scope === 'unknown')).toEqual(['unknown'])
  })

  it('reports the options git was started with as unknown scope', async () => {
    const r = await createTempRepo()
    // The engine always runs git with `-c core.quotepath=false`.
    expect(await listConfig(r.repo)).toContainEqual({ key: 'core.quotepath', value: 'false', scope: 'unknown', file: undefined })
  })

  it('limits the list to one scope', async () => {
    const r = await createTempRepo()
    await setConfig(r.repo, 'user.name', 'Local Ada')
    await setConfig(r.repo, 'user.name', 'Global Grace', { scope: 'global' })
    const local = await listConfig(r.repo, { scope: 'local' })
    expect(local.every((entry) => entry.scope === 'local')).toBe(true)
    expect(local).toContainEqual({ key: 'user.name', value: 'Local Ada', scope: 'local', file: path.join(r.repo.rootDir, '.git', 'config') })
    expect(await listConfig(r.repo, { scope: 'global' })).toEqual([{ key: 'user.name', value: 'Global Grace', scope: 'global', file: r.env.GIT_CONFIG_GLOBAL }])
    // No system config is read here, and a missing file is no error.
    expect(await listConfig(r.repo, { scope: 'system' })).toEqual([])
    expect(await listConfig(r.repo, { scope: 'worktree' })).toEqual([])
  })

  it('keeps values that span lines intact', async () => {
    const r = await createTempRepo()
    await setConfig(r.repo, 'test.multi', 'line one\nline two')
    expect((await listConfig(r.repo, { scope: 'local' })).filter((entry) => entry.key === 'test.multi')).toEqual([
      { key: 'test.multi', value: 'line one\nline two', scope: 'local', file: path.join(r.repo.rootDir, '.git', 'config') },
    ])
  })

  it('reads the config of a bare repository', async () => {
    const r = await createTempRepo({ bare: true })
    await setConfig(r.repo, 'test.bare', 'yes')
    const entries = await listConfig(r.repo, { scope: 'local' })
    expect(entries.map((entry) => entry.key)).toContain('core.bare')
    expect(entries).toContainEqual({ key: 'test.bare', value: 'yes', scope: 'local', file: path.join(r.repo.rootDir, 'config') })
    expect(entries.every((entry) => entry.file === path.join(r.repo.rootDir, 'config'))).toBe(true)
  })

  it('derives the scope from the file when git prints none, as before 2.43', async () => {
    // Such git versions ignore --show-scope next to --show-origin: every record is origin, key, value.
    const record = (origin: string, key: string, value: string): string => `${origin}\0${key}\n${value}\0`
    const oldGit = {
      rootDir: '/repo',
      run: async () => ({
        exitCode: 0,
        stderr: '',
        durationMs: 0,
        stdout:
          record('file:.git/config', 'user.name', 'Ada') +
          record('file:.git/config.worktree', 'test.worktree', 'yes') +
          record('file:/etc/gitconfig', 'core.system', 'yes') +
          record('file:/usr/local/etc/gitconfig', 'core.also-system', 'yes') +
          record('file:/home/ada/.gitconfig', 'user.email', 'ada@example.com') +
          record('file:/home/ada/.config/git/config', 'user.other', 'x') +
          record('file:/opt/shared/gitconfig', 'include.if', 'true') +
          record('command line:', 'core.quotepath', 'false'),
      }),
      lines: async () => ['/repo/.git/config', '/repo/.git/config.worktree'],
    } as unknown as Repo

    expect(await listConfig(oldGit)).toEqual([
      { key: 'user.name', value: 'Ada', scope: 'local', file: '/repo/.git/config' },
      { key: 'test.worktree', value: 'yes', scope: 'worktree', file: '/repo/.git/config.worktree' },
      { key: 'core.system', value: 'yes', scope: 'system', file: '/etc/gitconfig' },
      { key: 'core.also-system', value: 'yes', scope: 'system', file: '/usr/local/etc/gitconfig' },
      { key: 'user.email', value: 'ada@example.com', scope: 'global', file: '/home/ada/.gitconfig' },
      { key: 'user.other', value: 'x', scope: 'global', file: '/home/ada/.config/git/config' },
      { key: 'include.if', value: 'true', scope: 'global', file: '/opt/shared/gitconfig' },
      { key: 'core.quotepath', value: 'false', scope: 'unknown', file: undefined },
    ])
    expect(await listConfig(oldGit, { scope: 'system' }).then((entries) => entries.map((entry) => entry.key))).toEqual(['core.system', 'core.also-system'])
  })
})

describe('init', () => {
  it('creates a repository with the given initial branch', async () => {
    const dir = path.join(await tempDir(), 'repo')
    await fs.mkdir(dir)
    await init(dir, { initialBranch: 'main' })
    expect(await fs.readFile(path.join(dir, '.git', 'HEAD'), 'utf8')).toBe('ref: refs/heads/main\n')
    expect(await fs.stat(path.join(dir, '.git', 'config'))).toBeTruthy()
  })

  it('creates a bare repository', async () => {
    const dir = path.join(await tempDir(), 'repo.git')
    await fs.mkdir(dir)
    await init(dir, { bare: true, initialBranch: 'main' })
    expect(await fs.readFile(path.join(dir, 'HEAD'), 'utf8')).toBe('ref: refs/heads/main\n')
    expect(await fs.stat(path.join(dir, 'objects'))).toBeTruthy()
    await expect(fs.stat(path.join(dir, '.git'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('lets git choose the branch name by default', async () => {
    const dir = path.join(await tempDir(), 'repo')
    await fs.mkdir(dir)
    await init(dir)
    expect(await fs.readFile(path.join(dir, '.git', 'HEAD'), 'utf8')).toMatch(/^ref: refs\/heads\/[^\n]+\n$/)
  })

  it('refuses a directory that does not exist instead of creating it', async () => {
    const base = await tempDir()
    await expect(init(path.join(base, 'missing', 'repo'))).rejects.toThrow(/not a directory/)
    await expect(fs.stat(path.join(base, 'missing'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(init(base)).resolves.toBeUndefined()
  })
})
