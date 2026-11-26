import { describe, expect, it } from 'vitest'
import { commitPage } from '../src/shared/remotePages'

const SHA = 'a'.repeat(40)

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
  })
})
