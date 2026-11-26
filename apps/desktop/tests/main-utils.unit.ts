import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { changedFilesFromStatus, createAiApi, suggestCommitMessage, suggestStashMessage } from '../src/main/ai'
import { DEFAULT_SETTINGS } from '../src/shared/settings'
import { classifyChange, reasonFor } from '../src/main/repos'
import { imageMimeType } from '../src/main/git'
import { parseGitHubHosts, parseGitHubHostsText, parseWorkflowRuns, pullRequestCreateArgs, workflowRunListArgs } from '../src/main/github'
import { githubPage, githubSlug, hostOf, setGitHubHosts } from '../src/shared/github'
import { parseProgressLine } from '@opengit/core/git'

describe('suggestCommitMessage', () => {
  const file = (status: string, path: string) => ({ status, path })

  it('names the files and what happened to them', () => {
    expect(suggestCommitMessage([file('A', 'src/login.ts')])).toMatch(/^feat: add login\.ts/)
    expect(suggestCommitMessage([file('D', 'src/old.ts')])).toMatch(/^chore: remove old\.ts/)
    expect(suggestCommitMessage([file('M', 'src/app.ts')])).toMatch(/^fix: update app\.ts/)
  })

  it('picks the type from what kind of files changed', () => {
    expect(suggestCommitMessage([file('M', 'README.md'), file('A', 'docs/guide.md')])).toMatch(/^docs: /)
    expect(suggestCommitMessage([file('M', 'src/app.test.ts')])).toMatch(/^test: /)
    expect(suggestCommitMessage([file('M', 'package.json')])).toMatch(/^chore: /)
    expect(suggestCommitMessage([file('M', 'src/theme.css')])).toMatch(/^style: /)
  })

  it('summarises many files and lists them in the body', () => {
    const files = ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts'].map((name) => file('M', `src/${name}`))
    const message = suggestCommitMessage(files)
    expect(message.split('\n')[0]).toMatch(/^fix: update a\.ts, b\.ts, c\.ts and 2 more$/)
    expect(message.split('\n').slice(2)).toEqual(files.map((f) => `- Modified ${f.path}`))
  })

  it('keeps the summary within a line and says nothing for no files', () => {
    const long = Array.from({ length: 12 }, (_, i) => file('A', `very/long/directory/path/file-number-${i}.tsx`))
    expect(suggestCommitMessage(long).split('\n')[0].length).toBeLessThanOrEqual(72)
    expect(suggestCommitMessage([])).toBe('')
  })
})

describe('changedFilesFromStatus', () => {
  it('reads each kind of change with the letter a commit or stash would record for it', () => {
    const status = [
      '1 M. N... 000000 100644 100644 000000 1111111 src/staged.ts',
      '1 .M N... 100644 100644 100644 2222222 3333333 src/unstaged.ts',
      '1 MM N... 100644 100644 100644 4444444 5555555 src/staged-then-edited.ts',
      '1 A. N... 000000 100644 100644 000000 6666666 src/added.ts',
      '1 AM N... 000000 100644 100644 7777777 8888888 src/added-then-edited.ts',
      '1 .D N... 100644 100644 000000 9999999 0000000 src/deleted.ts',
      '2 R. N... 100644 100644 100644 aaaaaaa bbbbbbb src/with a new name.txt\tsrc/with an old name.txt',
      'u UU N... 000000 000000 000000 000000 000000 ccccccc ddddddd src/conflicted.ts',
      '? notes.md',
      '! build/',
      '',
    ].join('\n')
    expect(changedFilesFromStatus(status)).toEqual([
      { status: 'M', path: 'src/staged.ts' },
      { status: 'M', path: 'src/unstaged.ts' },
      { status: 'M', path: 'src/staged-then-edited.ts' },
      { status: 'A', path: 'src/added.ts' },
      { status: 'A', path: 'src/added-then-edited.ts' },
      { status: 'D', path: 'src/deleted.ts' },
      { status: 'R', path: 'src/with a new name.txt' },
      { status: 'M', path: 'src/conflicted.ts' },
      { status: 'A', path: 'notes.md' },
    ])
  })

  it('finds the changes of a real repository, named in full', async () => {
    // Against git itself: a status line for an unstaged change begins with a space, and a parser
    // that lets that space disappear reads the file's name from the wrong place.
    const dir = mkdtempSync(join(tmpdir(), 'opengit-status-'))
    try {
      const git = (...args: string[]) =>
        execFileSync('git', args, {
          cwd: dir,
          encoding: 'utf8',
          env: { ...process.env, GIT_AUTHOR_NAME: 'Ada', GIT_AUTHOR_EMAIL: 'ada@example.com', GIT_COMMITTER_NAME: 'Ada', GIT_COMMITTER_EMAIL: 'ada@example.com' },
        })
      git('init', '-q', '-b', 'main')
      writeFileSync(join(dir, 'shared.txt'), 'a\n')
      git('add', '-A')
      git('commit', '-qm', 'First')
      writeFileSync(join(dir, 'shared.txt'), 'b\n')
      writeFileSync(join(dir, 'notes.md'), 'note\n')

      const api = createAiApi({ loadSettings: async () => DEFAULT_SETTINGS, saveSettings: async () => undefined })
      expect(await api.stashMessage(dir)).toBe('WIP: update shared.txt, notes.md')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('suggestStashMessage', () => {
  it('is one line that says it is work in progress and what it holds', () => {
    expect(suggestStashMessage([{ status: 'M', path: 'src/shared.txt' }])).toBe('WIP: update shared.txt')
    expect(suggestStashMessage([{ status: 'A', path: 'notes.md' }, { status: 'A', path: 'ideas.md' }])).toBe('WIP: add notes.md, ideas.md')
    expect(suggestStashMessage([])).toBe('')
  })

  it('holds no line breaks, since it is typed into a field that cannot show them', () => {
    // The commit message it starts from has a body; the stash message is its subject alone.
    expect(suggestCommitMessage([{ status: 'M', path: 'shared.txt' }])).toContain('\n\n- Modified shared.txt')
    expect(suggestStashMessage([{ status: 'M', path: 'shared.txt' }])).not.toMatch(/\r|\n/)
  })
})

describe('classifyChange', () => {
  it('treats operation state files as the most consequential change', () => {
    expect(classifyChange('.git/MERGE_HEAD')).toBe('operation')
    expect(classifyChange('.git/rebase-merge/git-rebase-todo')).toBe('operation')
    expect(classifyChange('rebase-apply/next')).toBe('operation')
    expect(classifyChange('.git/sequencer/todo')).toBe('operation')
  })

  it('tells head, refs and index changes apart', () => {
    expect(classifyChange('.git/HEAD')).toBe('head')
    expect(classifyChange('.git/logs/HEAD')).toBe('head')
    expect(classifyChange('.git/refs/heads/main')).toBe('refs')
    expect(classifyChange('packed-refs')).toBe('refs')
    expect(classifyChange('.git/index')).toBe('index')
    expect(classifyChange('index.lock')).toBe('index')
  })

  it('treats everything else as a working tree change', () => {
    expect(classifyChange('src/app.ts')).toBe('worktree')
    expect(classifyChange('docs/HEAD.md')).toBe('worktree')
    expect(classifyChange('refs.txt')).toBe('worktree')
    expect(classifyChange('')).toBe('worktree')
  })
})

describe('reasonFor', () => {
  it('reports the most consequential change of a burst, whatever came with it', () => {
    // Deleting a branch touches its ref, the packed refs and the configuration in one burst.
    expect(reasonFor(new Set(['refs', 'worktree']))).toBe('refs')
    expect(reasonFor(new Set(['worktree', 'index']))).toBe('index')
    expect(reasonFor(new Set(['index', 'refs', 'head', 'operation']))).toBe('operation')
    expect(reasonFor(new Set())).toBe('worktree')
  })
})

describe('workflowRunListArgs', () => {
  it("lists a repository's recent runs, for one branch only when one is given", () => {
    const args = workflowRunListArgs('octocat/demo')
    expect(args.slice(0, 4)).toEqual(['run', 'list', '--repo', 'octocat/demo'])
    expect(args.at(-2)).toBe('--json')
    expect(args.at(-1)).toContain('databaseId')
    expect(workflowRunListArgs('octocat/demo', 'main').slice(-2)).toEqual(['--branch', 'main'])
  })
})

describe('parseWorkflowRuns', () => {
  const run = {
    workflowName: 'CI',
    displayTitle: 'Fix the answer',
    event: 'push',
    headBranch: 'main',
    headSha: 'abc123',
    createdAt: '2026-11-01T10:00:00Z',
    updatedAt: '2026-11-01T10:03:00Z',
    url: 'https://github.com/octocat/demo/actions/runs/1',
  }

  it('reads what gh reports, with an outcome only for a run that has finished', () => {
    const runs = parseWorkflowRuns(
      JSON.stringify([
        { ...run, databaseId: 1, status: 'completed', conclusion: 'success' },
        { ...run, databaseId: 2, status: 'in_progress', conclusion: 'failure' },
        { ...run, databaseId: 3, status: 'waiting', conclusion: null },
        { ...run, databaseId: 4, status: 'completed', conclusion: 'startup_failure' },
        { ...run, databaseId: 5, status: 'completed', conclusion: 'timed_out' },
      ]),
    )
    expect(runs.map(({ status, conclusion }) => [status, conclusion])).toEqual([
      ['completed', 'success'],
      ['in_progress', null],
      ['queued', null],
      ['completed', 'other'],
      ['completed', 'timed_out'],
    ])
    expect(runs[0]).toMatchObject({
      id: 1,
      name: 'CI',
      title: 'Fix the answer',
      event: 'push',
      branch: 'main',
      sha: 'abc123',
      createdAt: Date.parse('2026-11-01T10:00:00Z'),
      updatedAt: Date.parse('2026-11-01T10:03:00Z'),
    })
  })

  it('leaves out a run that has no identifier or no address', () => {
    expect(parseWorkflowRuns(JSON.stringify([{ ...run, databaseId: 1 }, { ...run, url: undefined }]))).toHaveLength(1)
  })
})

describe('imageMimeType', () => {
  // Raw bytes, as git would hand them over for a blob.
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const bytes = (text: string) => new TextEncoder().encode(text)

  it('recognises common image formats from their first bytes', () => {
    expect(imageMimeType(png)).toBe('image/png')
    expect(imageMimeType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg')
    expect(imageMimeType(bytes('GIF89a'))).toBe('image/gif')
    expect(imageMimeType(bytes('RIFF\u0000\u0000\u0000\u0000WEBPVP8 '))).toBe('image/webp')
    expect(imageMimeType(bytes('BM\u0000'))).toBe('image/bmp')
    expect(imageMimeType(new Uint8Array([0, 0, 1, 0, 1, 0]))).toBe('image/x-icon')
    expect(imageMimeType(bytes('\u0000\u0000\u0000\u001cftypavif'))).toBe('image/avif')
  })

  it('recognises SVG documents', () => {
    expect(imageMimeType(bytes('<svg xmlns="http://www.w3.org/2000/svg">'))).toBe('image/svg+xml')
    expect(imageMimeType(bytes('<?xml version="1.0"?>\n<svg>'))).toBe('image/svg+xml')
  })

  it('returns null for text and unknown data', () => {
    expect(imageMimeType(bytes('export const answer = 42'))).toBeNull()
    expect(imageMimeType(new Uint8Array())).toBeNull()
    expect(imageMimeType(bytes('RIFF\u0000\u0000\u0000\u0000WAVE'))).toBeNull()
  })
})

describe('githubSlug', () => {
  it('reads owner/repo from HTTPS, SSH and git URLs', () => {
    expect(githubSlug('https://github.com/acme/widget.git')).toBe('acme/widget')
    expect(githubSlug('https://github.com/acme/widget')).toBe('acme/widget')
    expect(githubSlug('git@github.com:acme/widget.git')).toBe('acme/widget')
    expect(githubSlug('ssh://git@github.com/acme/widget.git/')).toBe('acme/widget')
    expect(githubSlug('  https://GitHub.com/User.Name/Repo_Name.git  ')).toBe('User.Name/Repo_Name')
  })

  it('rejects other hosts and malformed paths', () => {
    expect(githubSlug('https://gitlab.com/acme/widget.git')).toBeNull()
    expect(githubSlug('https://github.com/acme')).toBeNull()
    expect(githubSlug('https://github.com.gitlab.com/a/b.git')).toBeNull()
    expect(githubSlug('file:///tmp/repo.git')).toBeNull()
    expect(githubSlug('')).toBeNull()
  })
})

describe('pullRequestCreateArgs', () => {
  it('names the repository, both branches, the title and the description', () => {
    const input = { base: 'main', head: 'feature/greeting', title: 'Add a greeting', body: 'Says hello.\n\nCloses #12.', draft: false }
    // Each value is one argument, whatever it holds: the shell never splits a description into words.
    expect(pullRequestCreateArgs('ada/demo', input)).toEqual([
      'pr',
      'create',
      '--repo',
      'ada/demo',
      '--base',
      'main',
      '--head',
      'feature/greeting',
      '--title',
      'Add a greeting',
      '--body',
      'Says hello.\n\nCloses #12.',
    ])
  })

  it('asks for a draft only when one is wanted', () => {
    const input = { base: 'main', head: 'feature/greeting', title: 'Add a greeting', body: '', draft: true }
    expect(pullRequestCreateArgs('ada/demo', input).slice(-1)).toEqual(['--draft'])
    expect(pullRequestCreateArgs('ada/demo', input).filter((arg) => arg.startsWith('--draft'))).toHaveLength(1)
    expect(pullRequestCreateArgs('ada/demo', { ...input, draft: false })).not.toContain('--draft')
  })
})

describe('parseProgressLine', () => {
  it('extracts the phase and percentage', () => {
    expect(parseProgressLine('Receiving objects:  45% (453/1000), 12.34 MiB | 4.00 MiB/s')).toEqual({
      phase: 'Receiving objects',
      percent: 45,
      text: 'Receiving objects:  45% (453/1000), 12.34 MiB | 4.00 MiB/s',
    })
    expect(parseProgressLine('Compressing objects: 100% (3/3), done.')?.percent).toBe(100)
    expect(parseProgressLine('Resolving deltas: 3% (1/32)')?.phase).toBe('Resolving deltas')
  })

  it('ignores lines that are not progress', () => {
    expect(parseProgressLine('remote: Enumerating objects: 5, done.')).toBeNull()
    expect(parseProgressLine('To github.com:user/repo.git')).toBeNull()
    expect(parseProgressLine('')).toBeNull()
  })
})

describe('parseGitHubHosts', () => {
  const signedIn = (host: string, login: string, active = true): Record<string, unknown> => ({ state: 'success', active, host, login })

  it('names each host gh is signed in to, with the account in use there; github.com first, and always', () => {
    const json = JSON.stringify({
      hosts: {
        'github.example.com': [signedIn('github.example.com', 'someone-else', false), signedIn('github.example.com', 'ada-at-work')],
        'github.com': [signedIn('github.com', 'ada')],
      },
    })
    expect(parseGitHubHosts(json)).toEqual([
      { host: 'github.com', login: 'ada' },
      { host: 'github.example.com', login: 'ada-at-work' },
    ])
  })

  it('says signed out where gh is not signed in, and github.com alone when it cannot be asked', () => {
    const broken = JSON.stringify({ hosts: { 'github.com': [{ state: 'error', active: true, host: 'github.com', login: '' }] } })
    expect(parseGitHubHosts(broken)).toEqual([{ host: 'github.com', login: null }])
    expect(parseGitHubHosts(JSON.stringify({ hosts: {} }))).toEqual([{ host: 'github.com', login: null }])
    expect(parseGitHubHosts('gh: flag provided but not defined')).toEqual([{ host: 'github.com', login: null }])
    expect(parseGitHubHosts('{"hosts": "nope"}')).toEqual([{ host: 'github.com', login: null }])
    expect(parseGitHubHosts('{"hosts": {"github.com": "ada"}}')).toEqual([{ host: 'github.com', login: null }])
  })

  it('leaves out what is no host to use, and no login that is not one', () => {
    const json = JSON.stringify({
      hosts: {
        'GitHub.EXAMPLE.com': [signedIn('GitHub.EXAMPLE.com', 'ada <script>')],
        'https://evil.example/': [signedIn('https://evil.example/', 'x')],
        localhost: [signedIn('localhost', 'y')],
        'ghe-01.example.com': [signedIn('ghe-01.example.com', 'z')],
      },
    })
    expect(parseGitHubHosts(json)).toEqual([
      { host: 'github.com', login: null },
      { host: 'ghe-01.example.com', login: 'z' },
      { host: 'github.example.com', login: null },
    ])
  })
})

describe('parseGitHubHostsText', () => {
  it('reads the lines an older gh writes, for each account it is signed in as; a failed one is not', () => {
    const status = [
      'github.com',
      '  ✓ Logged in to github.com account ada (keyring)',
      '  - Active account: true',
      '',
      'github.example.com',
      '  ✓ Logged in to GitHub.Example.com account ada-at-work (keyring)',
      '  ✗ Failed to log in to github.example.com account ada-old (keyring)',
      '',
    ].join('\n')
    expect(parseGitHubHostsText(status)).toEqual([
      { host: 'github.com', login: 'ada' },
      { host: 'github.example.com', login: 'ada-at-work' },
    ])
    expect(parseGitHubHostsText('')).toEqual([{ host: 'github.com', login: null }])
  })
})

describe('githubSlug on GitHub Enterprise Server', () => {
  afterEach(() => setGitHubHosts([]))

  it('counts a host once it is known, which is once gh has said it is signed in to it, and names the repository with it as gh takes it', () => {
    expect(githubSlug('https://ghe.example.com/octocat/demo.git')).toBeNull()
    setGitHubHosts(['GHE.Example.COM', 'github.com', 'not a host', 'ghe.example.com'])
    expect(githubSlug('https://ghe.example.com/octocat/demo.git')).toBe('ghe.example.com/octocat/demo')
    expect(githubSlug('git@ghe.example.com:octocat/demo.git')).toBe('ghe.example.com/octocat/demo')
    expect(githubSlug('ssh://git@ghe.example.com/octocat/demo.git/')).toBe('ghe.example.com/octocat/demo')
    expect(githubSlug('https://GHE.Example.com/OctoCat/Demo')).toBe('ghe.example.com/OctoCat/Demo')
    expect(githubSlug('https://ghe.example.com:8443/octocat/demo.git')).toBe('ghe.example.com/octocat/demo')
    // github.com as before, whichever others are known.
    expect(githubSlug('git@github.com:octocat/demo.git')).toBe('octocat/demo')
    expect(githubSlug('https://ghe.example.com/octocat')).toBeNull()
  })

  it('is not taken in by another host that only ends or begins the same, nor by the name in the path or after the host', () => {
    setGitHubHosts(['ghe.example.com'])
    for (const url of [
      'https://notghe.example.com/octocat/demo.git',
      'https://ghe.example.com.evil.example/octocat/demo.git',
      'https://evil.example/ghe.example.com/octocat/demo',
      'https://user@ghe.example.com@evil.example/octocat/demo',
      'ssh://git@evil.example/ghe.example.com/octocat/demo.git',
      'file:///ghe.example.com/octocat/demo',
    ]) {
      expect(githubSlug(url), url).toBeNull()
    }
  })
})

describe('hostOf and githubPage', () => {
  it('names the page of a repository on the host it is on', () => {
    expect(hostOf('octocat/demo')).toBe('github.com')
    expect(hostOf('ghe.example.com/octocat/demo')).toBe('ghe.example.com')
    expect(githubPage('octocat/demo', 'pulls')).toBe('https://github.com/octocat/demo/pulls')
    expect(githubPage('ghe.example.com/octocat/demo', 'issues')).toBe('https://ghe.example.com/octocat/demo/issues')
    expect(githubPage('ghe.example.com/octocat/demo', '')).toBe('https://ghe.example.com/octocat/demo/')
  })
})
