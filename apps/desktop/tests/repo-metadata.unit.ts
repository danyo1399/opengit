import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createGitApi } from '../src/main/git'
import { resolveEffectiveDefaultBranch } from '../src/main/repoMetadata'
import { RepoManager } from '../src/main/repos'
import { formatPinnedBranchesInline, sanitizeRemote, sanitizeRemoteUrl } from '../src/shared/repoMetadata'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
    encoding: 'utf8',
  }).trim()
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('sanitizeRemoteUrl', () => {
  it('strips userinfo, passwords, tokens, and credential query params from remote URLs', () => {
    expect(sanitizeRemoteUrl('https://alice:supersecret@github.com/octocat/demo.git')).toBe(
      'https://github.com/octocat/demo.git',
    )
    expect(sanitizeRemoteUrl('https://ghp_1234567890abcdefghijklmnop@github.com/octocat/demo.git')).toBe(
      'https://github.com/octocat/demo.git',
    )
    expect(sanitizeRemoteUrl('https://oauth2:glpat-1234567890abcdef@gitlab.com/acme/demo.git')).toBe(
      'https://gitlab.com/acme/demo.git',
    )
    expect(sanitizeRemoteUrl('https://github.com/octocat/demo.git?access_token=secret123&ref=main')).toBe(
      'https://github.com/octocat/demo.git?ref=main',
    )
    expect(sanitizeRemoteUrl('ssh://git:pass123@github.com/octocat/demo.git')).toBe(
      'ssh://git@github.com/octocat/demo.git',
    )
    expect(sanitizeRemoteUrl('user:s3cr3t@example.com:org/repo.git')).toBe('user@example.com:org/repo.git')
    // Clean SSH and local paths stay intact.
    expect(sanitizeRemoteUrl('git@github.com:octocat/demo.git')).toBe('git@github.com:octocat/demo.git')
    expect(sanitizeRemoteUrl('/srv/git/demo.git')).toBe('/srv/git/demo.git')
    expect(sanitizeRemoteUrl(undefined)).toBeUndefined()
  })

  it('sanitizes both fetchUrl and pushUrl on Remote objects', () => {
    const result = sanitizeRemote({
      name: 'origin',
      fetchUrl: 'https://user:secret_fetch@github.com/org/repo.git',
      pushUrl: 'https://ghp_1234567890abcdefghijklmnop@github.com/org/repo.git',
      isDefault: true,
    })
    expect(result).toEqual({
      name: 'origin',
      fetchUrl: 'https://github.com/org/repo.git',
      pushUrl: 'https://github.com/org/repo.git',
      isDefault: true,
    })
  })
})

describe('formatPinnedBranchesInline', () => {
  it('preserves order and bounds count and character length safely', () => {
    expect(formatPinnedBranchesInline([])).toBe('')
    expect(formatPinnedBranchesInline(['develop', 'origin/main'])).toBe('develop, origin/main')
    expect(
      formatPinnedBranchesInline(['b1', 'b2', 'b3', 'b4', 'b5', 'b6', 'b7'], { maxItems: 3 }),
    ).toBe('b1, b2, b3 (+4 more)')
    expect(
      formatPinnedBranchesInline(['feature/very-long-branch-one', 'feature/very-long-branch-two'], { maxChars: 35 }),
    ).toBe('feature/very-long-branch-one (+1 more)')
  })
})

describe('resolveEffectiveDefaultBranch (real git)', () => {
  it('honors opengit.defaultBranch override over remote HEAD, Gitflow, and fallback without relying on raw symbolic-ref', async () => {
    const bare = await makeTempDir('opengit-def-bare-')
    const repo = await makeTempDir('opengit-def-repo-')
    runGit(bare, ['init', '-q', '--bare', '-b', 'main'])
    runGit(repo, ['init', '-q', '-b', 'main'])
    runGit(repo, ['config', 'commit.gpgsign', 'false'])
    await fs.writeFile(path.join(repo, 'a.txt'), 'init\n', 'utf8')
    runGit(repo, ['add', '-A'])
    runGit(repo, ['commit', '-q', '-m', 'init'])
    runGit(repo, ['remote', 'add', 'origin', bare])
    runGit(repo, ['push', '-q', '-u', 'origin', 'main'])
    runGit(repo, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'])

    // Create develop and release branches.
    runGit(repo, ['branch', 'develop'])
    runGit(repo, ['branch', 'release/next'])

    const repos = new RepoManager(() => undefined)
    const git = createGitApi({ repos, onProgress: () => undefined })

    // Without override or Gitflow: resolves from remote HEAD (`main`).
    const remoteHead = await resolveEffectiveDefaultBranch({ git }, repo)
    expect(remoteHead.defaultBranch).toBe('main')
    expect(remoteHead.defaultBranchSource).toBe('remote-head')
    expect(remoteHead.defaultBranchOverride).toBeNull()
    expect(remoteHead.defaultBranchOverrideStale).toBe(false)

    // With Gitflow initialized (develop): Gitflow develop takes precedence over remote HEAD.
    runGit(repo, ['config', 'gitflow.branch.master', 'main'])
    runGit(repo, ['config', 'gitflow.branch.develop', 'develop'])
    const gitflowRes = await resolveEffectiveDefaultBranch({ git }, repo)
    expect(gitflowRes.defaultBranch).toBe('develop')
    expect(gitflowRes.defaultBranchSource).toBe('gitflow')

    // With opengit.defaultBranch override: override wins over BOTH remote HEAD (`main`) and Gitflow (`develop`)!
    runGit(repo, ['config', '--local', 'opengit.defaultBranch', 'release/next'])
    const overrideRes = await resolveEffectiveDefaultBranch({ git }, repo)
    expect(overrideRes.defaultBranch).toBe('release/next')
    expect(overrideRes.defaultBranchSource).toBe('override')
    expect(overrideRes.defaultBranchOverride).toBe('release/next')
    expect(overrideRes.defaultBranchOverrideStale).toBe(false)
    // Raw remote HEAD symbolic-ref is still main, proving resolver did not use raw symbolic-ref.
    expect(runGit(repo, ['symbolic-ref', 'refs/remotes/origin/HEAD'])).toBe('refs/remotes/origin/main')

    // Stale override (points to missing branch) falls back to automatic resolution with overrideStale=true.
    runGit(repo, ['config', '--local', 'opengit.defaultBranch', 'deleted/branch'])
    const staleRes = await resolveEffectiveDefaultBranch({ git }, repo)
    expect(staleRes.defaultBranch).toBe('develop')
    expect(staleRes.defaultBranchSource).toBe('gitflow')
    expect(staleRes.defaultBranchOverride).toBe('deleted/branch')
    expect(staleRes.defaultBranchOverrideStale).toBe(true)
  })

  it('handles unborn, detached HEAD, current-branch fallback, and missing repos gracefully', async () => {
    const unborn = await makeTempDir('opengit-def-unborn-')
    runGit(unborn, ['init', '-q', '-b', 'main'])

    const custom = await makeTempDir('opengit-def-custom-')
    runGit(custom, ['init', '-q', '-b', 'trunk'])
    runGit(custom, ['config', 'commit.gpgsign', 'false'])
    await fs.writeFile(path.join(custom, 'a.txt'), 'one\n', 'utf8')
    runGit(custom, ['add', '-A'])
    runGit(custom, ['commit', '-q', '-m', 'init'])

    const repos = new RepoManager(() => undefined)
    const git = createGitApi({ repos, onProgress: () => undefined })

    // Unborn repo (no commits yet): graceful none without throwing.
    const unbornRes = await resolveEffectiveDefaultBranch({ git }, unborn)
    expect(unbornRes.defaultBranch).toBeNull()
    expect(unbornRes.defaultBranchSource).toBe('none')
    expect(unbornRes.defaultBranchOverrideStale).toBe(false)

    // Non-main/master branch checked out: falls back to current branch.
    const currentRes = await resolveEffectiveDefaultBranch({ git }, custom)
    expect(currentRes.defaultBranch).toBe('trunk')
    expect(currentRes.defaultBranchSource).toBe('current')

    // Detached HEAD with only non-main/master branch `trunk`: none without throwing.
    const sha = runGit(custom, ['rev-parse', 'HEAD'])
    runGit(custom, ['checkout', '-q', '--detach', sha])
    const detachedRes = await resolveEffectiveDefaultBranch({ git }, custom)
    expect(detachedRes.defaultBranch).toBeNull()
    expect(detachedRes.defaultBranchSource).toBe('none')

    // Missing path on disk: graceful none without throwing.
    const missingRes = await resolveEffectiveDefaultBranch({ git }, path.join(custom, 'does-not-exist'))
    expect(missingRes.defaultBranch).toBeNull()
    expect(missingRes.defaultBranchSource).toBe('none')
  })
})
