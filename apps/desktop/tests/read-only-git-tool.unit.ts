import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { truncateHead } from '@earendil-works/pi-coding-agent'
import { afterEach, describe, expect, it } from 'vitest'
import { createReadOnlyGitTool, validateReadOnlyGitArgs } from '../src/main/readOnlyGitTool'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

async function makeTempRepo(): Promise<{ dir: string; git: (args: string[]) => Promise<void> }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-ro-git-'))
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))
  const git = (args: string[]) =>
    new Promise<void>((resolve, reject) => {
      execFile(
        'git',
        args,
        {
          cwd: dir,
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: 'Test',
            GIT_AUTHOR_EMAIL: 'test@example.com',
            GIT_COMMITTER_NAME: 'Test',
            GIT_COMMITTER_EMAIL: 'test@example.com',
          },
        },
        (err) => (err ? reject(err) : resolve()),
      )
    })
  await git(['init', '-q', '-b', 'main'])
  return { dir, git }
}

describe('validateReadOnlyGitArgs', () => {
  it('allows read-only subcommands and injects safety flags', () => {
    expect(validateReadOnlyGitArgs(['log', '-n', '5', '--oneline', '-p', '--', 'src/app.ts'])).toEqual({
      ok: true,
      args: ['--no-pager', 'log', '--no-color', '--no-ext-diff', '--no-textconv', '-n', '5', '--oneline', '-p', '--', 'src/app.ts'],
    })
    expect(validateReadOnlyGitArgs(['show', 'HEAD'])).toEqual({
      ok: true,
      args: ['--no-pager', 'show', '--no-color', '--no-ext-diff', '--no-textconv', 'HEAD'],
    })
    expect(validateReadOnlyGitArgs(['diff', 'main..HEAD', '--', '-odd-file.txt'])).toEqual({
      ok: true,
      args: ['--no-pager', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', 'main..HEAD', '--', '-odd-file.txt'],
    })
    expect(validateReadOnlyGitArgs(['blame', 'src/app.ts'])).toEqual({
      ok: true,
      args: ['--no-pager', 'blame', 'src/app.ts'],
    })
  })

  it('allows pathspecs after -- even when named like blocked flags', () => {
    expect(validateReadOnlyGitArgs(['diff', '--', '--output=foo.txt', '-o'])).toEqual({
      ok: true,
      args: ['--no-pager', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--', '--output=foo.txt', '-o'],
    })
  })

  it('rejects empty args, global flags, mutating subcommands, and dangerous flags', () => {
    expect(validateReadOnlyGitArgs([]).ok).toBe(false)
    expect(validateReadOnlyGitArgs(['-c', 'core.pager=cat', 'log']).ok).toBe(false)
    expect(validateReadOnlyGitArgs(['-C', '/tmp', 'status']).ok).toBe(false)
    expect(validateReadOnlyGitArgs(['commit', '-m', 'oops']).ok).toBe(false)
    expect(validateReadOnlyGitArgs(['checkout', '--', 'file.txt']).ok).toBe(false)
    expect(validateReadOnlyGitArgs(['reset', '--hard']).ok).toBe(false)
    expect(validateReadOnlyGitArgs(['branch', '-D', 'feat']).ok).toBe(false)
    expect(validateReadOnlyGitArgs(['diff', '--output=/tmp/out']).ok).toBe(false)
    expect(validateReadOnlyGitArgs(['diff', '-o', '/tmp/out']).ok).toBe(false)
    expect(validateReadOnlyGitArgs(['log', '--ext-diff']).ok).toBe(false)
    expect(validateReadOnlyGitArgs(['show', '--textconv', 'HEAD']).ok).toBe(false)
    expect(validateReadOnlyGitArgs(['log', '--paginate']).ok).toBe(false)
    expect(validateReadOnlyGitArgs(['grep', '-O', 'needle']).ok).toBe(false)
    expect(validateReadOnlyGitArgs(['grep', '--open-files-in-pager', 'needle']).ok).toBe(false)
  })
})

describe('createReadOnlyGitTool', () => {
  it('runs read-only git commands against the repository and truncates huge output', async () => {
    const { dir, git } = await makeTempRepo()
    await fs.writeFile(path.join(dir, 'hello.txt'), 'world\n')
    await git(['add', 'hello.txt'])
    await git(['commit', '-q', '-m', 'initial commit'])

    const bigLines = Array.from({ length: 800 }, (_, i) => `line ${i}`).join('\n') + '\n'
    await fs.writeFile(path.join(dir, 'big.txt'), bigLines)
    await git(['add', 'big.txt'])
    await git(['commit', '-q', '-m', 'add big file'])

    const tool = createReadOnlyGitTool(dir, truncateHead)
    const ctx = {} as never

    const logRes = await tool.execute('call-1', { args: ['log', '--oneline'] }, undefined, undefined, ctx)
    const logText = logRes.content[0]?.type === 'text' ? logRes.content[0].text : ''
    expect(logText).toContain('initial commit')
    expect(logText).toContain('add big file')

    const showRes = await tool.execute('call-2', { args: ['show', 'HEAD'] }, undefined, undefined, ctx)
    const showText = showRes.content[0]?.type === 'text' ? showRes.content[0].text : ''
    expect(showText).toContain('[truncated')
    expect((showRes.details as { truncated?: boolean }).truncated).toBe(true)

    const blockedRes = await tool.execute('call-3', { args: ['reset', '--hard'] }, undefined, undefined, ctx)
    const blockedText = blockedRes.content[0]?.type === 'text' ? blockedRes.content[0].text : ''
    expect(blockedText).toContain('Blocked:')
  })
})
