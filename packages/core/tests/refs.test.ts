import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { GitError, Repo } from '../src/git/repo'
import { getHead, getRefs, listBranches, listRemotes, listStashes, listSubmodules, listTags } from '../src/git/refs'
import { createRepoTemplate, createTempRepo, type RepoTemplate, type TestRepo } from './helpers'

let commitTemplate: RepoTemplate<{ sha: string }> | null = null

beforeAll(async () => {
  commitTemplate = await createRepoTemplate(async (t) => {
    await t.write('a.txt', 'first\n')
    const sha = await t.commit('first')
    return { sha }
  })
})

afterAll(async () => {
  await commitTemplate?.cleanup()
  commitTemplate = null
})

async function repoWithCommit(message = 'first') {
  if (message === 'first') {
    const t = await commitTemplate!.clone()
    return { t, sha: commitTemplate!.data.sha }
  }
  const t = await createTempRepo()
  await t.write('a.txt', `${message}\n`)
  const sha = await t.commit(message)
  return { t, sha }
}

/** A repository whose `main` tracks `origin/main`, pushed to a local bare repository. */
async function repoWithOrigin() {
  const { t } = await repoWithCommit('one')
  const origin = await createTempRepo({ bare: true })
  await t.git(['remote', 'add', 'origin', origin.dir])
  await t.git(['push', '-q', '-u', 'origin', 'main'])
  return { t, origin }
}

/** `git for-each-ref` output for one ref and one field, straight from git. */
async function refField(t: TestRepo, ref: string, field: string): Promise<string> {
  return (await t.git(['for-each-ref', ref, `--format=%(${field})`])).trim()
}

describe('getHead', () => {
  it('names the branch and its commit', async () => {
    const { t, sha } = await repoWithCommit()
    expect(await getHead(t.repo)).toEqual({ type: 'branch', name: 'main', sha })
  })

  it('reports an unborn branch', async () => {
    const t = await createTempRepo()
    expect(await getHead(t.repo)).toEqual({ type: 'unborn', name: 'main' })
    await t.write('a.txt', 'staged only\n')
    await t.git(['add', 'a.txt'])
    expect(await getHead(t.repo)).toEqual({ type: 'unborn', name: 'main' })
  })

  it('reports a detached HEAD', async () => {
    const { t, sha } = await repoWithCommit()
    await t.git(['checkout', '--detach', 'HEAD'])
    expect(await getHead(t.repo)).toEqual({ type: 'detached', sha })
  })
})

describe('getRefs', () => {
  it('returns nothing for an empty repository', async () => {
    const t = await createTempRepo()
    expect(await getRefs(t.repo)).toEqual([])
  })

  it('lists local and remote-tracking branches and tags', async () => {
    const { t, sha } = await repoWithCommit()
    await t.write('b.txt', 'b\n')
    const second = await t.commit('second')
    await t.git(['branch', 'feature/nested'])
    await t.git(['tag', 'light', 'HEAD~1'])
    await t.git(['tag', '-a', 'annot', '-m', 'a tag', 'HEAD~1'])

    const origin = await createTempRepo({ bare: true })
    await t.git(['remote', 'add', 'origin', origin.dir])
    await t.git(['push', '-q', 'origin', 'main'])
    await t.git(['push', '-q', 'origin', 'feature/nested'])

    expect(await getRefs(t.repo)).toEqual([
      { name: 'refs/heads/feature/nested', shortName: 'feature/nested', type: 'head', sha: second },
      { name: 'refs/heads/main', shortName: 'main', type: 'head', sha: second },
      { name: 'refs/remotes/origin/feature/nested', shortName: 'origin/feature/nested', type: 'remote', sha: second, remote: 'origin', remoteBranch: 'feature/nested' },
      { name: 'refs/remotes/origin/main', shortName: 'origin/main', type: 'remote', sha: second, remote: 'origin', remoteBranch: 'main' },
      // The annotated tag is peeled to the commit it points at.
      { name: 'refs/tags/annot', shortName: 'annot', type: 'tag', sha },
      { name: 'refs/tags/light', shortName: 'light', type: 'tag', sha },
    ])
  })

  it('names the remote HEAD like any other remote-tracking ref', async () => {
    const { t, sha } = await repoWithCommit()
    const origin = await createTempRepo({ bare: true })
    await t.git(['remote', 'add', 'origin', origin.dir])
    await t.git(['push', '-q', 'origin', 'main'])
    await t.git(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'])

    const refs = await getRefs(t.repo)
    expect(refs.find((ref) => ref.name === 'refs/remotes/origin/HEAD')).toEqual({
      name: 'refs/remotes/origin/HEAD',
      shortName: 'origin/HEAD',
      type: 'remote',
      sha,
      remote: 'origin',
      remoteBranch: 'HEAD',
      symref: 'refs/remotes/origin/main',
    })
  })
})

describe('listBranches', () => {
  it('returns nothing for an empty repository', async () => {
    const t = await createTempRepo()
    expect(await listBranches(t.repo)).toEqual([])
  })

  it('lists local branches with the current one marked', async () => {
    const { t, sha } = await repoWithCommit()
    await t.git(['branch', 'feature'])

    const branches = await listBranches(t.repo)
    expect(branches.map((branch) => branch.name)).toEqual(['feature', 'main'])
    expect(branches[0]).toEqual({
      name: 'feature',
      shortName: 'feature',
      sha,
      isLocal: true,
      isRemote: false,
      isCurrent: false,
      ahead: 0,
      behind: 0,
      gone: false,
    })
    expect(branches[1]).toMatchObject({ name: 'main', shortName: 'main', isLocal: true, isCurrent: true })
    // A branch without upstream has no upstream fields at all.
    for (const key of ['upstream', 'upstreamRemote', 'upstreamBranch', 'remote']) {
      expect(key in branches[1]).toBe(false)
    }
  })

  it('marks no branch as current on a detached HEAD', async () => {
    const { t } = await repoWithCommit()
    await t.git(['checkout', '--detach', 'HEAD'])
    expect((await listBranches(t.repo)).every((branch) => !branch.isCurrent)).toBe(true)
  })

  it('reports a branch in sync with its upstream', async () => {
    const { t } = await repoWithOrigin()
    expect((await listBranches(t.repo)).find((branch) => branch.name === 'main')).toMatchObject({
      isCurrent: true,
      upstream: 'origin/main',
      upstreamRemote: 'origin',
      upstreamBranch: 'main',
      ahead: 0,
      behind: 0,
      gone: false,
    })
  })

  it('reports ahead, behind and both against the upstream', async () => {
    const { t } = await repoWithOrigin()
    const main = async () => (await listBranches(t.repo)).find((branch) => branch.name === 'main')

    await t.write('a.txt', 'two\n')
    await t.commit('two')
    expect(await main()).toMatchObject({ ahead: 1, behind: 0, gone: false })

    await t.git(['push', '-q', 'origin', 'main'])
    expect(await main()).toMatchObject({ ahead: 0, behind: 0 })

    // origin/main moves on without the local branch.
    await t.git(['checkout', '-q', '-b', 'temporary'])
    await t.write('a.txt', 'three\n')
    await t.commit('three')
    await t.git(['push', '-q', 'origin', 'temporary:main'])
    await t.git(['fetch', '-q', 'origin'])
    await t.git(['checkout', '-q', 'main'])
    await t.git(['branch', '-q', '-D', 'temporary'])
    expect(await main()).toMatchObject({ ahead: 0, behind: 1 })

    await t.write('a.txt', 'four\n')
    await t.commit('four')
    expect(await main()).toMatchObject({ ahead: 1, behind: 1 })
  })

  it('reports an upstream that is gone', async () => {
    const { t } = await repoWithOrigin()
    await t.git(['update-ref', '-d', 'refs/remotes/origin/main'])
    expect((await listBranches(t.repo)).find((branch) => branch.name === 'main')).toMatchObject({
      upstream: 'origin/main',
      upstreamRemote: 'origin',
      upstreamBranch: 'main',
      ahead: 0,
      behind: 0,
      gone: true,
    })
  })

  it('reports a local branch that is the upstream of another', async () => {
    const { t } = await repoWithCommit()
    await t.git(['branch', 'feature'])
    await t.git(['branch', '--set-upstream-to=main', 'feature'])
    const feature = (await listBranches(t.repo)).find((branch) => branch.name === 'feature')
    expect(feature).toMatchObject({ upstream: 'main', upstreamBranch: 'main', ahead: 0, behind: 0 })
    expect('upstreamRemote' in feature!).toBe(false)
  })

  it('lists remote-tracking branches after the local ones', async () => {
    const { t, sha } = await repoWithCommit()
    const origin = await createTempRepo({ bare: true })
    await t.git(['remote', 'add', 'origin', origin.dir])
    await t.git(['push', '-q', 'origin', 'main'])
    await t.git(['branch', 'feature/deep'])
    await t.git(['push', '-q', 'origin', 'feature/deep'])

    const branches = await listBranches(t.repo)
    expect(branches.map((branch) => branch.name)).toEqual(['feature/deep', 'main', 'origin/feature/deep', 'origin/main'])
    expect(branches[2]).toEqual({
      name: 'origin/feature/deep',
      shortName: 'feature/deep',
      sha,
      isLocal: false,
      isRemote: true,
      remote: 'origin',
      isCurrent: false,
      ahead: 0,
      behind: 0,
      gone: false,
    })
    expect(branches[3]).toMatchObject({ name: 'origin/main', shortName: 'main', remote: 'origin', isRemote: true })
  })

  it('lists the branches of a remote, but not its HEAD, which only points at one of them', async () => {
    const { t } = await repoWithCommit()
    const origin = await createTempRepo({ bare: true })
    await t.git(['remote', 'add', 'origin', origin.dir])
    await t.git(['push', '-q', 'origin', 'main'])
    await t.git(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'])

    expect((await listBranches(t.repo)).filter((branch) => branch.isRemote).map((branch) => branch.name)).toEqual(['origin/main'])
    // The ref itself still exists, so undoing and redoing keeps it in step.
    expect((await getRefs(t.repo)).some((ref) => ref.name === 'refs/remotes/origin/HEAD')).toBe(true)
  })
})

describe('listTags', () => {
  it('returns nothing when there are no tags', async () => {
    const { t } = await repoWithCommit()
    expect(await listTags(t.repo)).toEqual([])
  })

  it('tells lightweight tags from annotated ones', async () => {
    const { t, sha } = await repoWithCommit()
    await t.write('b.txt', 'b\n')
    const second = await t.commit('second')
    await t.git(['tag', 'light', second])
    await t.git(['tag', '-a', 'annot', '-m', 'Release 1\n\nBody of the tag.\n\n', second])
    await t.git(['tag', 'nested/v1', 'HEAD~1'])

    const tags = await listTags(t.repo)
    const annotId = await refField(t, 'refs/tags/annot', 'objectname')
    const tagTime = Number(await refField(t, 'refs/tags/annot', 'taggerdate:unix'))
    expect(tags).toEqual([
      { name: 'annot', sha: second, refSha: annotId, annotated: true, message: 'Release 1\n\nBody of the tag.', tagger: { name: 'Cal Committer', email: 'cal@example.com' }, date: tagTime * 1000 },
      { name: 'light', sha: second, refSha: second, annotated: false },
      { name: 'nested/v1', sha, refSha: sha, annotated: false },
    ])
    // A lightweight tag has no tag fields at all.
    for (const key of ['message', 'tagger', 'date']) {
      expect(key in tags[1]).toBe(false)
      expect(key in tags[2]).toBe(false)
    }
  })

  it('sorts tags by name, bytewise', async () => {
    const { t } = await repoWithCommit()
    for (const name of ['v2', 'v10', 'v1', 'V9', 'a']) await t.git(['tag', name])
    expect((await listTags(t.repo)).map((tag) => tag.name)).toEqual(['V9', 'a', 'v1', 'v10', 'v2'])
  })
})

describe('listRemotes', () => {
  it('returns nothing without remotes', async () => {
    const t = await createTempRepo()
    expect(await listRemotes(t.repo)).toEqual([])
  })

  it('makes origin the default', async () => {
    const t = await createTempRepo()
    await t.git(['remote', 'add', 'upstream', '/tmp/upstream'])
    await t.git(['remote', 'add', 'origin', '/tmp/origin'])
    expect(await listRemotes(t.repo)).toEqual([
      { name: 'origin', fetchUrl: '/tmp/origin', isDefault: true },
      { name: 'upstream', fetchUrl: '/tmp/upstream', isDefault: false },
    ])
  })

  it('makes the only remote the default', async () => {
    const t = await createTempRepo()
    await t.git(['remote', 'add', 'upstream', '/tmp/upstream'])
    expect(await listRemotes(t.repo)).toEqual([{ name: 'upstream', fetchUrl: '/tmp/upstream', isDefault: true }])
  })

  it('sets pushUrl only when a separate push URL is configured', async () => {
    const t = await createTempRepo()
    await t.git(['remote', 'add', 'plain', '/tmp/plain'])
    await t.git(['remote', 'add', 'split', '/tmp/split-fetch'])
    await t.git(['config', 'remote.split.pushurl', '/tmp/split-push'])
    // Neither is `origin` and there are two, so without an upstream neither is the default.
    expect(await listRemotes(t.repo)).toEqual([
      { name: 'plain', fetchUrl: '/tmp/plain', isDefault: false },
      { name: 'split', fetchUrl: '/tmp/split-fetch', pushUrl: '/tmp/split-push', isDefault: false },
    ])
  })

  it('falls back to the remote of the current branch upstream', async () => {
    const { t, origin } = await repoWithOrigin()
    // Rename the remote so that neither `origin` nor a single remote decides.
    await t.git(['remote', 'add', 'other', origin.dir])
    await t.git(['remote', 'rename', 'origin', 'first'])
    await t.git(['config', 'branch.main.remote', 'other'])
    await t.git(['update-ref', 'refs/remotes/other/main', 'HEAD'])

    const remotes = await listRemotes(t.repo)
    expect(remotes.map((remote) => [remote.name, remote.isDefault])).toEqual([
      ['first', false],
      ['other', true],
    ])
  })

  it('has no default remote when nothing points at one', async () => {
    const t = await createTempRepo()
    await t.write('a.txt', 'a\n')
    await t.commit('first')
    await t.git(['remote', 'add', 'one', '/tmp/one'])
    await t.git(['remote', 'add', 'two', '/tmp/two'])
    expect((await listRemotes(t.repo)).every((remote) => !remote.isDefault)).toBe(true)
  })
})

describe('listStashes', () => {
  it('returns nothing without stashes', async () => {
    const t = await createTempRepo()
    expect(await listStashes(t.repo)).toEqual([])
  })

  it('lists stashes newest first with their base commit', async () => {
    const { t, sha } = await repoWithCommit()
    const stashTime = async (commit: string) => Number((await t.git(['log', '-1', '--format=%ct', commit])).trim())

    await t.write('a.txt', 'wip\n')
    await t.git(['stash', 'push', '-q', '-m', 'my custom message'])
    const first = (await t.git(['rev-parse', 'refs/stash'])).trim()
    const firstTime = await stashTime(first)
    await t.write('b.txt', 'untracked\n')
    await t.write('a.txt', 'wip again\n')
    await t.git(['stash', 'push', '-q', '-u'])
    const second = (await t.git(['rev-parse', 'refs/stash'])).trim()

    const stashes = await listStashes(t.repo)
    expect(stashes).toHaveLength(2)
    expect(stashes[1]).toMatchObject({ index: 1, sha: first, message: 'my custom message', branch: 'main', baseSha: sha, untracked: false })
    expect(stashes[0]).toMatchObject({ index: 0, sha: second, message: 'first', branch: 'main', baseSha: sha, untracked: true })
    // Dates are committer dates in milliseconds.
    expect(stashes[0].date).toBe((await stashTime(second)) * 1000)
    expect(stashes[1].date).toBe(firstTime * 1000)
  })

  it('quotes the subject of the commit a WIP stash was made on', async () => {
    const t = await createTempRepo()
    await t.write('a.txt', 'a\n')
    const base = await t.commit('Fix: the thing\n\nAnd a body line.\n')
    await t.write('a.txt', 'changed\n')
    await t.git(['stash', 'push', '-q'])

    const [stash] = await listStashes(t.repo)
    // The subject ends at its first colon; the commit's body is left out.
    expect(stash).toMatchObject({ message: 'Fix: the thing', branch: 'main', baseSha: base, untracked: false })
  })

  it('flattens a subject that runs over several lines', async () => {
    const t = await createTempRepo()
    await t.write('a.txt', 'a\n')
    await t.git(['add', 'a.txt'])
    await t.repo.run(['commit', '-q', '-m', 'One: subject line\nand a second line'])
    const base = (await t.git(['rev-parse', 'HEAD'])).trim()
    await t.write('a.txt', 'changed\n')
    await t.git(['stash', 'push', '-q'])
    const [stash] = await listStashes(t.repo)
    // Without a blank line the second line still belongs to the subject, run together on one line.
    expect(stash).toMatchObject({ message: 'One: subject line and a second line', branch: 'main', baseSha: base })
  })

  it('names the branch of a stash made on a detached HEAD as no branch', async () => {
    const { t } = await repoWithCommit()
    await t.git(['checkout', '--detach', 'HEAD'])
    await t.write('a.txt', 'changed\n')
    await t.git(['stash', 'push', '-q'])
    await t.write('a.txt', 'changed again\n')
    await t.git(['stash', 'push', '-q', '-m', 'detached work'])
    const stashes = await listStashes(t.repo)
    expect(stashes.map((stash) => [stash.branch, stash.message])).toEqual([
      ['(no branch)', 'detached work'],
      ['(no branch)', 'first'],
    ])
  })
})

describe('listSubmodules', () => {
  let sharedSource: TestRepo | null = null

  beforeAll(async () => {
    const source = await createTempRepo({ autoCleanup: false })
    await source.write('a.txt', 'one\n')
    await source.commit('sub one')
    await source.write('a.txt', 'two\n')
    await source.commit('sub two')
    sharedSource = source
  })

  afterAll(async () => {
    await sharedSource?.cleanup()
    sharedSource = null
  })

  /** A repository with a submodule that is a clone of `source`, committed at its recorded commit. */
  async function repoWithSubmodule(submodulePath = 'sub', branch?: string) {
    const source = sharedSource!
    const t = await createTempRepo()
    await t.write('a.txt', 'super\n')
    await t.commit('first')
    await t.git(['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', ...(branch ? ['-b', branch] : []), source.dir, submodulePath])
    await t.commit('add submodule')
    const recorded = (await t.git(['rev-parse', `HEAD:${submodulePath}`])).trim()
    return { t, source, recorded, inside: path.join(t.dir, submodulePath) }
  }

  it('returns nothing without a .gitmodules file', async () => {
    const t = await createTempRepo()
    expect(await listSubmodules(t.repo)).toEqual([])
    await t.write('a.txt', 'a\n')
    await t.commit('first')
    expect(await listSubmodules(t.repo)).toEqual([])
  })

  it('describes a clean submodule', async () => {
    const { t, source, recorded } = await repoWithSubmodule()
    expect(await listSubmodules(t.repo)).toEqual([
      {
        name: 'sub',
        path: 'sub',
        url: source.dir,
        sha: recorded,
        initialized: true,
        modified: false,
        untracked: false,
        ahead: 0,
        behind: 0,
      },
    ])
  })

  it('keeps a dotted name, a branch and a path with spaces and unicode', async () => {
    const { t, source, recorded } = await repoWithSubmodule('libs/v1.2/ünï sub', 'main')
    const submodules = await listSubmodules(t.repo)
    expect(submodules).toHaveLength(1)
    expect(submodules[0]).toEqual({
      name: 'libs/v1.2/ünï sub',
      path: 'libs/v1.2/ünï sub',
      url: source.dir,
      sha: recorded,
      branch: 'main',
      initialized: true,
      modified: false,
      untracked: false,
      ahead: 0,
      behind: 0,
    })
  })

  it('reports modified and untracked content inside the submodule', async () => {
    const { t, recorded } = await repoWithSubmodule()
    const current = async () => (await listSubmodules(t.repo))[0]

    await t.write('sub/untracked.txt', 'x')
    expect(await current()).toMatchObject({ sha: recorded, modified: false, untracked: true, ahead: 0, behind: 0 })

    await t.write('sub/a.txt', 'dirty\n')
    expect(await current()).toMatchObject({ sha: recorded, modified: true, untracked: true })

    await t.remove('sub/untracked.txt')
    await t.git(['checkout', '--', 'a.txt'], path.join(t.dir, 'sub'))
    expect(await current()).toMatchObject({ modified: false, untracked: false })
  })

  it('reports another commit checked out in the submodule', async () => {
    const { t, recorded, inside } = await repoWithSubmodule()
    const older = (await t.git(['rev-parse', 'HEAD~1'], inside)).trim()
    await t.git(['checkout', '-q', 'HEAD~1'], inside)
    const [submodule] = await listSubmodules(t.repo)
    // The checked-out commit is reported, not the recorded one.
    expect(submodule).toMatchObject({ sha: older, initialized: true, modified: true, untracked: false })
    expect(recorded).not.toBe(older)
  })

  it('reports a submodule that is not initialised', async () => {
    const { t, recorded } = await repoWithSubmodule()
    await t.git(['-c', 'protocol.file.allow=always', 'submodule', 'deinit', '-q', 'sub'])
    const [submodule] = await listSubmodules(t.repo)
    expect(submodule).toMatchObject({ path: 'sub', sha: recorded, initialized: false, modified: false, untracked: false, ahead: 0, behind: 0 })
  })

  it('reports a submodule that is declared but no longer in the index', async () => {
    const { t } = await repoWithSubmodule()
    await t.git(['rm', '-q', '--cached', 'sub'])
    const [submodule] = await listSubmodules(t.repo)
    expect(submodule).toMatchObject({ path: 'sub', sha: '', initialized: false, modified: false })
  })

  it('counts commits ahead of and behind the submodule upstream', async () => {
    const { t, inside } = await repoWithSubmodule()
    const tracking = async () => (await listSubmodules(t.repo))[0]
    // Submodules are checked out with a detached HEAD, which has no upstream.
    expect(await tracking()).toMatchObject({ ahead: 0, behind: 0 })

    await t.git(['checkout', '-q', '-b', 'tracking', 'origin/main'], inside)
    await t.git(['commit', '-q', '--allow-empty', '-m', 'ahead one'], inside)
    await t.git(['commit', '-q', '--allow-empty', '-m', 'ahead two'], inside)
    expect(await tracking()).toMatchObject({ ahead: 2, behind: 0 })

    // Move the branch back: the commits only on the upstream count as behind.
    await t.git(['reset', '-q', '--hard', 'HEAD~3'], inside)
    expect(await tracking()).toMatchObject({ ahead: 0, behind: 1 })

    await t.git(['checkout', '-q', '--detach', 'origin/main~1'], inside)
    expect(await tracking()).toMatchObject({ ahead: 0, behind: 0 })
  })
})

describe('errors', () => {
  it('rejects with a GitError outside a repository', async () => {
    const t = await createTempRepo({ init: false })
    const dir = path.join(t.dir, '.git')
    const outside = new Repo({ rootDir: t.dir, gitDir: dir, commonDir: dir, isBare: false, isLinkedWorktree: false, env: t.env })
    for (const read of [getHead, getRefs, listBranches, listTags, listRemotes, listStashes]) {
      await expect(read(outside)).rejects.toBeInstanceOf(GitError)
    }
  })
})
