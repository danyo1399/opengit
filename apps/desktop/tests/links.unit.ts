import { describe, expect, it } from 'vitest'
import { linkNamesRepo, normalizeRemote, parseLink, repoLink } from '../src/shared/links'

describe('normalizeRemote', () => {
  it('tells a repository apart by its address, however the address was written', () => {
    const same = ['git@github.com:octocat/demo.git', 'ssh://git@github.com/octocat/demo', 'https://github.com/octocat/demo/', 'HTTPS://GitHub.com/OctoCat/Demo.GIT', 'git://github.com/octocat/demo.git']
    for (const address of same) expect(normalizeRemote(address), address).toBe('github.com/octocat/demo')
  })

  it('keeps a path on this computer as it is, and apart from another', () => {
    expect(normalizeRemote('/repos/demo.git')).toBe('/repos/demo')
    expect(normalizeRemote('/repos/demo')).not.toBe(normalizeRemote('/repos/other'))
    expect(normalizeRemote(' C:\\repos\\demo.git ')).toBe('c/repos/demo')
  })
})

describe('repoLink and parseLink', () => {
  it('make a link that reads back as what it was made from', () => {
    const link = repoLink('https://github.com/octocat/demo.git', { commit: '1a2b3c4' })
    expect(link).toBe('opengit://repo?url=https%3A%2F%2Fgithub.com%2Foctocat%2Fdemo.git&commit=1a2b3c4')
    expect(parseLink(link)).toEqual({ url: 'https://github.com/octocat/demo.git', commit: '1a2b3c4' })
    // Of a repository alone, and of a branch, a tag, and a commit at once.
    expect(parseLink(repoLink('git@github.com:octocat/demo.git'))).toEqual({ url: 'git@github.com:octocat/demo.git' })
    expect(parseLink(repoLink('/repos/demo', { branch: 'feature/login', tag: 'v1', commit: 'abc', }))).toEqual({ url: '/repos/demo', commit: 'abc', branch: 'feature/login', tag: 'v1' })
    // Nothing named is left out of the link rather than put in it empty.
    expect(repoLink('/repos/demo', { commit: '' })).not.toContain('commit')
  })

  it('reads nothing into what is not a link of ours', () => {
    expect(parseLink('https://github.com/octocat/demo')).toBeNull()
    expect(parseLink('opengit://elsewhere?url=x')).toBeNull()
    // Without an address there is no repository to open.
    expect(parseLink('opengit://repo')).toBeNull()
    expect(parseLink('opengit://repo?commit=abc')).toBeNull()
    expect(parseLink(' opengit://repo?url= ')).toBeNull()
    expect(parseLink('opengit://repo?url=%E0%A4%A')).toBeNull()
  })
})

describe('linkNamesRepo', () => {
  it('says whether a repository reached at one of some addresses is the one a link names', () => {
    const link = parseLink(repoLink('git@github.com:octocat/demo.git', { commit: 'abc' }))!
    expect(linkNamesRepo(link, ['https://github.com/octocat/demo', undefined, ''])).toBe(true)
    expect(linkNamesRepo(link, ['https://github.com/octocat/other'])).toBe(false)
    expect(linkNamesRepo(link, [undefined])).toBe(false)
  })
})
