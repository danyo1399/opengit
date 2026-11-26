import { describe, expect, it } from 'vitest'
import type { DiffLine, FileDiff } from '@opengit/core'
import { highlightLines, languageForPath, setHighlightTheme } from '../src/renderer/src/components/diff/highlight'
import { relativeTime } from '../src/renderer/src/util/format'
import { fuzzyMatch, fuzzyScore } from '../src/renderer/src/util/fuzzy'
import { joinPath, repositoryName } from '../src/renderer/src/util/paths'
import { refNameError } from '../src/renderer/src/util/refs'
import { cloneUrlOf, filterRepositories } from '../src/renderer/src/util/repositories'
import { listOf, pullRequestsByBranch, reviewerStates } from '../src/renderer/src/util/pullRequests'
import { shortcutLabel } from '../src/renderer/src/ui/Misc'
import { sameDiff } from '../src/renderer/src/util/diff'
import { fileTextOf, lineEndingOf, newPathError } from '../src/renderer/src/util/fileText'

describe('relativeTime', () => {
  const now = Date.parse('2026-11-26T12:00:00Z')
  const minutesAgo = (minutes: number) => now - minutes * 60_000

  it('uses the right unit at each boundary', () => {
    expect(relativeTime(minutesAgo(0), now)).toBe('just now')
    expect(relativeTime(minutesAgo(1), now)).toBe('1 minute ago')
    expect(relativeTime(minutesAgo(5), now)).toBe('5 minutes ago')
    expect(relativeTime(minutesAgo(90), now)).toBe('2 hours ago') // 1.5 rounds to 2
    expect(relativeTime(minutesAgo(60 * 24), now)).toBe('yesterday')
    expect(relativeTime(minutesAgo(60 * 24 * 3), now)).toBe('3 days ago')
    expect(relativeTime(minutesAgo(60 * 24 * 45), now)).toBe('2 months ago') // 1.5 rounds to 2
    expect(relativeTime(minutesAgo(60 * 24 * 400), now)).toBe('1 year ago')
  })

  it('never reports the future', () => {
    expect(relativeTime(now + 60_000, now)).toBe('just now')
  })
})

describe('fuzzyMatch', () => {
  it('finds a subsequence and reports where', () => {
    expect(fuzzyMatch('fb', 'feature/branch')).toEqual([0, 8])
    expect(fuzzyMatch('MAIN', 'main')).toEqual([0, 1, 2, 3])
    expect(fuzzyMatch('', 'anything')).toEqual([])
  })

  it('rejects text that lacks the characters in order', () => {
    expect(fuzzyMatch('nf', 'feature/branch')).toBeNull()
    expect(fuzzyMatch('xyz', 'main')).toBeNull()
  })

  it('scores word starts and runs of characters higher', () => {
    const exact = fuzzyMatch('main', 'main')!
    const scattered = fuzzyMatch('mn', 'my-application-name')!
    const run = fuzzyMatch('my', 'my-application-name')!
    expect(fuzzyScore('main', exact)).toBeGreaterThan(fuzzyScore('maintain', fuzzyMatch('main', 'maintain')!))
    expect(fuzzyScore('my-application-name', run)).toBeGreaterThan(fuzzyScore('my-application-name', scattered))
  })
})

describe('paths', () => {
  it('joins with the separator the parent uses', () => {
    expect(joinPath('/home/me', 'repo')).toBe('/home/me/repo')
    expect(joinPath('/home/me/', '/repo')).toBe('/home/me/repo')
    expect(joinPath('C:\\Users\\me', 'repo')).toBe('C:\\Users\\me\\repo')
    expect(joinPath('', 'repo')).toBe('/repo')
  })

  it('names a clone after the repository', () => {
    expect(repositoryName('https://github.com/user/repo.git')).toBe('repo')
    expect(repositoryName('git@github.com:user/repo.git')).toBe('repo')
    expect(repositoryName('https://github.com/user/repo')).toBe('repo')
    expect(repositoryName('https://host/user/repo.git?tab=readme#top')).toBe('repo')
    expect(repositoryName('')).toBe('repository')
  })
})

describe('refNameError', () => {
  it('accepts ordinary names', () => {
    expect(refNameError('main')).toBeUndefined()
    expect(refNameError('feature/my-branch_v2.1')).toBeUndefined()
    expect(refNameError('v1.0.0')).toBeUndefined()
  })

  it('explains what is wrong with bad names', () => {
    expect(refNameError('')).toMatch(/Enter a name/)
    expect(refNameError('with space')).toMatch(/space/)
    expect(refNameError('-dash')).toMatch(/dash/)
    expect(refNameError('a..b')).toMatch(/\.\./)
    expect(refNameError('a//b')).toMatch(/\/\//)
    expect(refNameError('ends/')).toMatch(/end with/)
    expect(refNameError('ends.lock')).toMatch(/lock/)
    expect(refNameError('at@{1}')).toMatch(/@\{/)
    expect(refNameError('tilde~')).toMatch(/~/)
    expect(refNameError('colon:x')).toMatch(/:/)
  })
})

describe('shortcutLabel', () => {
  it('uses mac symbols on darwin and words elsewhere', () => {
    expect(shortcutLabel('Mod+Shift+P', 'darwin')).toBe('⌘⇧P')
    expect(shortcutLabel('Mod+Enter', 'darwin')).toBe('⌘Enter')
    expect(shortcutLabel('Mod+Shift+P', 'win32')).toBe('Ctrl+Shift+P')
    expect(shortcutLabel('Alt+z', 'linux')).toBe('Alt+z')
  })
})

describe('highlighting', () => {
  it('maps the usual file extensions to languages', () => {
    expect(languageForPath('src/app.tsx')).toBe('tsx')
    expect(languageForPath('scripts/build.mjs')).toBe('javascript')
    expect(languageForPath('Dockerfile')).toBe('dockerfile')
    expect(languageForPath('dir/Makefile')).toBe('make')
    expect(languageForPath('notes.txt')).toBeNull()
    expect(languageForPath('image.png')).toBeNull()
  })

  it('tokens are relative to their own line and tile it exactly', async () => {
    await setHighlightTheme('dark')
    const code = ['const answer = 42', '', "const greet = (name: string) => `Hi ${name}`", 'export default greet']
    const lines = highlightLines(code, 'typescript')

    expect(lines).toHaveLength(code.length)
    lines.forEach((tokens, index) => {
      const line = code[index]
      if (line === '') return
      // Every line has more than one coloured run, with offsets starting at zero.
      expect(tokens.length).toBeGreaterThan(1)
      expect(tokens[0].offset).toBe(0)
      let end = 0
      for (const token of tokens) {
        expect(token.length).toBeGreaterThan(0)
        expect(token.offset).toBe(end)
        expect(token.color).toMatch(/^#[0-9a-f]{6}$/i)
        end = token.offset + token.length
      }
      expect(end).toBe(line.length)
    })
  })
})

describe('fileTextOf', () => {
  it('keeps the line endings the file was read with', () => {
    expect(fileTextOf({ text: 'a\nb\n', base: 'a\r\nb\r\n', encoding: 'utf-8', readAs: 'utf-8' })).toBe('a\r\nb\r\n')
    expect(fileTextOf({ text: 'a\nb\n', base: 'a\nb\n', encoding: 'utf-8', readAs: 'utf-8' })).toBe('a\nb\n')
    // Mostly CRLF wins over a line that ends otherwise.
    expect(lineEndingOf('a\r\nb\r\nc\r\nd\n')).toBe('\r\n')
    expect(lineEndingOf('a\nb\nc\r\n')).toBe('\n')
    // A new file has no endings of its own yet.
    expect(lineEndingOf('')).toBe('\n')
  })

  it('leaves the byte-order mark to the writer, which adds it for the encodings written with one', () => {
    expect(fileTextOf({ text: 'a\n', base: 'a\n', encoding: 'utf-8-bom', readAs: 'utf-8-bom' })).toBe('a\n')
    expect(fileTextOf({ text: 'a\n', base: 'a\n', encoding: 'utf-16le', readAs: 'utf-16le' })).toBe('a\n')
  })

  it("writes a pasted CRLF in the file's own endings", () => {
    expect(fileTextOf({ text: 'a\r\nb\n', base: 'a\nb\n', encoding: 'utf-8', readAs: 'utf-8' })).toBe('a\nb\n')
    // A lone CR is no line ending in a file written today.
    expect(fileTextOf({ text: 'a\rb\n', base: 'a\nb\n', encoding: 'utf-8', readAs: 'utf-8' })).toBe('a\nb\n')
  })
})

describe('newPathError', () => {
  it('accepts a path inside the repository and refuses the rest, saying why', () => {
    expect(newPathError('src/greeting.ts')).toBeUndefined()
    expect(newPathError('notes')).toBeUndefined()
    expect(newPathError('  ')).toBe('Enter a path.')
    for (const outside of ['/etc/passwd', '../elsewhere/file', 'src/../../x', 'a/../b', 'C:\\Windows', 'folder/']) {
      expect(newPathError(outside), outside).toBe('Enter a path inside the repository.')
    }
  })
})

describe('sameDiff', () => {
  const line = (type: 'insert' | 'delete' | 'context', text: string, at: number): DiffLine => ({
    type,
    text,
    oldLineNumber: type === 'insert' ? null : at,
    newLineNumber: type === 'delete' ? null : at,
    noNewline: false,
  })
  const reading = (): FileDiff => ({
    path: 'src/app.ts',
    oldPath: 'src/app.ts',
    status: 'modified',
    binary: false,
    oldSha: 'a1',
    newSha: 'b2',
    additions: 1,
    deletions: 1,
    isImage: false,
    truncated: false,
    hunks: [{ oldStart: 3, oldLines: 2, newStart: 3, newLines: 2, section: 'main', lines: [line('context', 'const a = 1', 3), line('delete', 'const b = 2', 4), line('insert', 'const b = 3', 4)] }],
  })

  it('reads two readings of one diff as the same, each made afresh', () => {
    expect(sameDiff(reading(), reading())).toBe(true)
  })

  it('reads another diff: anything of its lines or where they are', () => {
    const changed = reading()
    changed.hunks[0].lines[2].text = 'const b = 4'
    expect(sameDiff(reading(), changed)).toBe(false)
    const moved = reading()
    moved.hunks[0] = { ...moved.hunks[0], newStart: 5 }
    expect(sameDiff(reading(), moved)).toBe(false)
    const longer = reading()
    longer.hunks[0] = { ...longer.hunks[0], lines: [...longer.hunks[0].lines, line('context', '', 5)] }
    expect(sameDiff(reading(), longer)).toBe(false)
    const two = reading()
    two.hunks = [...two.hunks, { ...two.hunks[0], oldStart: 30, newStart: 30 }]
    expect(sameDiff(reading(), two)).toBe(false)
  })

  it('reads another diff from what is not shown in full, or is of another kind', () => {
    // Lines the cut left out may differ: not the same reading.
    expect(sameDiff({ ...reading(), truncated: true }, { ...reading(), truncated: true, newSha: 'c3' })).toBe(false)
    expect(sameDiff(reading(), { ...reading(), status: 'renamed' })).toBe(false)
    expect(sameDiff(reading(), { ...reading(), path: 'src/other.ts', oldPath: 'src/other.ts' })).toBe(false)
  })

  it('is not thrown by a reading that says nothing of a line number', () => {
    const sparse = reading()
    sparse.hunks[0].lines[0].oldLineNumber = null
    sparse.hunks[0].lines[0].newLineNumber = null
    expect(sameDiff(sparse, reading())).toBe(false)
  })
})

describe('choosing a GitHub repository to clone', () => {
  const repo = (fullName: string, description = '', sshUrl = `git@github.com:${fullName}.git`) => ({
    fullName,
    owner: fullName.split('/')[0],
    name: fullName.split('/')[1],
    description,
    private: false,
    fork: false,
    archived: false,
    pushedAt: 0,
    httpsUrl: `https://github.com/${fullName}.git`,
    sshUrl,
  })
  const repos = [repo('acme/website', 'The marketing site'), repo('acme/api'), repo('ada/notes', 'Website notes')]

  it('keeps the repositories holding every word of the search, in name or description, in their order', () => {
    expect(filterRepositories(repos, '').map((item) => item.fullName)).toEqual(['acme/website', 'acme/api', 'ada/notes'])
    expect(filterRepositories(repos, 'WEBSITE').map((item) => item.fullName)).toEqual(['acme/website', 'ada/notes'])
    expect(filterRepositories(repos, 'acme site').map((item) => item.fullName)).toEqual(['acme/website'])
    expect(filterRepositories(repos, 'nothing')).toEqual([])
  })

  it('clones over SSH when asked and the repository has an SSH address, else over HTTPS', () => {
    expect(cloneUrlOf(repos[1], 'ssh')).toBe('git@github.com:acme/api.git')
    expect(cloneUrlOf(repos[1], 'https')).toBe('https://github.com/acme/api.git')
    expect(cloneUrlOf(repo('acme/old', '', ''), 'ssh')).toBe('https://github.com/acme/old.git')
  })
})

describe('reading pull requests', () => {
  const pr = (number: number, ref: string, headRepo = 'octocat/demo') =>
    ({ number, title: `PR ${number}`, head: { label: ref, ref, sha: '', repo: headRepo }, base: { label: 'main', ref: 'main', sha: '', repo: 'octocat/demo' } }) as never

  it('reads a typed list of logins or labels', () => {
    expect(listOf(' @grace, acme/core  ada,,ada ')).toEqual(['grace', 'acme/core', 'ada'])
    expect(listOf('')).toEqual([])
  })

  it("names each branch's newest open pull request, leaving out those of forks", () => {
    const byBranch = pullRequestsByBranch([pr(1, 'feature'), pr(3, 'feature'), pr(2, 'main', 'linus/demo')])
    expect([...byBranch].map(([ref, item]) => [ref, (item as { number: number }).number])).toEqual([['feature', 3]])
  })

  it("keeps each reviewer's last decision, a later comment leaving it standing, and adds those still asked", () => {
    const review = (author: string, state: string, at: number) => ({ author, authorAvatarUrl: '', state, body: '', submittedAt: at, url: '' }) as never
    expect(
      reviewerStates({
        reviews: [review('grace', 'CHANGES_REQUESTED', 1), review('grace', 'APPROVED', 2), review('grace', 'COMMENTED', 3), review('linus', 'COMMENTED', 1), review('ada', 'PENDING', 1)],
        requestedReviewers: ['core'],
      }),
    ).toEqual([
      { who: 'grace', state: 'APPROVED' },
      { who: 'linus', state: 'COMMENTED' },
      { who: 'core', state: 'REQUESTED' },
    ])
  })
})
