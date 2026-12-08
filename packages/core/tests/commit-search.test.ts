import { describe, expect, it } from 'vitest'
import { compileCommitSearch, matchesCommit } from '../src/commitSearch'
import type { Commit } from '../src/types'

function makeCommit(overrides: Partial<Commit> = {}): Commit {
  return {
    sha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
    parents: ['0000000000000000000000000000000000000000'],
    author: { name: 'Ada Lovelace', email: 'ada@example.com' },
    authorDate: 1_700_000_000_000,
    committer: { name: 'Ada Lovelace', email: 'ada@example.com' },
    commitDate: 1_700_000_000_000,
    message: 'feat: add foo/bar support\n\nCo-authored-by: Grace Hopper <grace@navy.mil>',
    summary: 'feat: add foo/bar support',
    body: 'Co-authored-by: Grace Hopper <grace@navy.mil>',
    ...overrides,
  }
}

describe('compileCommitSearch & matchesCommit', () => {
  const commit = makeCommit()
  const botCommit = makeCommit({
    sha: 'deadbeef1234567890abcdef1234567890abcdef',
    author: { name: 'Release Bot', email: 'bot@ci.org' },
    committer: { name: 'Cal Committer', email: 'cal@maintainers.dev' },
    summary: 'chore: release [v1.2.3]',
    body: 'Automated build',
    message: 'chore: release [v1.2.3]\n\nAutomated build',
  })

  it('treats empty or whitespace-only queries as inactive', () => {
    expect(compileCommitSearch('')).toMatchObject({ active: false })
    expect(compileCommitSearch('   ')).toMatchObject({ active: false })
    expect(matchesCommit(commit, '')).toBe(true)
    expect(matchesCommit(commit, '   ')).toBe(true)
  })

  it('matches plain substrings across summary, body, author, committer, and sha', () => {
    expect(matchesCommit(commit, 'foo/bar')).toBe(true)
    expect(matchesCommit(commit, 'LOVELACE')).toBe(true)
    expect(matchesCommit(commit, 'ada@example.com')).toBe(true)
    expect(matchesCommit(commit, 'Grace Hopper')).toBe(true)
    expect(matchesCommit(commit, 'a1b2c3d')).toBe(true)
    expect(matchesCommit(commit, commit.sha)).toBe(true)
    expect(matchesCommit(botCommit, 'cal committer')).toBe(true)
    expect(matchesCommit(botCommit, 'cal@maintainers.dev')).toBe(true)
    expect(matchesCommit(commit, 'nonexistent')).toBe(false)
  })

  it('ANDs multiple space-separated tokens across different fields', () => {
    expect(matchesCommit(commit, 'ada foo/bar')).toBe(true)
    expect(matchesCommit(commit, 'ada@example.com a1b2c3d')).toBe(true)
    expect(matchesCommit(commit, 'ada nonexistent')).toBe(false)
    expect(matchesCommit(botCommit, 'bot@ci.org deadbeef')).toBe(true)
  })

  it('supports non-path glob patterns across commit fields', () => {
    expect(matchesCommit(commit, '*@example.com')).toBe(true)
    expect(matchesCommit(botCommit, '*@example.com')).toBe(false)

    // `*` matches across `/` in commit messages and across newlines in messages.
    expect(matchesCommit(commit, 'feat*bar*')).toBe(true)
    expect(matchesCommit(commit, '*foo?bar*')).toBe(true)
    expect(matchesCommit(commit, '**@example.com')).toBe(true)

    // Brace groups and character classes
    expect(matchesCommit(commit, '{feat,fix}:*')).toBe(true)
    expect(matchesCommit(botCommit, '{feat,fix}:*')).toBe(false)
    expect(matchesCommit(commit, 'a[0-9]b2c3d*')).toBe(true)
    expect(matchesCommit(commit, '[!0-9]*@example.com')).toBe(true)
    expect(matchesCommit(commit, '[0-9]*@example.com')).toBe(false)

    // Short 7-char and full SHA globs
    expect(matchesCommit(commit, 'a1b2*')).toBe(true)
    expect(matchesCommit(commit, '*b2c3d')).toBe(true)
    expect(matchesCommit(commit, '*345678')).toBe(true)

    // Body line globs
    expect(matchesCommit(commit, 'Co-authored-by:*')).toBe(true)
  })

  it('handles escaped glob metacharacters, bracket-only fallback, and invalid class ranges', () => {
    const wikiCommit = makeCommit({ summary: 'Fix [wiki] links (again)', body: '', message: 'Fix [wiki] links (again)' })
    const starCommit = makeCommit({ summary: 'Literal * star and !bang', body: '', message: 'Literal * star and !bang' })
    const badRangeCommit = makeCommit({ summary: 'file[z-a].ts', body: '', message: 'file[z-a].ts' })

    expect(matchesCommit(wikiCommit, '[wiki]')).toBe(true)
    expect(matchesCommit(botCommit, '[v1.2.3]')).toBe(true)
    expect(matchesCommit(starCommit, '\\*')).toBe(true)
    expect(matchesCommit(wikiCommit, '\\*')).toBe(false)
    expect(matchesCommit(starCommit, '\\!bang')).toBe(true)
    expect(matchesCommit(badRangeCommit, 'file[z-a].ts')).toBe(true)
  })

  it('supports negation with leading ! and bare ! as literal', () => {
    expect(matchesCommit(commit, 'feat !bot')).toBe(true)
    expect(matchesCommit(botCommit, 'release !*@ci.org')).toBe(false)
    expect(matchesCommit(commit, '!*@ci.org')).toBe(true)
    expect(matchesCommit(commit, '!/^chore:/i')).toBe(true)
    expect(matchesCommit(botCommit, '!/^chore:/i')).toBe(false)

    const bangCommit = makeCommit({ summary: 'Ship it !', body: '', message: 'Ship it !' })
    expect(matchesCommit(bangCommit, '!')).toBe(true)
    expect(matchesCommit(commit, '!')).toBe(false)
  })

  it('supports inline /pattern/flags regex literals', () => {
    expect(matchesCommit(commit, '/Lovelace/')).toBe(true)
    expect(matchesCommit(commit, '/lovelace/')).toBe(false)
    expect(matchesCommit(commit, '/lovelace/i')).toBe(true)
    expect(matchesCommit(commit, '/foo bar/i')).toBe(false)
    expect(matchesCommit(commit, '/Ada Lovelace/')).toBe(true)

    // `/g` must remain stateless across commits.
    const compiledG = compileCommitSearch('/^feat:/g')
    expect(compiledG.matches(commit)).toBe(true)
    expect(compiledG.matches(commit)).toBe(true)
    expect(compiledG.matches(botCommit)).toBe(false)

    const invalid = compileCommitSearch('/[unclosed/')
    expect(invalid.active).toBe(true)
    expect(invalid.error).toBeTruthy()
    expect(invalid.matches(commit)).toBe(false)
  })

  it('supports explicit regex mode', () => {
    const compiled = compileCommitSearch('^(feat|fix):\\s+add', { regex: true })
    expect(compiled.error).toBeUndefined()
    expect(compiled.matches(commit)).toBe(true)
    expect(compiled.matches(botCommit)).toBe(false)

    expect(compileCommitSearch('@example\\.com$', { regex: true }).matches(commit)).toBe(true)
    expect(compileCommitSearch('^a1b2c3d$', { regex: true }).matches(commit)).toBe(true)

    const invalid = compileCommitSearch('[unclosed', { regex: true })
    expect(invalid.active).toBe(true)
    expect(invalid.error).toBeTruthy()
    expect(invalid.matches(commit)).toBe(false)
  })
})
