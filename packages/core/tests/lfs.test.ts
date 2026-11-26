import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, onTestFinished } from 'vitest'
import { installLfs, isLfsInstalled, isLfsRepo, lfsFetch, lfsPull, lfsPush } from '../src/git/lfs'
import { GitError, setGitEnv } from '../src/git/repo'
import { createTempRepo } from './helpers'

async function tempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `opengit-lfs-${prefix}-`))
  onTestFinished(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

/**
 * Point the engine at a `git-lfs` stand-in. git looks for `git-lfs` in its
 * exec path and on PATH, so both are replaced: whatever is installed on the
 * machine, the outcome is the same. The shim records where and how it was called.
 */
async function lfsShim(behaviour: 'ok' | 'fail' = 'ok'): Promise<{ log: string; calls: () => Promise<string[]> }> {
  const bin = await tempDir('bin')
  const empty = await tempDir('empty')
  // Only a link to git itself, so that no real git-lfs can be found.
  await fs.symlink(execFileSync('which', ['git'], { encoding: 'utf8' }).trim(), path.join(bin, 'git'))
  const log = path.join(bin, 'calls.log')
  await fs.writeFile(
    path.join(bin, 'git-lfs'),
    [
      '#!/bin/sh',
      `printf '%s|%s\\n' "$(pwd -P)" "$*" >> '${log}'`,
      behaviour === 'fail' ? 'echo "git-lfs: simulated failure" >&2; exit 1' : '',
      'case "$1" in',
      '  version) echo "git-lfs/3.0.0 (test stand-in)";;',
      "  install) git config filter.lfs.clean 'git-lfs clean -- %f'; git config filter.lfs.smudge 'git-lfs smudge -- %f';;",
      'esac',
      'exit 0',
      '',
    ].filter(Boolean).join('\n'),
  )
  await fs.chmod(path.join(bin, 'git-lfs'), 0o755)
  setGitEnv({ PATH: bin, GIT_EXEC_PATH: empty })
  return { log, calls: async () => (await fs.readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean) }
}

/** The engine's environment with no git-lfs in reach, whatever the machine has installed. */
async function noLfs(): Promise<void> {
  const bin = await tempDir('bin')
  const empty = await tempDir('empty')
  await fs.symlink(execFileSync('which', ['git'], { encoding: 'utf8' }).trim(), path.join(bin, 'git'))
  setGitEnv({ PATH: bin, GIT_EXEC_PATH: empty })
}

afterEach(() => {
  // The base environment is module state: put it back for the other tests.
  setGitEnv({ PATH: undefined, GIT_EXEC_PATH: undefined })
})

describe('isLfsInstalled', () => {
  it('is false when git-lfs is not installed', async () => {
    await noLfs()
    expect(await isLfsInstalled()).toBe(false)
  })

  it('is true when git-lfs answers to git lfs version', async () => {
    const shim = await lfsShim()
    expect(await isLfsInstalled()).toBe(true)
    expect(await shim.calls()).toEqual([expect.stringMatching(/\|version$/)])
  })

  it('is false when git-lfs is installed but fails', async () => {
    await lfsShim('fail')
    expect(await isLfsInstalled()).toBe(false)
  })
})

describe('isLfsRepo', () => {
  it('is false until the repository uses the LFS filter', async () => {
    const r = await createTempRepo()
    expect(await isLfsRepo(r.repo)).toBe(false)
  })

  it('needs both the clean and the smudge filter', async () => {
    const r = await createTempRepo()
    await r.git(['config', 'filter.lfs.clean', 'git-lfs clean -- %f'])
    expect(await isLfsRepo(r.repo)).toBe(false)
    await r.git(['config', 'filter.lfs.smudge', 'git-lfs smudge -- %f'])
    expect(await isLfsRepo(r.repo)).toBe(true)
  })

  it('accepts the filter from the global config too', async () => {
    const r = await createTempRepo()
    await r.git(['config', '--global', 'filter.lfs.clean', 'git-lfs clean -- %f'])
    await r.git(['config', '--global', 'filter.lfs.smudge', 'git-lfs smudge -- %f'])
    expect(await isLfsRepo(r.repo)).toBe(true)
  })

  it('is false for an empty filter value', async () => {
    const r = await createTempRepo()
    await r.git(['config', 'filter.lfs.clean', ''])
    await r.git(['config', 'filter.lfs.smudge', ''])
    expect(await isLfsRepo(r.repo)).toBe(false)
  })
})

describe('installLfs', () => {
  it('runs git lfs install --local in the repository', async () => {
    // A Repo copies the base environment when it is opened, so the shim comes first.
    const shim = await lfsShim()
    const r = await createTempRepo()
    await installLfs(r.repo)
    expect(await shim.calls()).toEqual([`${r.repo.rootDir}|install --local`])
    expect((await r.git(['config', '--local', '--get', 'filter.lfs.clean'])).trimEnd()).toBe('git-lfs clean -- %f')
    expect(await isLfsRepo(r.repo)).toBe(true)
  })

  it('rejects with a GitError when git-lfs is not installed', async () => {
    await noLfs()
    const r = await createTempRepo()
    await expect(installLfs(r.repo)).rejects.toBeInstanceOf(GitError)
    await expect(installLfs(r.repo)).rejects.toThrow(/not a git command/)
    expect(await isLfsRepo(r.repo)).toBe(false)
  })

  it('rejects with a GitError carrying the output when git lfs fails', async () => {
    await lfsShim('fail')
    const r = await createTempRepo()
    const error: unknown = await installLfs(r.repo).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(GitError)
    expect((error as GitError).stderr).toContain('simulated failure')
    expect((error as GitError).args).toEqual(['lfs', 'install', '--local'])
  })
})

describe('lfsFetch, lfsPull and lfsPush', () => {
  it('run the matching git lfs command in the working tree', async () => {
    const shim = await lfsShim()
    const r = await createTempRepo()
    await r.write('a.txt', 'one\n')
    await r.commit('first')
    await lfsFetch(r.repo)
    await lfsPull(r.repo)
    await lfsPush(r.repo)
    expect(await shim.calls()).toEqual([`${r.repo.rootDir}|fetch`, `${r.repo.rootDir}|pull`, `${r.repo.rootDir}|push`])
    // Nothing of this touches the working tree or the refs.
    expect(await r.git(['status', '--porcelain'])).toBe('')
    expect(await r.git(['rev-list', '--all', '--count'])).toBe('1\n')
  })

  it('reject with a GitError when git lfs fails', async () => {
    await lfsShim('fail')
    const r = await createTempRepo()
    for (const run of [lfsFetch, lfsPull, lfsPush]) {
      const error: unknown = await run(r.repo).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(GitError)
      expect((error as GitError).stderr).toContain('simulated failure')
    }
  })

  it('reject with a GitError when git-lfs is not installed', async () => {
    await noLfs()
    const r = await createTempRepo()
    for (const run of [lfsFetch, lfsPull, lfsPush]) {
      await expect(run(r.repo)).rejects.toBeInstanceOf(GitError)
    }
  })
})

describe('the environment git hands to git-lfs', () => {
  it('is the repository working tree, even for a bare repository', async () => {
    const shim = await lfsShim()
    const r = await createTempRepo({ bare: true })
    await lfsFetch(r.repo)
    expect(await shim.calls()).toEqual([`${r.repo.rootDir}|fetch`])
  })
})
