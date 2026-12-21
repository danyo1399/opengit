import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, onTestFinished } from 'vitest'
import { GitError, GitNotFoundError, getGitBinary, openRepo, runGit, setGitBinary } from '../src/git/repo'
import { createTempRepo } from './helpers'

const ORIGINAL_GIT = getGitBinary()

afterEach(() => {
  setGitBinary(ORIGINAL_GIT)
})

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-repo-test-'))
  onTestFinished(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

describe('GitNotFoundError and openRepo spawn handling', () => {
  it('throws serializable GitNotFoundError from runGit when binary is missing (ENOENT)', async () => {
    const missing = path.join(await tempDir(), 'no-such-git')
    setGitBinary(missing)

    let caught: unknown
    try {
      await runGit(['--version'])
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(GitError)
    expect(caught).toBeInstanceOf(GitNotFoundError)
    const err = caught as GitNotFoundError
    expect(err.name).toBe('GitNotFoundError')
    expect(err.binary).toBe(missing)
    expect(err.code).toBe('ENOENT')
    expect(err.message).toContain('could not be found')
    expect(err.message).not.toContain('spawn')
    expect(err.toJSON()).toMatchObject({
      name: 'GitNotFoundError',
      binary: missing,
      code: 'ENOENT',
    })
  })

  it('throws GitNotFoundError even when allowFailure is true', async () => {
    const missing = path.join(await tempDir(), 'no-such-git')
    setGitBinary(missing)

    await expect(runGit(['--version'], { allowFailure: true })).rejects.toBeInstanceOf(GitNotFoundError)
  })

  it.skipIf(process.platform === 'win32')('throws GitNotFoundError on non-executable file (EACCES)', async () => {
    const nonExec = path.join(await tempDir(), 'not-executable-git')
    await fs.writeFile(nonExec, '#!/bin/sh\necho git version 2.47.0\n', { mode: 0o644 })
    setGitBinary(nonExec)

    let caught: unknown
    try {
      await runGit(['--version'])
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(GitNotFoundError)
    const err = caught as GitNotFoundError
    expect(err.code).toBe('EACCES')
    expect(err.message).toContain('not executable')
  })

  it('throws GitNotFoundError from openRepo when binary cannot spawn on a valid repo or plain directory', async () => {
    const repo = await createTempRepo()
    const plain = await tempDir()
    const missing = path.join(await tempDir(), 'no-such-git')
    setGitBinary(missing)

    await expect(openRepo(repo.dir)).rejects.toBeInstanceOf(GitNotFoundError)
    await expect(openRepo(plain)).rejects.toBeInstanceOf(GitNotFoundError)
  })

  it('returns null from openRepo for a non-repository directory or missing directory when git is available', async () => {
    const plain = await tempDir()
    const missingDir = path.join(plain, 'does-not-exist')

    expect(await openRepo(plain)).toBeNull()
    expect(await openRepo(missingDir)).toBeNull()

    // Even with a missing git binary, a non-existent target directory returns null rather than blaming git.
    setGitBinary(path.join(plain, 'no-such-git'))
    expect(await openRepo(missingDir)).toBeNull()
  })
})
