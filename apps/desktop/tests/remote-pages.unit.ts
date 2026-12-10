import { describe, expect, it } from 'vitest'
import { setGitHubHosts } from '../src/shared/github'
import { branchPage, commitPage, repoPage, tagPage } from '../src/shared/remotePages'

const SHA = 'a'.repeat(40)

describe('repoPage', () => {
  it('resolves GitHub HTTPS, SSH, git, and Enterprise Server URLs', () => {
    for (const url of [
      'https://github.com/octocat/demo',
      'https://github.com/octocat/demo.git',
      'https://github.com/octocat/demo/',
      'git@github.com:octocat/demo.git',
      'ssh://git@github.com/octocat/demo.git',
      'git://github.com/octocat/demo.git',
    ]) {
      expect(repoPage(url), url).toBe('https://github.com/octocat/demo')
    }

    setGitHubHosts(['ghe.example.com'])
    try {
      expect(repoPage('git@ghe.example.com:octocat/demo.git')).toBe('https://ghe.example.com/octocat/demo')
      expect(repoPage('https://ghe.example.com/octocat/demo.git')).toBe('https://ghe.example.com/octocat/demo')
    } finally {
      setGitHubHosts([])
    }
  })

  it('resolves GitLab, Bitbucket, and Azure DevOps URLs', () => {
    expect(repoPage('https://gitlab.com/group/sub/repo.git')).toBe('https://gitlab.com/group/sub/repo')
    expect(repoPage('git@gitlab.com:group/sub/repo.git')).toBe('https://gitlab.com/group/sub/repo')
    expect(repoPage('ssh://git@gitlab.example.com:2222/acme/widget.git')).toBe('https://gitlab.example.com/acme/widget')

    expect(repoPage('https://user@bitbucket.org/team/repo.git')).toBe('https://bitbucket.org/team/repo')
    expect(repoPage('https://ada@example.com@bitbucket.org/team/repo.git')).toBe('https://bitbucket.org/team/repo')
    expect(repoPage('git@bitbucket.org:team/repo.git')).toBe('https://bitbucket.org/team/repo')

    expect(repoPage('https://dev.azure.com/org/My%20Project/_git/repo')).toBe('https://dev.azure.com/org/My%20Project/_git/repo')
    expect(repoPage('git@ssh.dev.azure.com:v3/org/My%20Project/repo')).toBe('https://dev.azure.com/org/My%20Project/_git/repo')
    expect(repoPage('https://org.visualstudio.com/My%20Project/_git/repo')).toBe('https://org.visualstudio.com/My%20Project/_git/repo')
  })

  it('preserves custom HTTP/HTTPS hosts and ports while stripping embedded credentials', () => {
    expect(repoPage('http://git.local:3000/org/repo.git')).toBe('http://git.local:3000/org/repo')
    expect(repoPage('https://token@git.example.com/org/repo.git')).toBe('https://git.example.com/org/repo')
  })

  it('returns null for local, non-web, or incomplete addresses', () => {
    for (const url of [
      '',
      '/repos/demo.git',
      '../origin.git',
      'file:///repos/demo.git',
      'C:/repos/demo.git',
      'C:\\repos\\demo.git',
      'https://github.com/octocat',
    ]) {
      expect(repoPage(url), url).toBeNull()
    }
  })
})

describe('commitPage', () => {
  it('links a commit on GitHub, from any form of the address', () => {
    for (const url of ['git@github.com:octocat/demo.git', 'https://github.com/octocat/demo', 'ssh://git@github.com/octocat/demo.git']) {
      expect(commitPage(url, SHA), url).toBe(`https://github.com/octocat/demo/commit/${SHA}`)
    }
  })

  it('links a commit on GitLab, Bitbucket and Azure DevOps', () => {
    expect(commitPage('git@gitlab.com:group/sub/repo.git', SHA)).toBe(`https://gitlab.com/group/sub/repo/-/commit/${SHA}`)
    expect(commitPage('git@bitbucket.org:team/repo.git', SHA)).toBe(`https://bitbucket.org/team/repo/commits/${SHA}`)
    expect(commitPage('https://dev.azure.com/org/My%20Project/_git/repo', SHA)).toBe(`https://dev.azure.com/org/My%20Project/_git/repo/commit/${SHA}`)
  })

  it('has no page for a repository on this computer', () => {
    expect(commitPage('/repos/demo.git', SHA)).toBeNull()
    expect(commitPage('file:///repos/demo.git', SHA)).toBeNull()
  })
})

describe('branchPage', () => {
  it('links a branch on GitHub, preserving slashes and encoding special characters', () => {
    for (const url of ['git@github.com:octocat/demo.git', 'https://github.com/octocat/demo', 'ssh://git@github.com/octocat/demo.git']) {
      expect(branchPage(url, 'main'), url).toBe('https://github.com/octocat/demo/tree/main')
    }
    expect(branchPage('https://github.com/octocat/demo.git', 'feature/login#1')).toBe('https://github.com/octocat/demo/tree/feature/login%231')
  })

  it('links a branch on GitLab, Bitbucket and Azure DevOps', () => {
    expect(branchPage('git@gitlab.com:group/sub/repo.git', 'feature/login')).toBe('https://gitlab.com/group/sub/repo/-/tree/feature/login')
    expect(branchPage('git@bitbucket.org:team/repo.git', 'feature/login')).toBe('https://bitbucket.org/team/repo/branch/feature/login')
    expect(branchPage('https://dev.azure.com/org/My%20Project/_git/repo', 'feature/login')).toBe(
      'https://dev.azure.com/org/My%20Project/_git/repo?version=GBfeature%2Flogin',
    )
  })

  it('has no page for a repository on this computer', () => {
    expect(branchPage('/repos/demo.git', 'main')).toBeNull()
    expect(branchPage('file:///repos/demo.git', 'main')).toBeNull()
  })
})

describe('tagPage', () => {
  it('links a tag on GitHub, preserving slashes and encoding special characters', () => {
    for (const url of ['git@github.com:octocat/demo.git', 'https://github.com/octocat/demo', 'ssh://git@github.com/octocat/demo.git']) {
      expect(tagPage(url, 'v1.0.0'), url).toBe('https://github.com/octocat/demo/releases/tag/v1.0.0')
    }
    expect(tagPage('https://github.com/octocat/demo.git', 'release/v1.0#1')).toBe('https://github.com/octocat/demo/releases/tag/release/v1.0%231')
  })

  it('links a tag on GitLab, Bitbucket and Azure DevOps', () => {
    expect(tagPage('git@gitlab.com:group/sub/repo.git', 'release/v1.0.0')).toBe('https://gitlab.com/group/sub/repo/-/tags/release%2Fv1.0.0')
    expect(tagPage('git@bitbucket.org:team/repo.git', 'release/v1.0.0')).toBe('https://bitbucket.org/team/repo/src/release/v1.0.0')
    expect(tagPage('https://dev.azure.com/org/My%20Project/_git/repo', 'v1.0.0')).toBe(
      'https://dev.azure.com/org/My%20Project/_git/repo?version=GTv1.0.0',
    )
  })

  it('has no page for a repository on this computer', () => {
    expect(tagPage('/repos/demo.git', 'v1.0.0')).toBeNull()
    expect(tagPage('file:///repos/demo.git', 'v1.0.0')).toBeNull()
  })
})
