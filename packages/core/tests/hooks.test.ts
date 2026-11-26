import { promises as fs } from 'node:fs'
import path from 'node:path'
import { onTestFinished } from 'vitest'
import { describe, expect, it } from 'vitest'
import type { HookInfo } from '../src/types'
import { commit } from '../src/git/commit'
import { listHooks, saveHook, setHookEnabled } from '../src/git/hooks'
import { GitError } from '../src/git/repo'
import { createTempRepo, type TestRepo } from './helpers'

const exists = (file: string): Promise<boolean> => fs.access(file).then(() => true, () => false)

const mode = async (file: string): Promise<number> => (await fs.stat(file)).mode & 0o777

const writeScript = async (file: string, content: string): Promise<void> => {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, content)
  await fs.chmod(file, 0o755)
}

/** A hook that records that it ran and then fails, so a commit shows whether git executed it. */
const FAILING_HOOK = '#!/bin/sh\ntouch "$(git rev-parse --git-dir)/hook-ran"\nexit 1\n'

const UNICODE_SCRIPT = ['#!/usr/bin/env python3', '# ünïcødé ✅ — 日本語', 'import sys', 'sys.exit(0)', ''].join('\n')

/** Stage a change and commit it through the engine; resolves when every hook let it through. */
async function tryCommit(r: TestRepo): Promise<Error | null> {
  await r.write('a.txt', `${Math.random()}\n`)
  await r.git(['add', '-A'])
  return commit(r.repo, { message: 'try' }).then(
    () => null,
    (error: unknown) => error as Error,
  )
}

describe('listHooks', () => {
  it('finds no hooks in a fresh repository, only samples', async () => {
    const r = await createTempRepo()
    expect(await exists(path.join(r.dir, '.git', 'hooks', 'pre-commit.sample'))).toBe(true)
    expect(await listHooks(r.repo)).toEqual([])
  })

  it('lists a hook with its script', async () => {
    const r = await createTempRepo()
    await saveHook(r.repo, 'pre-commit', '#!/bin/sh\necho hello\n')
    expect(await listHooks(r.repo)).toEqual([
      { name: 'pre-commit', enabled: true, exists: true, path: path.join(r.repo.rootDir, '.git', 'hooks', 'pre-commit'), content: '#!/bin/sh\necho hello\n' },
    ])
  })

  it('lists only the hooks that exist, in the order git documents them', async () => {
    const r = await createTempRepo()
    await saveHook(r.repo, 'pre-push', '#!/bin/sh\n')
    await saveHook(r.repo, 'post-commit', '#!/bin/sh\n')
    await saveHook(r.repo, 'commit-msg', '#!/bin/sh\n')
    expect((await listHooks(r.repo)).map((hook) => hook.name)).toEqual(['commit-msg', 'post-commit', 'pre-push'])
  })

  it('recognises every standard hook', async () => {
    const r = await createTempRepo()
    const names = [
      'applypatch-msg',
      'pre-applypatch',
      'post-applypatch',
      'pre-commit',
      'pre-merge-commit',
      'prepare-commit-msg',
      'commit-msg',
      'post-commit',
      'pre-rebase',
      'post-checkout',
      'post-merge',
      'pre-push',
      'post-update',
      'post-auto-gc',
      'post-rewrite',
      'push-to-checkout',
      'sendemail-validate',
    ]
    for (const name of names) await writeScript(path.join(r.dir, '.git', 'hooks', name), '#!/bin/sh\n')
    expect((await listHooks(r.repo)).map((hook) => hook.name)).toEqual(names)
  })

  it('reports a hook that was renamed away as disabled', async () => {
    const r = await createTempRepo()
    await saveHook(r.repo, 'pre-commit', '#!/bin/sh\n')
    await setHookEnabled(r.repo, 'pre-commit', false)
    const hooks: HookInfo[] = await listHooks(r.repo)
    expect(hooks).toEqual([
      { name: 'pre-commit', enabled: false, exists: true, path: path.join(r.repo.rootDir, '.git', 'hooks', 'pre-commit.disabled'), content: '#!/bin/sh\n' },
    ])
  })

  it('shows nothing for a script that is not text', async () => {
    const r = await createTempRepo()
    await writeScript(path.join(r.dir, '.git', 'hooks', 'pre-commit'), '')
    await fs.writeFile(path.join(r.dir, '.git', 'hooks', 'pre-commit'), Buffer.from([0xff, 0xfe, 0x00, 0x81]))
    expect((await listHooks(r.repo))[0]).toMatchObject({ name: 'pre-commit', content: '' })
  })

  it('returns the script byte for byte', async () => {
    const r = await createTempRepo()
    await saveHook(r.repo, 'commit-msg', UNICODE_SCRIPT)
    expect(await listHooks(r.repo)).toEqual([
      { name: 'commit-msg', enabled: true, exists: true, path: path.join(r.repo.rootDir, '.git', 'hooks', 'commit-msg'), content: UNICODE_SCRIPT },
    ])
  })

  it('takes the hooks from core.hooksPath, relative to the working tree', async () => {
    const r = await createTempRepo()
    await writeScript(path.join(r.dir, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\n')
    await r.git(['config', 'core.hooksPath', '.githooks'])
    expect(await listHooks(r.repo)).toEqual([])

    await writeScript(path.join(r.dir, '.githooks', 'pre-commit'), '#!/bin/sh\ncustom\n')
    expect(await listHooks(r.repo)).toEqual([
      { name: 'pre-commit', enabled: true, exists: true, path: path.join(r.repo.rootDir, '.githooks', 'pre-commit'), content: '#!/bin/sh\ncustom\n' },
    ])
  })

  it('takes the hooks from an absolute core.hooksPath', async () => {
    const r = await createTempRepo()
    const custom = path.join(r.dir, '..', `${path.basename(r.dir)}-hooks`)
    onTestFinished(() => fs.rm(custom, { recursive: true, force: true }))
    await writeScript(path.join(custom, 'post-merge'), '#!/bin/sh\n')
    await r.git(['config', 'core.hooksPath', custom])
    // Like every path the engine reports, it is resolved through symbolic links.
    expect((await listHooks(r.repo)).map((hook) => hook.path)).toEqual([await fs.realpath(path.join(custom, 'post-merge'))])
  })

  it('uses the shared hooks directory of a linked worktree', async () => {
    const r = await createTempRepo()
    await r.write('a.txt', 'one\n')
    await r.commit('first')
    await saveHook(r.repo, 'pre-commit', '#!/bin/sh\n')
    const linked = path.join(r.dir, '..', `${path.basename(r.dir)}-linked`)
    onTestFinished(() => fs.rm(linked, { recursive: true, force: true }))
    await r.git(['worktree', 'add', '-q', linked])

    const fromLinked = await r.open(linked)
    expect(await listHooks(fromLinked)).toEqual([
      { name: 'pre-commit', enabled: true, exists: true, path: path.join(r.repo.rootDir, '.git', 'hooks', 'pre-commit'), content: '#!/bin/sh\n' },
    ])
  })
})

describe('setHookEnabled', () => {
  it('disables a hook by renaming it, so that git stops running it', async () => {
    const r = await createTempRepo()
    await r.write('a.txt', 'one\n')
    await r.commit('first')
    await saveHook(r.repo, 'pre-commit', FAILING_HOOK)
    expect(await tryCommit(r)).toBeInstanceOf(GitError)

    await setHookEnabled(r.repo, 'pre-commit', false)
    expect(await exists(path.join(r.dir, '.git', 'hooks', 'pre-commit'))).toBe(false)
    expect(await mode(path.join(r.dir, '.git', 'hooks', 'pre-commit.disabled'))).toBe(0o755)
    await r.remove('.git/hook-ran')
    expect(await tryCommit(r)).toBeNull()
    expect(await exists(path.join(r.dir, '.git', 'hook-ran'))).toBe(false)
    expect((await listHooks(r.repo))[0]).toMatchObject({ enabled: false, exists: true })
  })

  it('enables it again with the executable bit set', async () => {
    const r = await createTempRepo()
    await r.write('a.txt', 'one\n')
    await r.commit('first')
    await saveHook(r.repo, 'pre-commit', FAILING_HOOK)
    await setHookEnabled(r.repo, 'pre-commit', false)
    await fs.chmod(path.join(r.dir, '.git', 'hooks', 'pre-commit.disabled'), 0o644)

    await setHookEnabled(r.repo, 'pre-commit', true)
    expect(await exists(path.join(r.dir, '.git', 'hooks', 'pre-commit.disabled'))).toBe(false)
    expect(await mode(path.join(r.dir, '.git', 'hooks', 'pre-commit'))).toBe(0o755)
    expect(await tryCommit(r)).toBeInstanceOf(GitError)
    expect((await listHooks(r.repo))[0]).toMatchObject({ enabled: true })
  })

  it('makes a hook that is not executable run', async () => {
    const r = await createTempRepo()
    await r.write('a.txt', 'one\n')
    await r.commit('first')
    await saveHook(r.repo, 'pre-commit', FAILING_HOOK)
    // git ignores a hook that is not executable, whatever the switch says.
    await fs.chmod(path.join(r.dir, '.git', 'hooks', 'pre-commit'), 0o644)
    expect((await listHooks(r.repo))[0]).toMatchObject({ enabled: true })
    expect(await tryCommit(r)).toBeNull()

    await setHookEnabled(r.repo, 'pre-commit', true)
    expect(await tryCommit(r)).toBeInstanceOf(GitError)
  })

  it('is harmless when there is nothing to do', async () => {
    const r = await createTempRepo()
    await saveHook(r.repo, 'pre-commit', FAILING_HOOK)
    await setHookEnabled(r.repo, 'pre-commit', false)
    await setHookEnabled(r.repo, 'pre-commit', false)
    await setHookEnabled(r.repo, 'pre-commit', true)
    await setHookEnabled(r.repo, 'pre-commit', true)
    await setHookEnabled(r.repo, 'post-commit', false)
    await setHookEnabled(r.repo, 'post-commit', true)
    expect((await listHooks(r.repo)).map((hook) => [hook.name, hook.enabled])).toEqual([['pre-commit', true]])
    expect(await exists(path.join(r.dir, '.git', 'hooks', 'post-commit'))).toBe(false)
  })

  it('acts on the hooks directory git uses', async () => {
    const r = await createTempRepo()
    await r.git(['config', 'core.hooksPath', '.githooks'])
    await saveHook(r.repo, 'pre-commit', FAILING_HOOK)
    await setHookEnabled(r.repo, 'pre-commit', false)
    expect(await exists(path.join(r.dir, '.githooks', 'pre-commit.disabled'))).toBe(true)
    expect(await exists(path.join(r.dir, '.git', 'hooks', 'pre-commit.disabled'))).toBe(false)
  })

  it('rejects a name that would reach outside the hooks directory', async () => {
    const r = await createTempRepo()
    for (const name of ['../escape', 'nested/name', '..', '.', '']) {
      await expect(setHookEnabled(r.repo, name, true)).rejects.toThrow(/Invalid hook name/)
      await expect(setHookEnabled(r.repo, name, false)).rejects.toThrow(/Invalid hook name/)
    }
    expect(await fs.readdir(path.join(r.dir, '.git'))).not.toContain('escape')
  })
})

describe('saveHook', () => {
  it('writes an executable script that git runs', async () => {
    const r = await createTempRepo()
    await r.write('a.txt', 'one\n')
    await r.commit('first')
    await saveHook(r.repo, 'pre-commit', FAILING_HOOK)
    const file = path.join(r.dir, '.git', 'hooks', 'pre-commit')
    expect(await fs.readFile(file, 'utf8')).toBe(FAILING_HOOK)
    expect(await mode(file)).toBe(0o755)
    expect(await tryCommit(r)).toBeInstanceOf(GitError)
    expect(await exists(path.join(r.dir, '.git', 'hook-ran'))).toBe(true)
  })

  it('overwrites an existing script and keeps it executable', async () => {
    const r = await createTempRepo()
    await saveHook(r.repo, 'commit-msg', '#!/bin/sh\nexit 1\n')
    await fs.chmod(path.join(r.dir, '.git', 'hooks', 'commit-msg'), 0o644)
    await saveHook(r.repo, 'commit-msg', '#!/bin/sh\nexit 0\n')
    expect(await fs.readFile(path.join(r.dir, '.git', 'hooks', 'commit-msg'), 'utf8')).toBe('#!/bin/sh\nexit 0\n')
    expect(await mode(path.join(r.dir, '.git', 'hooks', 'commit-msg'))).toBe(0o755)
    expect(await listHooks(r.repo)).toHaveLength(1)
  })

  it('keeps a disabled hook disabled when its script is edited', async () => {
    const r = await createTempRepo()
    await saveHook(r.repo, 'pre-commit', FAILING_HOOK)
    await setHookEnabled(r.repo, 'pre-commit', false)
    await saveHook(r.repo, 'pre-commit', '#!/bin/sh\nnew script\n')

    expect(await exists(path.join(r.dir, '.git', 'hooks', 'pre-commit'))).toBe(false)
    expect(await listHooks(r.repo)).toEqual([
      { name: 'pre-commit', enabled: false, exists: true, path: path.join(r.repo.rootDir, '.git', 'hooks', 'pre-commit.disabled'), content: '#!/bin/sh\nnew script\n' },
    ])
    await setHookEnabled(r.repo, 'pre-commit', true)
    expect((await listHooks(r.repo))[0]).toMatchObject({ enabled: true, content: '#!/bin/sh\nnew script\n' })
  })

  it('creates the hooks directory when core.hooksPath names one that is missing', async () => {
    const r = await createTempRepo()
    await r.git(['config', 'core.hooksPath', 'brand-new'])
    await saveHook(r.repo, 'pre-push', '#!/bin/sh\n')
    expect(await mode(path.join(r.dir, 'brand-new', 'pre-push'))).toBe(0o755)
    expect((await listHooks(r.repo))[0]).toMatchObject({ name: 'pre-push', enabled: true })
  })

  it('rejects a name that would reach outside the hooks directory', async () => {
    const r = await createTempRepo()
    for (const name of ['../escape', 'nested/name', '..', '.']) {
      await expect(saveHook(r.repo, name, '#!/bin/sh\n')).rejects.toThrow(/Invalid hook name/)
    }
    expect(await fs.readdir(path.join(r.dir, '.git'))).not.toContain('escape')
    expect(await listHooks(r.repo)).toEqual([])
  })
})
