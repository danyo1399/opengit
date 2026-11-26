import { describe, expect, it } from 'vitest'
import { matchesFileFilter } from '@renderer/util/fileFilter'
import { normalisePath } from '@renderer/util/paths'
import { refNameError } from '@renderer/util/refs'
import { branchForIssue, issueQuery, pullRequestQuery } from '@shared/github'

describe('matchesFileFilter', () => {
  const file = { path: 'packages/core/src/git/Repo.ts', originalPath: 'packages/core/src/git/repository.ts' }

  it('shows every file under an empty filter, or one of only spaces', () => {
    expect(matchesFileFilter(file, '')).toBe(true)
    expect(matchesFileFilter(file, '   ')).toBe(true)
  })

  it('matches part of the path, ignoring case', () => {
    expect(matchesFileFilter(file, 'git/repo')).toBe(true)
    expect(matchesFileFilter(file, 'CORE')).toBe(true)
    expect(matchesFileFilter(file, 'git/reps')).toBe(false)
  })

  it('needs every word to occur somewhere in the path', () => {
    expect(matchesFileFilter(file, 'core repo.ts')).toBe(true)
    expect(matchesFileFilter(file, 'core repo.ts main')).toBe(false)
  })

  it('finds a moved file by the path it was moved from as well', () => {
    expect(matchesFileFilter(file, 'repository')).toBe(true)
    expect(matchesFileFilter({ path: 'a.txt' }, 'original')).toBe(false)
  })
})

describe('normalisePath', () => {
  it('resolves the segments a relative link is written with', () => {
    expect(normalisePath('docs/../README.md')).toBe('README.md')
    expect(normalisePath('docs/./guide.md')).toBe('docs/guide.md')
    expect(normalisePath('docs/../../up.md')).toBe('../up.md')
    expect(normalisePath('a//b')).toBe('a/b')
    expect(normalisePath('')).toBe('')
  })
})

describe('pullRequestQuery', () => {
  it('hands GitHub its own search syntax over as it is, for open pull requests', () => {
    expect(pullRequestQuery('')).toEqual({ state: 'open', search: '' })
    expect(pullRequestQuery('  login in:title ')).toEqual({ state: 'open', search: 'login in:title' })
    expect(pullRequestQuery('label:"Release Critical" -assignee:guy, base:main')).toEqual({
      state: 'open',
      search: 'label:"Release Critical" -assignee:guy, base:main',
    })
  })

  it('takes is:open, is:closed, is:merged and is:all out of the search, as the state of the list', () => {
    expect(pullRequestQuery('is:merged')).toEqual({ state: 'merged', search: '' })
    expect(pullRequestQuery('author:me IS:Closed')).toEqual({ state: 'closed', search: 'author:me' })
    // The last one wins, and it is one word: `is:draft` is a search of its own.
    expect(pullRequestQuery('is:open is:all draft:true')).toEqual({ state: 'all', search: 'draft:true' })
  })
})

describe('issueQuery', () => {
  it('hands GitHub its own search syntax for issues over as it is, for open issues', () => {
    expect(issueQuery('')).toEqual({ state: 'open', search: '' })
    expect(issueQuery('  label:bug no:assignee ')).toEqual({ state: 'open', search: 'label:bug no:assignee' })
    expect(issueQuery('milestone:"Version 2" sort:created-asc -author:guy')).toEqual({
      state: 'open',
      search: 'milestone:"Version 2" sort:created-asc -author:guy',
    })
  })

  it('takes is:open, is:closed and is:all out of the search, as the state of the list', () => {
    expect(issueQuery('is:closed')).toEqual({ state: 'closed', search: '' })
    expect(issueQuery('author:me IS:All')).toEqual({ state: 'all', search: 'author:me' })
    // The last one wins, and it is one word: `is:issue` and `is:pinned` are searches of their own.
    expect(issueQuery('is:closed is:open is:pinned')).toEqual({ state: 'open', search: 'is:pinned' })
  })
})

describe('branchForIssue', () => {
  it('names a branch for an issue by its number and its title, as a branch can be named', () => {
    expect(branchForIssue({ number: 123, title: 'Nothing works!' })).toBe('123-nothing-works')
    expect(branchForIssue({ number: 7, title: '  Fix: login (with 2FA) — quickly  ' })).toBe('7-fix-login-with-2fa-quickly')
    expect(branchForIssue({ number: 9, title: 'Ünïcödé wörks' })).toBe('9-unicode-works')
  })

  it('keeps the name within reason, and gives the number alone when nothing is left of the title', () => {
    expect(branchForIssue({ number: 1, title: 'a'.repeat(100) })).toBe(`1-${'a'.repeat(60)}`)
    // Cut where the cut falls, without a dash left hanging at the end.
    expect(branchForIssue({ number: 2, title: `${'long title '.repeat(20)}end` })).toBe(`2-${'long-title-'.repeat(5)}long`)
    expect(branchForIssue({ number: 5, title: '工作' })).toBe('5')
    expect(branchForIssue({ number: 5, title: '!!!' })).toBe('5')
  })

  it('gives names that git accepts, whatever the title', () => {
    const titles = ['a..b ~ c:d?e*f[g]\\h -.lock', '--force', ' spaced   out ', 'UPPER CASE', 'tab\tand\nnewline', 'emoji 🎉 title', '.hidden', 'ends with .lock', 'ünïcödé']
    for (const title of titles) {
      const name = branchForIssue({ number: 42, title })
      expect(refNameError(name), `${JSON.stringify(title)} → ${name}`).toBeUndefined()
      expect(name.startsWith('42-'), name).toBe(true)
    }
  })
})
