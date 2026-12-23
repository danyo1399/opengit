import { describe, expect, it } from 'vitest'
import { compileFilterExpression, matchesFileFilter } from '@renderer/util/fileFilter'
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

  it('matches basename globs case-insensitively across path segments', () => {
    expect(matchesFileFilter(file, '*.ts')).toBe(true)
    expect(matchesFileFilter(file, '*.TS')).toBe(true)
    expect(matchesFileFilter({ path: 'src/app1.ts' }, 'app?.ts')).toBe(true)
    expect(matchesFileFilter({ path: 'src/app.ts' }, 'app?.ts')).toBe(false)
    expect(matchesFileFilter({ path: 'src/apps.ts' }, 'app?.ts')).toBe(true)
    expect(matchesFileFilter({ path: 'src/Button.tsx' }, '*.{ts,tsx}')).toBe(true)
    expect(matchesFileFilter({ path: 'README.md' }, '{*.ts,*.md}')).toBe(true)
    expect(matchesFileFilter(file, '*repo*')).toBe(true)
    expect(matchesFileFilter({ path: 'src/app.ts' }, '*.js')).toBe(false)
  })

  it('matches path globs, globstars, anchors, and nested brace groups', () => {
    expect(matchesFileFilter(file, 'packages/core/src/git/*.ts')).toBe(true)
    expect(matchesFileFilter(file, 'packages/**/*.ts')).toBe(true)
    expect(matchesFileFilter(file, '**/git/*.ts')).toBe(true)
    expect(matchesFileFilter({ path: 'app.ts' }, '/*.ts')).toBe(true)
    expect(matchesFileFilter({ path: 'src/app.ts' }, '/*.ts')).toBe(false)
    expect(matchesFileFilter({ path: 'app.ts' }, './*.ts')).toBe(true)
    expect(matchesFileFilter({ path: 'src/a/b.ts' }, 'src/**')).toBe(true)
    expect(matchesFileFilter({ path: 'src' }, 'src/**')).toBe(true)
    expect(matchesFileFilter({ path: 'src2/a.ts' }, 'src/**')).toBe(false)
    expect(matchesFileFilter({ path: 'docs/guide.md' }, '{*.ts,docs/*.md}')).toBe(true)
    expect(matchesFileFilter({ path: 'other/guide.md' }, '{*.ts,docs/*.md}')).toBe(false)
    expect(matchesFileFilter({ path: 'src/b/index.ts' }, 'src/{a,{b,c}}/*.ts')).toBe(true)
    expect(matchesFileFilter({ path: 'src/app.test.ts' }, '**/*test*')).toBe(true)
    expect(matchesFileFilter(file, 'packages/**/**/**/*.ts')).toBe(true)
  })

  it('supports character classes and Next.js dynamic route bracket paths', () => {
    expect(matchesFileFilter({ path: 'src/file2.ts' }, 'file[1-3].ts')).toBe(true)
    expect(matchesFileFilter({ path: 'src/file9.ts' }, 'file[1-3].ts')).toBe(false)
    expect(matchesFileFilter({ path: 'src/a.ts' }, '[!0-9].ts')).toBe(true)
    expect(matchesFileFilter({ path: 'src/5.ts' }, '[!0-9].ts')).toBe(false)
    expect(matchesFileFilter({ path: 'src/a.ts' }, '[^0-9].ts')).toBe(true)
    expect(matchesFileFilter({ path: 'src/5.ts' }, '[^0-9].ts')).toBe(false)
    expect(matchesFileFilter({ path: 'app/users/[id]/page.tsx' }, '[id]')).toBe(true)
    expect(matchesFileFilter({ path: 'app/docs/[...slug]/page.tsx' }, '[...slug]')).toBe(true)
    // Unclosed '[' and invalid character ranges degrade safely to literal substrings.
    expect(matchesFileFilter({ path: 'src/[draft.ts' }, '[draft')).toBe(true)
    expect(matchesFileFilter({ path: 'src/file[z-a].ts' }, 'file[z-a].ts')).toBe(true)
  })

  it('supports negation with !, bare !, and escaped \\!', () => {
    expect(matchesFileFilter({ path: 'src/app.ts' }, '!*.test.ts')).toBe(true)
    expect(matchesFileFilter({ path: 'src/app.test.ts' }, '!*.test.ts')).toBe(false)
    expect(matchesFileFilter({ path: 'src/app.ts' }, '*.ts !*.test.ts')).toBe(true)
    expect(matchesFileFilter({ path: 'src/app.test.ts' }, '*.ts !*.test.ts')).toBe(false)
    expect(matchesFileFilter({ path: 'src/a.ts' }, '!src/**')).toBe(false)
    expect(matchesFileFilter({ path: 'src' }, '!src/**')).toBe(false)
    expect(matchesFileFilter({ path: 'docs/a.md' }, '!src/**')).toBe(true)
    expect(matchesFileFilter({ path: 'src/app.ts' }, '!/\\.test\\./')).toBe(true)
    expect(matchesFileFilter({ path: 'src/app.test.ts' }, '!/\\.test\\./')).toBe(false)
    expect(matchesFileFilter({ path: 'src/!important.ts' }, '!')).toBe(true)
    expect(matchesFileFilter({ path: 'src/!important.ts' }, '\\!important')).toBe(true)
    expect(matchesFileFilter({ path: 'src/important.ts' }, '\\!important')).toBe(false)
  })

  it('supports inline /regex/flags literals without breaking paths', () => {
    expect(matchesFileFilter({ path: 'src/Button.tsx' }, '/\\.tsx?$/')).toBe(true)
    expect(matchesFileFilter({ path: 'src/Button.css' }, '/\\.tsx?$/')).toBe(false)
    // Case-sensitive unless `i` flag is given.
    expect(matchesFileFilter({ path: file.path }, '/Repo/')).toBe(true)
    expect(matchesFileFilter({ path: file.path }, '/repo/')).toBe(false)
    expect(matchesFileFilter({ path: file.path }, '/repo/i')).toBe(true)
    expect(matchesFileFilter(file, '/^packages\\/.*\\.ts$/')).toBe(true)
    expect(matchesFileFilter({ path: 'docs/my guide.md' }, '/my guide/i')).toBe(true)
    expect(matchesFileFilter({ path: 'apps/desktop/a.ts' }, '/[a-z/]+/')).toBe(true)
    // `g` flag must not cause stateful alternation across consecutive calls.
    const compiledG = compileFilterExpression('/\\.ts$/g')
    expect(compiledG.matches('a.ts')).toBe(true)
    expect(compiledG.matches('b.ts')).toBe(true)
    expect(compiledG.matches('c.ts')).toBe(true)
    expect(matchesFileFilter({ path: 'packages/core/a.ts' }, 'packages/** !/\\.test\\.ts$/')).toBe(true)
    expect(matchesFileFilter({ path: 'packages/core/a.test.ts' }, 'packages/** !/\\.test\\.ts$/')).toBe(false)
    // Ordinary paths with multiple slashes are not misparsed as regex literals.
    expect(matchesFileFilter({ path: 'apps/desktop/src/main.ts' }, '/apps/desktop/')).toBe(false)
    expect(matchesFileFilter({ path: 'apps/desktop/src/main.ts' }, '/apps/desktop/**')).toBe(true)

    const unclosedClass = compileFilterExpression('/[unclosed/')
    expect(unclosedClass.active).toBe(true)
    expect(unclosedClass.error).toBeTruthy()
    expect(unclosedClass.matches('anything.ts')).toBe(false)

    const unclosedGroup = compileFilterExpression('/foo(/')
    expect(unclosedGroup.active).toBe(true)
    expect(unclosedGroup.error).toBeTruthy()
    expect(unclosedGroup.matches('foo(')).toBe(false)
  })

  it('supports explicit regex mode and reports invalid patterns cleanly', () => {
    const compiled = compileFilterExpression('^packages/.+\\.ts$', { regex: true })
    expect(compiled.active).toBe(true)
    expect(compiled.error).toBeUndefined()
    expect(compiled.matches(file.path)).toBe(true)
    expect(compiled.matches('packages/core/README.md')).toBe(false)

    const invalid = compileFilterExpression('[unclosed', { regex: true })
    expect(invalid.active).toBe(true)
    expect(invalid.error).toBeTruthy()
    expect(invalid.error).not.toMatch(/^Invalid regular expression:/i)
    expect(invalid.matches('anything')).toBe(false)
  })

  it('evaluates moved files cleanly across globs, regexes, and negations', () => {
    expect(matchesFileFilter(file, '*.ts')).toBe(true)
    expect(matchesFileFilter(file, '/repository\\.ts$/')).toBe(true)
    // !X is the exact complement of X across path and originalPath.
    expect(matchesFileFilter(file, '!repository')).toBe(false)
    expect(matchesFileFilter(file, '!*Repo*')).toBe(false)
    expect(matchesFileFilter(file, '!*.md')).toBe(true)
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

  it('respects defaultState when no explicit state qualifier is provided', () => {
    expect(issueQuery('button', { defaultState: 'all' })).toEqual({ state: 'all', search: 'button' })
    expect(issueQuery('label:bug no:assignee', { defaultState: 'all' })).toEqual({
      state: 'all',
      search: 'label:bug no:assignee',
    })
    expect(issueQuery('is:open button', { defaultState: 'all' })).toEqual({ state: 'open', search: 'button' })
    expect(issueQuery('state:closed button', { defaultState: 'all' })).toEqual({ state: 'closed', search: 'button' })
    expect(issueQuery('is:closed state:open', { defaultState: 'all' })).toEqual({ state: 'open', search: '' })
    expect(issueQuery('')).toEqual({ state: 'open', search: '' })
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
