import { describe, expect, it } from 'vitest'
import type { GitflowConfig } from '../src/types'
import { finishGitflowBranch, gitflowConfig, gitflowKindOf, gitflowNameOf, initGitflow, startGitflowBranch } from '../src/git/gitflow'
import { createTempRepo, type TestRepo } from './helpers'

const shaOf = async (r: TestRepo, ref: string): Promise<string> => (await r.git(['rev-parse', ref])).trim()
const subjects = async (r: TestRepo, ref: string): Promise<string[]> => (await r.git(['log', '--format=%s', ref])).trim().split('\n')
const exists = async (r: TestRepo, ref: string): Promise<boolean> => (await r.git(['rev-parse', '--verify', '--quiet', ref]).then(() => true, () => false))
const configOf = (r: TestRepo): Promise<GitflowConfig> => gitflowConfig(r.repo) as Promise<GitflowConfig>

/** Commit a file of the given content under the current branch. */
async function change(r: TestRepo, file: string, content: string): Promise<void> {
  await r.write(file, content)
  await r.git(['add', '-A'])
  await r.git(['commit', '-q', '-m', `${file}: ${content.trim()}`])
}

/** A repository with `main` holding one commit and Gitflow initialised on it, so that `develop` is there too. */
async function initialised(): Promise<TestRepo> {
  const r = await createTempRepo()
  await change(r, 'base.txt', 'base\n')
  await initGitflow(r.repo, { main: 'main', develop: 'develop', feature: 'feature/', release: 'release/', hotfix: 'hotfix/', versionTag: 'v' })
  return r
}

describe('Gitflow configuration', () => {
  it('is not there until initialised, and is then kept where git-flow keeps it', async () => {
    const r = await createTempRepo()
    await change(r, 'base.txt', 'base\n')
    expect(await gitflowConfig(r.repo)).toBeNull()
    // Before anything is set, there is no develop to start from.
    expect(await exists(r, 'develop')).toBe(false)
    await initGitflow(r.repo, { main: 'main', develop: 'dev', feature: 'feat/', release: 'rel/', hotfix: 'fix/', versionTag: 'v' })
    expect(await configOf(r)).toEqual({ main: 'main', develop: 'dev', feature: 'feat/', release: 'rel/', hotfix: 'fix/', versionTag: 'v' })
    expect((await r.git(['config', '--get', 'gitflow.branch.develop'])).trim()).toBe('dev')
    // develop is made from main when there is none.
    expect(await shaOf(r, 'dev')).toBe(await shaOf(r, 'main'))
    // Anything unset is git-flow's default.
    await r.git(['config', '--local', '--unset', 'gitflow.prefix.feature'])
    await r.git(['config', '--local', 'gitflow.branch.develop', 'develop'])
    expect((await configOf(r)).develop).toBe('develop')
  })

  it('takes develop from the remote when it has one, and refuses to start without a main', async () => {
    const remote = await createTempRepo()
    await change(remote, 'base.txt', 'base\n')
    await remote.git(['checkout', '-q', '-b', 'develop'])
    await change(remote, 'dev.txt', 'from the remote\n')
    const r = await createTempRepo()
    await change(r, 'base.txt', 'base\n')
    await r.git(['remote', 'add', 'origin', remote.dir])
    await r.git(['fetch', '-q', 'origin'])
    await initGitflow(r.repo, { main: 'main', develop: 'develop', feature: 'feature/', release: 'release/', hotfix: 'hotfix/', versionTag: '' })
    expect(await shaOf(r, 'develop')).toBe(await shaOf(r, 'origin/develop'))

    const empty = await createTempRepo()
    await empty.git(['checkout', '-q', '-b', 'trunk'])
    await change(empty, 'base.txt', 'base\n')
    await expect(initGitflow(empty.repo, { main: 'main', develop: 'develop', feature: 'feature/', release: 'release/', hotfix: 'hotfix/', versionTag: '' })).rejects.toThrow(/no local branch "main"/)
  })
})

describe('Gitflow branch names', () => {
  const config = { main: 'main', develop: 'develop', feature: 'feature/', release: 'release/', hotfix: 'hotfix/', versionTag: '' }
  it('are told by their prefix, and named by what follows it', () => {
    expect(gitflowKindOf(config, 'feature/login')).toBe('feature')
    expect(gitflowKindOf(config, 'release/1.0.0')).toBe('release')
    expect(gitflowKindOf(config, 'hotfix/typo')).toBe('hotfix')
    expect(gitflowKindOf(config, 'main')).toBeNull()
    expect(gitflowKindOf(config, 'featureful')).toBeNull()
    // The prefix alone is not a branch of the kind.
    expect(gitflowKindOf(config, 'feature/')).toBeNull()
    expect(gitflowNameOf(config, 'release/1.0.0')).toBe('1.0.0')
  })
})

describe('starting Gitflow branches', () => {
  it('starts a feature and a release on develop, and a hotfix on main, without checking them out', async () => {
    const r = await initialised()
    await r.git(['checkout', '-q', 'develop'])
    await change(r, 'dev.txt', 'in progress\n')
    expect(await startGitflowBranch(r.repo, await configOf(r), 'feature', 'login')).toBe('feature/login')
    expect(await startGitflowBranch(r.repo, await configOf(r), 'release', '1.0.0')).toBe('release/1.0.0')
    expect(await startGitflowBranch(r.repo, await configOf(r), 'hotfix', 'typo')).toBe('hotfix/typo')
    expect(await shaOf(r, 'feature/login')).toBe(await shaOf(r, 'develop'))
    expect(await shaOf(r, 'release/1.0.0')).toBe(await shaOf(r, 'develop'))
    expect(await shaOf(r, 'hotfix/typo')).toBe(await shaOf(r, 'main'))
    expect((await r.git(['branch', '--show-current'])).trim()).toBe('develop')
    // Not twice.
    await expect(startGitflowBranch(r.repo, await configOf(r), 'feature', 'login')).rejects.toThrow(/already exists/)
  })
})

describe('finishing Gitflow branches', () => {
  it('merges a feature into develop with a merge commit, and deletes it', async () => {
    const r = await initialised()
    const config = await configOf(r)
    await startGitflowBranch(r.repo, config, 'feature', 'login')
    await r.git(['checkout', '-q', 'feature/login'])
    await change(r, 'login.txt', 'a login form\n')
    await r.git(['checkout', '-q', 'develop'])
    await change(r, 'dev.txt', 'other work\n')

    const outcome = await finishGitflowBranch(r.repo, config, 'feature/login')
    expect(outcome).toEqual({ status: 'clean', conflicted: [], done: ['Merged feature/login into develop', 'Deleted feature/login'] })
    expect(await exists(r, 'feature/login')).toBe(false)
    // A merge commit on develop, with the feature as its other parent.
    expect((await r.git(['rev-list', '--parents', '-n', '1', 'develop'])).trim().split(' ')).toHaveLength(3)
    expect(await subjects(r, 'develop')).toContain('login.txt: a login form')
    expect((await r.git(['branch', '--show-current'])).trim()).toBe('develop')
  })

  it('can replay a feature on develop first, and can keep the branch', async () => {
    const r = await initialised()
    const config = await configOf(r)
    await startGitflowBranch(r.repo, config, 'feature', 'login')
    await r.git(['checkout', '-q', 'feature/login'])
    await change(r, 'login.txt', 'a login form\n')
    await r.git(['checkout', '-q', 'develop'])
    await change(r, 'dev.txt', 'other work\n')

    const outcome = await finishGitflowBranch(r.repo, config, 'feature/login', { rebase: true, delete: false })
    expect(outcome.status).toBe('clean')
    expect(outcome.done[0]).toBe('Replayed feature/login on develop')
    // Replayed, the feature's commit sits on what was develop's tip, and is what develop then merged.
    expect(await shaOf(r, 'feature/login~1')).toBe(await shaOf(r, 'develop^1'))
    expect(await shaOf(r, 'develop^2')).toBe(await shaOf(r, 'feature/login'))
    expect(await exists(r, 'feature/login')).toBe(true)
  })

  it('merges a release into main and develop, and tags main with the prefix and its name', async () => {
    const r = await initialised()
    const config = await configOf(r)
    await startGitflowBranch(r.repo, config, 'release', '1.0.0')
    await r.git(['checkout', '-q', 'release/1.0.0'])
    await change(r, 'release.txt', 'the release\n')

    const outcome = await finishGitflowBranch(r.repo, config, 'release/1.0.0', { tagMessage: 'Version 1.0.0' })
    expect(outcome.status).toBe('clean')
    expect(await exists(r, 'release/1.0.0')).toBe(false)
    expect(await subjects(r, 'main')).toContain('release.txt: the release')
    expect(await subjects(r, 'develop')).toContain('release.txt: the release')
    expect(await shaOf(r, 'v1.0.0^{commit}')).toBe(await shaOf(r, 'main'))
    expect((await r.git(['tag', '-l', '--format=%(contents:subject)', 'v1.0.0'])).trim()).toBe('Version 1.0.0')
  })

  it('finishes a hotfix the same way, from main', async () => {
    const r = await initialised()
    const config = await configOf(r)
    await startGitflowBranch(r.repo, config, 'hotfix', '1.0.1')
    await r.git(['checkout', '-q', 'hotfix/1.0.1'])
    await change(r, 'fix.txt', 'the fix\n')

    const outcome = await finishGitflowBranch(r.repo, config, 'hotfix/1.0.1')
    expect(outcome.status).toBe('clean')
    expect(await subjects(r, 'main')).toContain('fix.txt: the fix')
    expect(await subjects(r, 'develop')).toContain('fix.txt: the fix')
    expect((await r.git(['tag', '-l', '--format=%(contents:subject)', 'v1.0.1'])).trim()).toBe('1.0.1')
  })

  it('stops on a conflict, leaving the merge to be resolved, and completes when finished again', async () => {
    const r = await initialised()
    const config = await configOf(r)
    await startGitflowBranch(r.repo, config, 'feature', 'login')
    await r.git(['checkout', '-q', 'feature/login'])
    await change(r, 'shared.txt', 'the feature\n')
    await r.git(['checkout', '-q', 'develop'])
    await change(r, 'shared.txt', 'develop\n')

    const stopped = await finishGitflowBranch(r.repo, config, 'feature/login')
    expect(stopped).toEqual({ status: 'conflicts', conflicted: ['shared.txt'], detail: 'The merge into develop stopped on conflicts.', done: [] })
    expect((await r.git(['branch', '--show-current'])).trim()).toBe('develop')
    expect(await exists(r, 'feature/login')).toBe(true)
    // Nothing more can be done until it is resolved.
    await expect(finishGitflowBranch(r.repo, config, 'feature/login')).rejects.toThrow(/still unresolved/)

    // Resolved as the feature wanted it, and committed.
    await r.write('shared.txt', 'the feature\n')
    await r.git(['add', 'shared.txt'])
    await r.git(['commit', '-q', '--no-edit'])
    const outcome = await finishGitflowBranch(r.repo, config, 'feature/login')
    expect(outcome).toMatchObject({ status: 'clean', conflicted: [] })
    expect(await exists(r, 'feature/login')).toBe(false)
    expect(await r.read('shared.txt')).toBe('the feature\n')
  })

  it('refuses what is not a Gitflow branch, or is not there', async () => {
    const r = await initialised()
    await expect(finishGitflowBranch(r.repo, await configOf(r), 'main')).rejects.toThrow(/not a Gitflow branch/)
    await expect(finishGitflowBranch(r.repo, await configOf(r), 'feature/nowhere')).rejects.toThrow(/no local branch/)
  })
})
