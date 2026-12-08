import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import type { GitProgress } from '../src/types'
import { abortOperation, getOperation } from '../src/git/integration'
import { addRemote, AuthError, clone, fetch, lsRemote, pull, push, PushRejectedError, remoteFailure, removeRemote, setRemoteUrl } from '../src/git/remote'
import { GitError, openRepo, setGitEnv } from '../src/git/repo'
import { createRepoTemplate, createTempRepo, type RepoTemplate, type TestRepo } from './helpers'

/** Trimmed git output, for comparisons. */
const out = (r: TestRepo, args: string[]): Promise<string> => r.git(args).then((text) => text.trimEnd())

/** Trimmed git output of a command run in `cwd`, with the same isolated configuration as `r`. */
const inDir = (r: TestRepo, cwd: string, args: string[]): Promise<string> => r.git(args, cwd).then((text) => text.trimEnd())

const subjects = (r: TestRepo, count: number): Promise<string[]> => out(r, ['log', '--format=%s', `-${count}`]).then((text) => text.split('\n'))

const exists = (file: string): Promise<boolean> => fs.access(file).then(() => true, () => false)

/** A private directory under the system temp dir, removed when the test finishes. */
async function tempRoot(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `opengit-remote-test-${prefix}-`))
  onTestFinished(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

interface Fixture {
  r: TestRepo
  /** `origin`: a bare repository next to `r`, with `main` and `feature` on it. */
  bare: TestRepo
  url: string
  base: string
  one: string
  feature: string
}

let remoteTemplates: {
  r: RepoTemplate<{ base: string; one: string; feature: string }>
  bare: RepoTemplate
} | null = null

beforeAll(async () => {
  const bare = await createRepoTemplate(() => undefined, { bare: true })
  const r = await createRepoTemplate(async (repo) => {
    await repo.write('f.txt', 'line1\nline2\nline3\n')
    await repo.write('base.txt', 'base\n')
    const base = await repo.commit('base')
    await repo.write('one.txt', 'one\n')
    const one = await repo.commit('one')
    await repo.git(['checkout', '-q', '-b', 'feature'])
    await repo.write('feat.txt', 'feat\n')
    const feature = await repo.commit('feature work')
    await repo.git(['checkout', '-q', 'main'])
    await repo.git(['remote', 'add', 'origin', bare.template.dir])
    await repo.git(['push', '-q', '-u', 'origin', 'main', 'feature'])
    return { base, one, feature }
  })
  remoteTemplates = { r, bare }
})

afterAll(async () => {
  await Promise.all([remoteTemplates?.r.cleanup(), remoteTemplates?.bare.cleanup()])
  remoteTemplates = null
})

async function pointOriginTo(repo: TestRepo, oldBareDir: string, newBareDir: string): Promise<void> {
  const configFile = path.join(repo.dir, '.git', 'config')
  const config = await fs.readFile(configFile, 'utf8')
  await fs.writeFile(configFile, config.replaceAll(oldBareDir, newBareDir))
}

/**
 * A repository whose `origin` is a bare repository on the local filesystem, so
 * every test goes through git's real remote machinery without any network.
 */
async function fixture(): Promise<Fixture> {
  const templates = remoteTemplates!
  const [r, bare] = await Promise.all([templates.r.clone(), templates.bare.clone()])
  await pointOriginTo(r, templates.bare.template.dir, bare.dir)
  return { r, bare, url: bare.dir, ...templates.r.data }
}

/** A second clone of the remote, to make the remote move on behind `r`'s back. */
async function secondClone(f: Fixture): Promise<TestRepo> {
  const other = await createTempRepo({ init: false })
  await f.r.git(['clone', '-q', f.url, other.dir])
  return other
}

/** Push `main` from a second clone so the remote gains a commit `r` lacks; returns its sha. */
async function advanceRemote(f: Fixture, file = 'remote.txt', message = 'remote work'): Promise<string> {
  const other = await secondClone(f)
  await other.write(file, `${file}\n`)
  const sha = await other.commit(message)
  await other.git(['push', '-q', 'origin', 'main'])
  return sha
}

/** Commit a new file on the current branch of `r`; returns its sha. */
async function commitLocally(f: Fixture, file: string, content = `${file}\n`, message = 'local work'): Promise<string> {
  await f.r.write(file, content)
  return f.r.commit(message)
}

/**
 * A stand-in for `ssh` that answers like a server rejecting the key. git runs it
 * for an `ssh://` URL, so no connection is ever made.
 */
async function rejectedKeySsh(): Promise<string> {
  const file = path.join(await tempRoot('ssh'), 'ssh')
  await fs.writeFile(file, '#!/bin/sh\necho "git@host.invalid: Permission denied (publickey)." >&2\nexit 255\n')
  await fs.chmod(file, 0o755)
  return file
}

const SSH_URL = 'ssh://git@host.invalid/repo.git'

describe('fetch', () => {
  it('brings new commits and branches down without touching local branches', async () => {
    const f = await fixture()
    const other = await secondClone(f)
    await other.write('remote.txt', 'remote\n')
    const remote = await other.commit('remote work')
    await other.git(['push', '-q', 'origin', 'main'])
    await other.git(['checkout', '-q', '-b', 'side'])
    await other.write('side.txt', 'side\n')
    const side = await other.commit('side work')
    await other.git(['push', '-q', 'origin', 'side'])

    await fetch(f.r.repo)
    expect(await out(f.r, ['rev-parse', 'origin/main'])).toBe(remote)
    expect(await out(f.r, ['rev-parse', 'origin/side'])).toBe(side)
    expect(await out(f.r, ['rev-parse', 'main'])).toBe(f.one)
    expect(await f.r.exists('remote.txt')).toBe(false)
  })

  it('fetches every configured remote when no remote is named', async () => {
    const f = await fixture()
    const upstream = await createTempRepo({ bare: true })
    await f.r.git(['remote', 'add', 'upstream', upstream.dir])
    await f.r.git(['push', '-q', 'upstream', 'main'])

    const otherOrigin = await secondClone(f)
    await otherOrigin.write('origin-new.txt', 'origin\n')
    const originMain = await otherOrigin.commit('origin advance')
    await otherOrigin.git(['push', '-q', 'origin', 'main'])

    const otherUpstream = await createTempRepo({ init: false })
    await f.r.git(['clone', '-q', upstream.dir, otherUpstream.dir])
    await otherUpstream.git(['checkout', '-q', '-b', 'upstream-branch'])
    await otherUpstream.write('upstream-new.txt', 'upstream\n')
    const upstreamBranch = await otherUpstream.commit('upstream advance')
    await otherUpstream.git(['push', '-q', 'origin', 'upstream-branch'])

    await fetch(f.r.repo)
    expect(await out(f.r, ['rev-parse', 'origin/main'])).toBe(originMain)
    expect(await out(f.r, ['rev-parse', 'upstream/upstream-branch'])).toBe(upstreamBranch)
  })

  it('succeeds cleanly when a repository has no remotes', async () => {
    const r = await createTempRepo()
    await r.write('a.txt', 'a\n')
    await r.commit('init')
    await expect(fetch(r.repo)).resolves.toBeUndefined()
  })

  it('fetches only what the refspec names', async () => {
    const f = await fixture()
    const remote = await advanceRemote(f)
    await fetch(f.r.repo, { remote: 'origin', refspec: 'feature' })
    expect(await out(f.r, ['rev-parse', 'origin/main'])).toBe(f.one)
    expect(await out(f.r, ['rev-parse', 'origin/feature'])).toBe(f.feature)
    expect(remote).not.toBe(f.one)
  })

  it('prunes remote-tracking branches the remote no longer has, when asked', async () => {
    const f = await fixture()
    await fetch(f.r.repo)
    const other = await secondClone(f)
    await other.git(['push', '-q', 'origin', '--delete', 'feature'])
    const tracking = ['rev-parse', '-q', '--verify', 'refs/remotes/origin/feature']

    await fetch(f.r.repo)
    expect(await out(f.r, tracking)).toBe(f.feature)
    await fetch(f.r.repo, { prune: true })
    await expect(f.r.git(tracking)).rejects.toThrow()
    // The local branch stays.
    expect(await out(f.r, ['rev-parse', 'feature'])).toBe(f.feature)
  })

  it('fetches every tag with tags, depth and force passed through to git', async () => {
    const f = await fixture()
    const other = await secondClone(f)
    await other.git(['checkout', '-q', '-b', 'unfetched'])
    await other.write('unfetched.txt', 'unfetched\n')
    await other.commit('unfetched work')
    await other.git(['tag', 'v9'])
    await other.git(['push', '-q', 'origin', 'unfetched', 'v9'])

    // A tag is only followed automatically when it names a commit that was fetched.
    await fetch(f.r.repo, { remote: 'origin', refspec: 'main' })
    await expect(f.r.git(['rev-parse', '-q', '--verify', 'refs/tags/v9'])).rejects.toThrow()
    await fetch(f.r.repo, { remote: 'origin', tags: true, force: true })
    expect(await out(f.r, ['rev-parse', 'v9'])).toBe(await out(other, ['rev-parse', 'v9^{commit}']))

    await f.r.git(['remote', 'add', 'file', pathToFileURL(f.url).href])
    await fetch(f.r.repo, { remote: 'file', depth: 1 })
    expect(await out(f.r, ['rev-parse', '--is-shallow-repository'])).toBe('true')
  })

  it('accepts a progress callback', async () => {
    const f = await fixture()
    await advanceRemote(f)
    const events: GitProgress[] = []
    await expect(fetch(f.r.repo, { onProgress: (progress) => events.push(progress) })).resolves.toBeUndefined()
    // git reports little progress for a small local transfer; whatever it reports is well-formed.
    for (const event of events) expect(event.percent).toBeGreaterThanOrEqual(0)
  })

  it('rejects an unknown remote with a plain GitError', async () => {
    const f = await fixture()
    const promise = fetch(f.r.repo, { remote: 'nosuch' })
    await expect(promise).rejects.toBeInstanceOf(GitError)
    await expect(promise).rejects.not.toBeInstanceOf(AuthError)
    await expect(promise).rejects.toThrow(/does not appear to be a git repository/)
  })

  it('raises AuthError when git cannot authenticate', async () => {
    const f = await fixture()
    const repo = (await openRepo(f.r.dir, { env: { ...f.r.env, GIT_SSH_COMMAND: await rejectedKeySsh() } }))!
    await f.r.git(['remote', 'add', 'ssh', SSH_URL])
    const promise = fetch(repo, { remote: 'ssh' })
    await expect(promise).rejects.toBeInstanceOf(AuthError)
    await expect(promise).rejects.toBeInstanceOf(GitError)
    await expect(promise).rejects.toMatchObject({ name: 'AuthError', stderr: expect.stringContaining('Permission denied (publickey)') })
  })
})

describe('push', () => {
  it('pushes the current branch to its upstream', async () => {
    const f = await fixture()
    const two = await commitLocally(f, 'two.txt')
    await push(f.r.repo)
    expect(await out(f.bare, ['rev-parse', 'main'])).toBe(two)
    expect(await out(f.bare, ['rev-parse', 'feature'])).toBe(f.feature)
  })

  it('sets the upstream when asked, so later pushes need no options', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', '-b', 'topic'])
    const topic = await commitLocally(f, 'topic.txt')
    await push(f.r.repo, { setUpstream: true })
    expect(await out(f.bare, ['rev-parse', 'topic'])).toBe(topic)
    expect(await out(f.r, ['config', 'branch.topic.remote'])).toBe('origin')
    expect(await out(f.r, ['config', 'branch.topic.merge'])).toBe('refs/heads/topic')

    const more = await commitLocally(f, 'topic.txt', 'more\n')
    await push(f.r.repo)
    expect(await out(f.bare, ['rev-parse', 'topic'])).toBe(more)
  })

  it('pushes a branch named explicitly although it has no upstream, and gives it none', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', '-b', 'lonely'])
    const lonely = await commitLocally(f, 'lonely.txt')
    await push(f.r.repo, { branch: 'lonely' })
    expect(await out(f.bare, ['rev-parse', 'lonely'])).toBe(lonely)
    await expect(f.r.git(['config', '--get', 'branch.lonely.remote'])).rejects.toThrow()
  })

  it('rejects pushing the current branch when it has no upstream', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', '-b', 'lonely'])
    await commitLocally(f, 'lonely.txt')
    const promise = push(f.r.repo)
    await expect(promise).rejects.toBeInstanceOf(GitError)
    await expect(promise).rejects.not.toBeInstanceOf(PushRejectedError)
    await expect(promise).rejects.toThrow(/has no upstream branch/)
    await expect(f.bare.git(['rev-parse', '-q', '--verify', 'refs/heads/lonely'])).rejects.toThrow()
  })

  it('treats an empty remote string as omitted and pushes an explicit branch without setting upstream', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', '-b', 'topic'])
    const topic = await commitLocally(f, 'topic.txt')
    await push(f.r.repo, { remote: '', setUpstream: true })
    expect(await out(f.bare, ['rev-parse', 'topic'])).toBe(topic)
    expect(await out(f.r, ['config', 'branch.topic.remote'])).toBe('origin')

    await f.r.git(['checkout', '-q', '-b', 'lonely'])
    const lonely = await commitLocally(f, 'lonely.txt')
    await push(f.r.repo, { remote: 'origin', branch: 'lonely', setUpstream: false })
    expect(await out(f.bare, ['rev-parse', 'lonely'])).toBe(lonely)
    await expect(f.r.git(['config', '--get', 'branch.lonely.remote'])).rejects.toThrow()
  })

  it('falls back to origin when there are several remotes', async () => {
    const f = await fixture()
    const other = await createTempRepo({ bare: true })
    await f.r.git(['remote', 'add', 'other', other.dir])
    await f.r.git(['checkout', '-q', '-b', 'lonely'])
    const lonely = await commitLocally(f, 'lonely.txt')
    await push(f.r.repo, { branch: 'lonely' })
    expect(await out(f.bare, ['rev-parse', 'lonely'])).toBe(lonely)
    await expect(other.git(['rev-parse', '-q', '--verify', 'refs/heads/lonely'])).rejects.toThrow()
  })

  it('falls back to the only remote there is when it is not called origin', async () => {
    const f = await fixture()
    await f.r.git(['remote', 'rename', 'origin', 'up'])
    await f.r.git(['checkout', '-q', '-b', 'lonely'])
    const lonely = await commitLocally(f, 'lonely.txt')
    await push(f.r.repo, { branch: 'lonely' })
    expect(await out(f.bare, ['rev-parse', 'lonely'])).toBe(lonely)
  })

  it('pushes to the remote of the branch\'s upstream', async () => {
    const f = await fixture()
    const otherBare = await createTempRepo({ bare: true })
    await f.r.git(['remote', 'add', 'other', otherBare.dir])
    await f.r.git(['push', '-q', 'other', 'main'])
    await f.r.git(['checkout', '-q', '-b', 'twin', 'main'])
    await f.r.git(['branch', '--set-upstream-to=other/main', 'twin'])
    const twin = await commitLocally(f, 'twin.txt')
    await push(f.r.repo)
    expect(await out(otherBare, ['rev-parse', 'twin'])).toBe(twin)
    await expect(f.bare.git(['rev-parse', '-q', '--verify', 'refs/heads/twin'])).rejects.toThrow()
  })

  it('raises PushRejectedError when the remote has commits the branch lacks, and leaves the remote alone', async () => {
    const f = await fixture()
    const remote = await advanceRemote(f)
    const local = await commitLocally(f, 'local.txt')
    const promise = push(f.r.repo)
    await expect(promise).rejects.toBeInstanceOf(PushRejectedError)
    await expect(promise).rejects.toBeInstanceOf(Error)
    // git's reason is "fetch first" or "non-fast-forward", depending on whether the remote-tracking branch is stale.
    await expect(promise).rejects.toMatchObject({ name: 'PushRejectedError', message: expect.stringContaining('[rejected]') })
    expect(await out(f.bare, ['rev-parse', 'main'])).toBe(remote)
    expect(await out(f.r, ['rev-parse', 'main'])).toBe(local)
  })

  it('overwrites the remote with force', async () => {
    const f = await fixture()
    await advanceRemote(f)
    const local = await commitLocally(f, 'local.txt')
    await push(f.r.repo, { force: true })
    expect(await out(f.bare, ['rev-parse', 'main'])).toBe(local)
  })

  it('refuses a lease the remote no longer satisfies, and honours it once it does', async () => {
    const f = await fixture()
    await advanceRemote(f, 'first.txt', 'first work')
    await commitLocally(f, 'local.txt')
    await push(f.r.repo, { force: true })

    const remote = await advanceRemote(f, 'second.txt', 'second work')
    const local = await commitLocally(f, 'local.txt', 'changed\n', 'changed work')
    // The lease is the remote-tracking branch, which still says the remote is at the previous local commit.
    const promise = push(f.r.repo, { forceWithLease: true })
    await expect(promise).rejects.toBeInstanceOf(PushRejectedError)
    await expect(promise).rejects.toThrow(/stale info/)
    expect(await out(f.bare, ['rev-parse', 'main'])).toBe(remote)

    await fetch(f.r.repo)
    await push(f.r.repo, { forceWithLease: true })
    expect(await out(f.bare, ['rev-parse', 'main'])).toBe(local)
  })

  it('is not raised when the push fails without being refused: an unknown branch or one already deleted', async () => {
    const f = await fixture()
    // Both also end in "failed to push some refs", which is why a rejection needs its own marker.
    for (const options of [{ remote: 'origin', branch: 'nosuchbranch' }, { remote: 'origin', delete: true, branch: 'nosuchbranch' }]) {
      const promise = push(f.r.repo, options)
      await expect(promise).rejects.toBeInstanceOf(GitError)
      await expect(promise).rejects.not.toBeInstanceOf(PushRejectedError)
      await expect(promise).rejects.not.toBeInstanceOf(AuthError)
    }
    expect(await out(f.bare, ['rev-parse', 'main'])).toBe(f.one)
  })

  it('deletes a branch on the remote and keeps the local one', async () => {
    const f = await fixture()
    await push(f.r.repo, { delete: true, branch: 'feature' })
    await expect(f.bare.git(['rev-parse', '-q', '--verify', 'refs/heads/feature'])).rejects.toThrow()
    expect(await out(f.r, ['rev-parse', 'feature'])).toBe(f.feature)
  })

  it('pushes the tags along with the branch', async () => {
    const f = await fixture()
    await f.r.git(['tag', 'v2', f.one])
    const two = await commitLocally(f, 'two.txt')
    await push(f.r.repo, { tags: true })
    expect(await out(f.bare, ['rev-parse', 'v2'])).toBe(f.one)
    expect(await out(f.bare, ['rev-parse', 'main'])).toBe(two)
  })

  it('pushes tags from a detached HEAD, but no branch', async () => {
    const f = await fixture()
    await f.r.git(['tag', 'v2', f.one])
    await f.r.git(['checkout', '-q', '--detach'])
    await push(f.r.repo, { tags: true })
    expect(await out(f.bare, ['rev-parse', 'v2'])).toBe(f.one)
    await expect(push(f.r.repo)).rejects.toThrow(/HEAD is detached/)
  })

  it('rejects when there is no remote to push to', async () => {
    const r = await createTempRepo()
    await r.write('a.txt', 'a\n')
    await r.commit('a')
    await expect(push(r.repo, { branch: 'main' })).rejects.toThrow(/No remote to push to/)
  })

  it('reports progress', async () => {
    const f = await fixture()
    await commitLocally(f, 'two.txt')
    const events: GitProgress[] = []
    await push(f.r.repo, { onProgress: (progress) => events.push(progress) })
    expect(events.map((event) => event.phase)).toContain('Writing objects')
    expect(events.length).toBeGreaterThan(1)
    for (const event of events) {
      expect(event.percent).toBeGreaterThanOrEqual(0)
      expect(event.percent).toBeLessThanOrEqual(100)
      expect(event.text).toContain(event.phase)
    }
  })

  it('rejects an unknown remote with a plain GitError', async () => {
    const f = await fixture()
    const promise = push(f.r.repo, { remote: 'nosuch', branch: 'main' })
    await expect(promise).rejects.toBeInstanceOf(GitError)
    await expect(promise).rejects.not.toBeInstanceOf(AuthError)
    await expect(promise).rejects.not.toBeInstanceOf(PushRejectedError)
    await expect(promise).rejects.toThrow(/does not appear to be a git repository/)
  })

  it('raises AuthError when git cannot authenticate', async () => {
    const f = await fixture()
    const repo = (await openRepo(f.r.dir, { env: { ...f.r.env, GIT_SSH_COMMAND: await rejectedKeySsh() } }))!
    await f.r.git(['remote', 'add', 'ssh', SSH_URL])
    const promise = push(repo, { remote: 'ssh', branch: 'main' })
    await expect(promise).rejects.toBeInstanceOf(AuthError)
    await expect(promise).rejects.not.toBeInstanceOf(PushRejectedError)
    await expect(promise).rejects.toMatchObject({ name: 'AuthError', stderr: expect.stringContaining('Permission denied (publickey)') })
  })
})

describe('pull', () => {
  it('reports an up-to-date branch as a no-op', async () => {
    const f = await fixture()
    expect(await pull(f.r.repo)).toEqual({ status: 'noop', detail: 'already-up-to-date', conflicted: [] })
    expect(await out(f.r, ['rev-parse', 'main'])).toBe(f.one)
  })

  it('fast-forwards to the remote', async () => {
    const f = await fixture()
    const remote = await advanceRemote(f)
    expect(await pull(f.r.repo)).toEqual({ status: 'clean', detail: 'fast-forwarded', conflicted: [] })
    expect(await out(f.r, ['rev-parse', 'main'])).toBe(remote)
    expect(await f.r.read('remote.txt')).toBe('remote.txt\n')
  })

  it('merges when both sides have moved', async () => {
    const f = await fixture()
    const remote = await advanceRemote(f)
    const local = await commitLocally(f, 'local.txt')
    expect(await pull(f.r.repo)).toEqual({ status: 'clean', detail: 'merged', conflicted: [] })
    expect(await out(f.r, ['log', '-1', '--format=%P'])).toBe(`${local} ${remote}`)
    expect(await f.r.read('local.txt')).toBe('local.txt\n')
    expect(await f.r.read('remote.txt')).toBe('remote.txt\n')
  })

  it('reports the conflicts of the merge, and aborting restores the branch', async () => {
    const f = await fixture()
    const other = await secondClone(f)
    await other.write('f.txt', 'remote\nline2\nline3\n')
    const remote = await other.commit('remote f')
    await other.git(['push', '-q', 'origin', 'main'])
    await f.r.write('f.txt', 'local\nline2\nline3\n')
    const local = await f.r.commit('local f')

    expect(await pull(f.r.repo)).toEqual({ status: 'conflicts', detail: 'conflicts', conflicted: ['f.txt'] })
    expect(await out(f.r, ['status', '--porcelain'])).toContain('UU f.txt')
    expect(await getOperation(f.r.repo)).toEqual({ type: 'merge', heads: [remote], origHead: local, message: "Merge remote-tracking branch 'origin/main'", conflicted: ['f.txt'] })
    await abortOperation(f.r.repo)
    expect(await out(f.r, ['rev-parse', 'main'])).toBe(local)
    expect(await f.r.read('f.txt')).toBe('local\nline2\nline3\n')
  })

  it('rebases the local commits on top of the remote with rebase', async () => {
    const f = await fixture()
    const remote = await advanceRemote(f)
    const local = await commitLocally(f, 'local.txt')
    expect(await pull(f.r.repo, { rebase: true })).toEqual({ status: 'clean', conflicted: [] })
    expect(await subjects(f.r, 3)).toEqual(['local work', 'remote work', 'one'])
    expect(await out(f.r, ['log', '-1', '--format=%P'])).toBe(remote)
    expect(await out(f.r, ['rev-parse', 'HEAD~1'])).toBe(remote)
    expect(local).not.toBe(await out(f.r, ['rev-parse', 'main']))
    expect(await getOperation(f.r.repo)).toBeNull()
  })

  it('reports the conflicts of the rebase, and aborting restores the branch', async () => {
    const f = await fixture()
    const other = await secondClone(f)
    await other.write('f.txt', 'remote\nline2\nline3\n')
    await other.commit('remote f')
    await other.git(['push', '-q', 'origin', 'main'])
    await f.r.write('f.txt', 'local\nline2\nline3\n')
    const local = await f.r.commit('local f')

    expect(await pull(f.r.repo, { rebase: true })).toEqual({ status: 'conflicts', conflicted: ['f.txt'] })
    expect(await getOperation(f.r.repo)).toMatchObject({ type: 'rebase', branch: 'main', origHead: local, stoppedForEdit: false, conflicted: ['f.txt'] })
    await abortOperation(f.r.repo)
    expect(await out(f.r, ['rev-parse', 'main'])).toBe(local)
    expect(await out(f.r, ['symbolic-ref', '--short', 'HEAD'])).toBe('main')
    expect(await f.r.read('f.txt')).toBe('local\nline2\nline3\n')
  })

  it('refuses a ff-only pull of diverged branches without changing anything', async () => {
    const f = await fixture()
    await advanceRemote(f)
    const local = await commitLocally(f, 'local.txt')
    await expect(pull(f.r.repo, { ffOnly: true })).rejects.toThrow(/Not possible to fast-forward/)
    expect(await out(f.r, ['rev-parse', 'main'])).toBe(local)
    expect(await f.r.exists('remote.txt')).toBe(false)
    // The remote-tracking branch was still fetched.
    expect(await out(f.r, ['rev-parse', 'origin/main'])).not.toBe(f.one)
  })

  it('stashes local changes around a rebase pull with autostash', async () => {
    const f = await fixture()
    const remote = await advanceRemote(f)
    await f.r.write('base.txt', 'uncommitted\n')
    await expect(pull(f.r.repo, { rebase: true })).rejects.toThrow(/unstaged changes/)
    expect(await out(f.r, ['rev-parse', 'main'])).toBe(f.one)

    expect(await pull(f.r.repo, { rebase: true, autostash: true })).toEqual({ status: 'clean', conflicted: [] })
    expect(await out(f.r, ['rev-parse', 'main'])).toBe(remote)
    expect(await f.r.read('base.txt')).toBe('uncommitted\n')
    expect(await out(f.r, ['stash', 'list'])).toBe('')
  })

  it('stashes local changes around a merge pull with autostash', async () => {
    const f = await fixture()
    const other = await secondClone(f)
    await other.write('f.txt', 'remote\nline2\nline3\n')
    const remote = await other.commit('remote f')
    await other.git(['push', '-q', 'origin', 'main'])
    await f.r.write('f.txt', 'line1\nline2\ndirty\n')
    // The merge changes f.txt, so git refuses while it has local changes.
    await expect(pull(f.r.repo)).rejects.toThrow(/would be overwritten by merge/)
    expect(await out(f.r, ['rev-parse', 'main'])).toBe(f.one)

    expect(await pull(f.r.repo, { autostash: true })).toEqual({ status: 'clean', detail: 'fast-forwarded', conflicted: [] })
    expect(await out(f.r, ['rev-parse', 'main'])).toBe(remote)
    expect(await f.r.read('f.txt')).toBe('remote\nline2\ndirty\n')
    expect(await out(f.r, ['stash', 'list'])).toBe('')
  })

  it('pulls the branch named like the current one from another remote', async () => {
    const f = await fixture()
    const otherBare = await createTempRepo({ bare: true })
    await f.r.git(['remote', 'add', 'other', otherBare.dir])
    await f.r.git(['checkout', '-q', '-b', 'elsewhere', 'main'])
    const elsewhere = await commitLocally(f, 'elsewhere.txt')
    await f.r.git(['push', '-q', 'other', 'elsewhere:main'])
    await f.r.git(['checkout', '-q', 'main'])

    expect(await pull(f.r.repo, { remote: 'other' })).toEqual({ status: 'clean', detail: 'fast-forwarded', conflicted: [] })
    expect(await out(f.r, ['rev-parse', 'main'])).toBe(elsewhere)
    // Pulling from the upstream remote again is then a no-op.
    expect(await pull(f.r.repo)).toEqual({ status: 'noop', detail: 'already-up-to-date', conflicted: [] })
  })

  it('reports local changes that conflict on their way back from an autostash', async () => {
    const f = await fixture()
    const other = await secondClone(f)
    await other.write('f.txt', 'remote\nline2\nline3\n')
    const remote = await other.commit('remote f')
    await other.git(['push', '-q', 'origin', 'main'])
    // The same first line is changed here, uncommitted.
    await f.r.write('f.txt', 'local\nline2\nline3\n')

    expect(await pull(f.r.repo, { autostash: true })).toEqual({ status: 'clean', detail: 'fast-forwarded', conflicted: ['f.txt'], stashConflicts: true })
    expect(await out(f.r, ['rev-parse', 'main'])).toBe(remote)
    expect(await out(f.r, ['status', '--porcelain'])).toContain('UU f.txt')
    // The pull is over: the conflict is only between the result and the saved change.
    expect(await getOperation(f.r.repo)).toBeNull()
    expect(await out(f.r, ['stash', 'list'])).toMatch(/autostash$/)
  })

  it('pulls a branch other than the upstream when one is named', async () => {
    const f = await fixture()
    const local = await commitLocally(f, 'local.txt')

    // `main` tracks `origin/main`; `feature` is merged in instead, and does not become the upstream.
    expect(await pull(f.r.repo, { branch: 'feature' })).toEqual({ status: 'clean', detail: 'merged', conflicted: [] })
    expect(await out(f.r, ['log', '-1', '--format=%P'])).toBe(`${local} ${f.feature}`)
    expect(await f.r.read('feat.txt')).toBe('feat\n')
    expect(await out(f.r, ['rev-parse', '--abbrev-ref', 'main@{upstream}'])).toBe('origin/main')
  })

  it('rebases onto a branch other than the upstream when one is named', async () => {
    const f = await fixture()
    await commitLocally(f, 'local.txt')
    expect(await pull(f.r.repo, { branch: 'feature', rebase: true })).toEqual({ status: 'clean', conflicted: [] })
    expect(await out(f.r, ['log', '-1', '--format=%P'])).toBe(f.feature)
  })

  it('rejects a named branch the remote does not have, leaving the branch as it was', async () => {
    const f = await fixture()
    await expect(pull(f.r.repo, { branch: 'nosuch' })).rejects.toBeInstanceOf(GitError)
    expect(await out(f.r, ['rev-parse', 'main'])).toBe(f.one)
  })

  it('rejects a branch that has no upstream', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', '-b', 'lonely'])
    const lonely = await commitLocally(f, 'lonely.txt')
    const promise = pull(f.r.repo)
    await expect(promise).rejects.toBeInstanceOf(GitError)
    await expect(promise).rejects.toThrow(/has no upstream branch/)
    expect(await out(f.r, ['rev-parse', 'HEAD'])).toBe(lonely)
  })

  it('rejects a detached HEAD', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', '--detach'])
    await expect(pull(f.r.repo)).rejects.toThrow(/HEAD is detached/)
  })

  it('rejects an unknown remote with a plain GitError', async () => {
    const f = await fixture()
    const promise = pull(f.r.repo, { remote: 'nosuch' })
    await expect(promise).rejects.toBeInstanceOf(GitError)
    await expect(promise).rejects.not.toBeInstanceOf(AuthError)
    expect(await out(f.r, ['rev-parse', 'main'])).toBe(f.one)
  })

  it('raises AuthError when git cannot authenticate', async () => {
    const f = await fixture()
    const repo = (await openRepo(f.r.dir, { env: { ...f.r.env, GIT_SSH_COMMAND: await rejectedKeySsh() } }))!
    await f.r.git(['remote', 'add', 'ssh', SSH_URL])
    const promise = pull(repo, { remote: 'ssh' })
    await expect(promise).rejects.toBeInstanceOf(AuthError)
    await expect(promise).rejects.toMatchObject({ name: 'AuthError', stderr: expect.stringContaining('Permission denied (publickey)') })
    expect(await out(f.r, ['rev-parse', 'main'])).toBe(f.one)
    expect(await getOperation(f.r.repo)).toBeNull()
  })
})

describe('remote management', () => {
  it('adds a remote', async () => {
    const f = await fixture()
    await addRemote(f.r.repo, 'upstream', '/tmp/upstream.git')
    expect(await out(f.r, ['remote'])).toBe('origin\nupstream')
    expect(await out(f.r, ['config', 'remote.upstream.url'])).toBe('/tmp/upstream.git')
  })

  it('rejects adding a remote that exists', async () => {
    const f = await fixture()
    await expect(addRemote(f.r.repo, 'origin', '/tmp/other.git')).rejects.toThrow(/already exists/)
    expect(await out(f.r, ['config', 'remote.origin.url'])).toBe(f.url)
  })

  it('removes a remote along with its remote-tracking branches', async () => {
    const f = await fixture()
    await addRemote(f.r.repo, 'mirror', f.url)
    await fetch(f.r.repo, { remote: 'mirror' })
    expect(await out(f.r, ['rev-parse', '-q', '--verify', 'refs/remotes/mirror/main'])).toBe(f.one)
    await removeRemote(f.r.repo, 'mirror')
    expect(await out(f.r, ['remote'])).toBe('origin')
    await expect(f.r.git(['rev-parse', '-q', '--verify', 'refs/remotes/mirror/main'])).rejects.toThrow()
  })

  it('rejects removing a remote that does not exist', async () => {
    const f = await fixture()
    await expect(removeRemote(f.r.repo, 'nosuch')).rejects.toThrow(/No such remote/)
  })

  it('sets the URL used for fetching, leaving the push URL alone', async () => {
    const f = await fixture()
    await setRemoteUrl(f.r.repo, 'origin', '/tmp/fetch.git')
    expect(await out(f.r, ['remote', 'get-url', 'origin'])).toBe('/tmp/fetch.git')
    expect(await out(f.r, ['remote', 'get-url', '--push', 'origin'])).toBe('/tmp/fetch.git')
    await setRemoteUrl(f.r.repo, 'origin', '/tmp/push.git', 'push')
    expect(await out(f.r, ['remote', 'get-url', 'origin'])).toBe('/tmp/fetch.git')
    expect(await out(f.r, ['remote', 'get-url', '--push', 'origin'])).toBe('/tmp/push.git')
  })
})

describe('lsRemote', () => {
  it('lists every ref of a repository, with the HEAD entry', async () => {
    const f = await fixture()
    await f.r.git(['tag', 'v1', f.base])
    await f.r.git(['push', '-q', 'origin', 'v1'])
    expect((await lsRemote(f.url)).sort((a, b) => a.ref.localeCompare(b.ref))).toEqual([
      { ref: 'HEAD', sha: f.one },
      { ref: 'refs/heads/feature', sha: f.feature },
      { ref: 'refs/heads/main', sha: f.one },
      { ref: 'refs/tags/v1', sha: f.base },
    ])
  })

  it('keeps the HEAD entry when limited to heads', async () => {
    const f = await fixture()
    expect((await lsRemote(f.url, { heads: true })).map((ref) => ref.ref).sort()).toEqual(['HEAD', 'refs/heads/feature', 'refs/heads/main'])
    expect((await lsRemote(f.url, { heads: true })).find((ref) => ref.ref === 'HEAD')).toEqual({ ref: 'HEAD', sha: f.one })
  })

  it('limits the listing to tags with tags', async () => {
    const f = await fixture()
    await f.r.git(['tag', 'v1', f.base])
    await f.r.git(['push', '-q', 'origin', 'v1'])
    expect(await lsRemote(f.url, { tags: true })).toEqual([{ ref: 'refs/tags/v1', sha: f.base }])
    expect((await lsRemote(f.url, { heads: true, tags: true })).map((ref) => ref.ref).sort()).toEqual(['HEAD', 'refs/heads/feature', 'refs/heads/main', 'refs/tags/v1'])
  })

  it('needs no local repository', async () => {
    const f = await fixture()
    const dir = await tempRoot('nowhere')
    const before = process.cwd()
    process.chdir(dir)
    try {
      expect((await lsRemote(f.url, { heads: true })).length).toBe(3)
    } finally {
      process.chdir(before)
    }
  })

  it('rejects a location that is not a repository', async () => {
    const dir = await tempRoot('empty')
    await expect(lsRemote(path.join(dir, 'missing'))).rejects.toThrow(/does not appear to be a git repository/)
    await expect(lsRemote(dir)).rejects.toThrow(/does not appear to be a git repository/)
  })

  it('raises AuthError when git cannot authenticate', async () => {
    setGitEnv({ GIT_SSH_COMMAND: await rejectedKeySsh() })
    try {
      const promise = lsRemote(SSH_URL)
      await expect(promise).rejects.toBeInstanceOf(AuthError)
      await expect(promise).rejects.toMatchObject({ name: 'AuthError', stderr: expect.stringContaining('Permission denied (publickey)') })
    } finally {
      setGitEnv({ GIT_SSH_COMMAND: undefined })
    }
  })
})

describe('clone', () => {
  it('clones into a new directory', async () => {
    const f = await fixture()
    const dir = path.join(await tempRoot('clone'), 'repo')
    await clone(f.url, dir)
    expect(await inDir(f.r, dir, ['symbolic-ref', '--short', 'HEAD'])).toBe('main')
    expect(await inDir(f.r, dir, ['rev-parse', 'HEAD'])).toBe(f.one)
    expect(await inDir(f.r, dir, ['rev-parse', 'origin/feature'])).toBe(f.feature)
    expect(await inDir(f.r, dir, ['config', 'remote.origin.url'])).toBe(f.url)
    expect(await inDir(f.r, dir, ['config', 'branch.main.remote'])).toBe('origin')
    expect(await fs.readFile(path.join(dir, 'one.txt'), 'utf8')).toBe('one\n')
  })

  it('clones into an existing empty directory', async () => {
    const f = await fixture()
    const dir = path.join(await tempRoot('clone'), 'empty')
    await fs.mkdir(dir)
    await clone(f.url, dir)
    expect(await inDir(f.r, dir, ['rev-parse', 'HEAD'])).toBe(f.one)
  })

  it('rejects a directory that is not empty before running anything', async () => {
    const f = await fixture()
    const dir = path.join(await tempRoot('clone'), 'full')
    await fs.mkdir(dir)
    await fs.writeFile(path.join(dir, 'keep.txt'), 'keep\n')
    await expect(clone(f.url, dir)).rejects.toThrow(/already exists and is not an empty directory/)
    // Rejected here, not by git: the error carries no command.
    const promise = clone(f.url, dir)
    await expect(promise).rejects.not.toBeInstanceOf(GitError)
    expect(await fs.readdir(dir)).toEqual(['keep.txt'])
  })

  it('rejects a path that is a file', async () => {
    const f = await fixture()
    const file = path.join(await tempRoot('clone'), 'a-file')
    await fs.writeFile(file, 'not a directory\n')
    const promise = clone(f.url, file)
    await expect(promise).rejects.toThrow(/already exists and is not an empty directory/)
    await expect(promise).rejects.not.toBeInstanceOf(GitError)
    expect(await fs.readFile(file, 'utf8')).toBe('not a directory\n')
  })

  it('clones one branch at a depth over a file URL', async () => {
    const f = await fixture()
    const dir = path.join(await tempRoot('clone'), 'shallow')
    await clone(pathToFileURL(f.url).href, dir, { branch: 'feature', depth: 1 })
    expect(await inDir(f.r, dir, ['symbolic-ref', '--short', 'HEAD'])).toBe('feature')
    expect(await inDir(f.r, dir, ['rev-parse', '--is-shallow-repository'])).toBe('true')
    expect(await inDir(f.r, dir, ['rev-list', '--count', 'HEAD'])).toBe('1')
  })

  it('clones without a working tree with bare', async () => {
    const f = await fixture()
    const dir = path.join(await tempRoot('clone'), 'bare.git')
    await clone(f.url, dir, { bare: true })
    expect(await inDir(f.r, dir, ['rev-parse', '--is-bare-repository'])).toBe('true')
    expect(await inDir(f.r, dir, ['rev-parse', 'main'])).toBe(f.one)
    expect(await inDir(f.r, dir, ['rev-parse', 'feature'])).toBe(f.feature)
  })

  it('clones the submodules with recursive', async () => {
    const sub = await createTempRepo()
    await sub.write('sub.txt', 'sub\n')
    await sub.commit('sub')
    const f = await fixture()
    // git only allows a submodule at a local path when told so explicitly.
    await f.r.git(['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub.dir, 'vendor/sub'])
    await f.r.git(['commit', '-q', '-m', 'add submodule'])
    await f.r.git(['push', '-q', 'origin', 'main'])

    const plain = path.join(await tempRoot('clone'), 'plain')
    await clone(f.url, plain)
    // An ordinary clone records the submodule but does not fill it in.
    expect(await inDir(f.r, plain, ['submodule', 'status'])).toMatch(/^-[0-9a-f]+ vendor\/sub$/)
    expect(await exists(path.join(plain, 'vendor', 'sub', 'sub.txt'))).toBe(false)

    setGitEnv({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'protocol.file.allow', GIT_CONFIG_VALUE_0: 'always' })
    try {
      const recursive = path.join(await tempRoot('clone'), 'recursive')
      await clone(f.url, recursive, { recursive: true })
      expect(await inDir(f.r, recursive, ['submodule', 'status'])).toMatch(/^ [0-9a-f]+ vendor\/sub/)
      expect(await fs.readFile(path.join(recursive, 'vendor', 'sub', 'sub.txt'), 'utf8')).toBe('sub\n')
    } finally {
      setGitEnv({ GIT_CONFIG_COUNT: undefined, GIT_CONFIG_KEY_0: undefined, GIT_CONFIG_VALUE_0: undefined })
    }
  })

  it('rejects a branch that does not exist', async () => {
    const f = await fixture()
    const dir = path.join(await tempRoot('clone'), 'nobranch')
    await expect(clone(f.url, dir, { branch: 'nosuch' })).rejects.toThrow(/Remote branch nosuch not found/)
    expect(await exists(dir)).toBe(false)
  })

  it('rejects a repository that does not exist', async () => {
    const dir = await tempRoot('clone')
    await expect(clone(path.join(dir, 'missing'), path.join(dir, 'repo'))).rejects.toThrow(/does not exist/)
    expect(await fs.readdir(dir)).toEqual([])
  })

  it('reports progress over a file URL', async () => {
    const f = await fixture()
    const events: GitProgress[] = []
    await clone(pathToFileURL(f.url).href, path.join(await tempRoot('clone'), 'repo'), { onProgress: (progress) => events.push(progress) })
    const phases = events.map((event) => event.phase)
    expect(phases).toContain('Receiving objects')
    expect(phases).toContain('Resolving deltas')
    for (const event of events) {
      expect(event.percent).toBeGreaterThanOrEqual(0)
      expect(event.percent).toBeLessThanOrEqual(100)
      expect(event.text).toContain(event.phase)
    }
  })

  it('raises AuthError when git cannot authenticate', async () => {
    const dir = await tempRoot('clone')
    setGitEnv({ GIT_SSH_COMMAND: await rejectedKeySsh() })
    try {
      const promise = clone(SSH_URL, path.join(dir, 'repo'))
      await expect(promise).rejects.toBeInstanceOf(AuthError)
      await expect(promise).rejects.toMatchObject({ name: 'AuthError', stderr: expect.stringContaining('Permission denied (publickey)') })
    } finally {
      setGitEnv({ GIT_SSH_COMMAND: undefined })
    }
    expect(await fs.readdir(dir)).toEqual([])
  })
})

describe('remoteFailure', () => {
  it('classifies "could not read Password" without terminal prompts disabled as AuthError', () => {
    const error = new GitError(
      "fatal: could not read Password for 'https://danyo1399@github.com': No such device or address",
      ['push'],
      128,
      '',
      "fatal: could not read Password for 'https://danyo1399@github.com': No such device or address\n",
      '/repo',
    )
    expect(remoteFailure(error, true)).toBeInstanceOf(AuthError)
  })
})
