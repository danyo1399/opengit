import { describe, expect, it } from 'vitest'
import { activityRepoOptions, activityText, describeCall, describeCallError, type ActivityEntry } from '../src/shared/activity'

const repo = '/repos/demo'

describe('describeCall', () => {
  it('names an operation by what it does, and by what it was on', () => {
    expect(describeCall('git.stage', [repo, ['a.txt', 'b.txt']], false)).toEqual({ scope: 'repository', label: 'Staging', detail: 'a.txt, b.txt' })
    expect(describeCall('git.stageAll', [repo], false)).toEqual({ scope: 'repository', label: 'Staging', detail: '' })
    expect(describeCall('git.discardAll', [repo], false)).toEqual({ scope: 'repository', label: 'Discarding', detail: 'unstaged changes' })
    expect(describeCall('git.discardAll', [repo, { includeStaged: true }], false)).toEqual({
      scope: 'repository',
      label: 'Discarding',
      detail: 'all changes',
    })
    expect(describeCall('git.commitChanges', [repo, { message: 'Add the answer\n\nA longer story', amend: true }], false)).toEqual({
      scope: 'repository',
      label: 'Committing',
      detail: 'Add the answer (amending)',
    })
    expect(describeCall('git.checkout', [repo, 'feature/login'], false)).toEqual({ scope: 'repository', label: 'Checking out', detail: 'feature/login' })
    expect(describeCall('git.createBranch', [repo, { name: 'feature/login', sha: 'abc' }], false)).toEqual({ scope: 'repository', label: 'Create branch', detail: 'feature/login' })
    expect(describeCall('git.ignore', [repo, ['logs/run.log'], 'extension', { untrack: false }], false)).toEqual({
      scope: 'repository',
      label: 'Ignoring files',
      detail: 'logs/run.log (extension)',
    })
    // Fetches are operations too, wherever they come from.
    expect(describeCall('git.fetch', [repo, { remote: 'origin' }], false)).toEqual({ scope: 'repository', label: 'Fetching', detail: 'origin' })
    expect(describeCall('git.fetch', [repo, { automatic: true }], false)).toEqual({ scope: 'repository', label: 'Fetching', detail: 'automatic' })
    expect(describeCall('git.fetch', [repo, { remote: 'origin', automatic: true }], false)).toEqual({
      scope: 'repository',
      label: 'Fetching',
      detail: 'origin (automatic)',
    })
  })

  it('routes non-repository git calls to application scope', () => {
    expect(describeCall('git.sshKeys', [], true)).toEqual({ scope: 'application', label: 'Ssh keys', detail: '' })
    expect(describeCall('git.generateSshKey', [{ name: 'id_ed25519', comment: 'me' }], false)).toEqual({
      scope: 'application',
      label: 'Generate ssh key',
      detail: '',
    })
  })

  it('lists no more than three names, and then how many more there are', () => {
    expect(describeCall('git.unstage', [repo, ['a', 'b']], false)?.detail).toBe('a, b')
    expect(describeCall('git.unstage', [repo, ['a', 'b', 'c', 'd', 'e']], false)?.detail).toBe('a, b, c +2 more')
  })

  it("leaves out the calls that only read, unless the log is told to hold everything", () => {
    expect(describeCall('git.status', [repo], false)).toBeNull()
    expect(describeCall('git.status', [repo], true)).toEqual({ scope: 'repository', label: 'Status', detail: '' })
    expect(describeCall('git.diffWorkingTree', [repo, 'unstaged'], true)?.label).toBe('Diff working tree')
  })

  it("logs the application's own changes, and what it asks of GitHub, Jira and of an AI", () => {
    expect(describeCall('app.addRecentRepo', ['/repos/demo'], false)).toEqual({ scope: 'application', label: 'Opened repository', detail: 'demo' })
    expect(describeCall('app.updateSettings', [{ theme: 'light', graph: { showTags: true } }], false)).toEqual({
      scope: 'application',
      label: 'Settings changed',
      detail: 'theme, graph',
    })
    expect(describeCall('app.setFavorite', [{ name: 'demo', path: '/repos/demo' }, true], false)).toEqual({ scope: 'application', label: 'Favorite added', detail: 'demo' })
    expect(describeCall('app.setAutoUpdate', [false], false)).toEqual({ scope: 'application', label: 'Automatic updates', detail: 'Disabled' })
    expect(describeCall('app.setAutoUpdate', [true], false)).toEqual({ scope: 'application', label: 'Automatic updates', detail: 'Enabled' })
    expect(describeCall('app.setReceiveReleaseCandidates', [false], false)).toEqual({ scope: 'application', label: 'Release candidate updates', detail: 'Disabled' })
    expect(describeCall('app.setReceiveReleaseCandidates', [true], false)).toEqual({ scope: 'application', label: 'Release candidate updates', detail: 'Enabled' })
    expect(describeCall('app.checkForUpdates', [], false)).toEqual({ scope: 'application', label: 'Checked for updates', detail: '' })
    expect(describeCall('app.downloadUpdate', [], false)).toEqual({ scope: 'application', label: 'Downloaded update', detail: '' })
    expect(describeCall('app.installUpdate', [], false)).toEqual({ scope: 'application', label: 'Install update', detail: '' })
    expect(describeCall('github.listPullRequests', [repo, 'open'], false)).toEqual({ scope: 'application', label: 'GitHub: List pull requests', detail: 'open' })
    expect(describeCall('jira.listWorkItems', ['project = ENG'], false)).toEqual({ scope: 'application', label: 'Jira: List work items', detail: '' })
    expect(describeCall('ai.explainCommit', [repo, 'abc123'], false)).toEqual({ scope: 'application', label: 'AI: Explain commit', detail: 'abc123' })
  })

  it('logs nothing of the calls that only ask, open a dialog, or run a shell', () => {
    for (const method of ['app.getInfo', 'app.getSettings', 'app.getUpdateState', 'app.pickFile', 'app.showItemInFolder', 'app.activityLog', 'terminal.create', 'repo.watch', 'ai.status', 'ai.updateSettings', 'github.connection']) {
      expect(describeCall(method, [repo], true), method).toBeNull()
    }
  })
})

describe('describeCallError', () => {
  it('describes read-only git, repo, app, service, chat, and terminal errors safely', () => {
    expect(describeCallError('git.status', [repo])).toEqual({ scope: 'repository', label: 'Status', detail: '' })
    expect(describeCallError('repo.watch', [repo])).toEqual({ scope: 'repository', label: 'Watch repository', detail: 'demo' })
    expect(describeCallError('repo.inspect', ['/repos/missing'])).toEqual({ scope: 'application', label: 'Repository: Inspect', detail: 'missing' })
    expect(describeCallError('app.getSettings', [])).toEqual({ scope: 'application', label: 'App: Get settings', detail: '' })
    expect(describeCallError('github.connection', [repo])).toEqual({ scope: 'application', label: 'GitHub: Connection', detail: repo })
    expect(describeCallError('chat.prompt', [repo, 'Fix the bug'])).toEqual({
      scope: 'repository',
      label: 'Agent chat: Prompt',
      detail: 'Fix the bug',
    })
    expect(describeCallError('terminal.write', ['term-1', 'secret-password\n'])).toEqual({
      scope: 'application',
      label: 'Terminal: Write',
      detail: '',
    })
    expect(describeCallError('unknown', [])).toEqual({ scope: 'application', label: 'API error', detail: 'unknown' })
  })
})

describe('activityRepoOptions', () => {
  it('lists open repository tabs first, adds closed logged repos, and disambiguates duplicate names', () => {
    const options = activityRepoOptions(
      [
        { repoPath: '/work/a/app', name: 'app' },
        { repoPath: '/work/b/app-wt', name: 'app', worktree: 'feat' },
      ],
      ['/work/a/app', '/work/c/app', '/work/d/lib'],
    )
    expect(options).toEqual([
      { repoPath: '/work/a/app', label: 'app (a)', open: true },
      { repoPath: '/work/b/app-wt', label: 'app (feat)', open: true },
      { repoPath: '/work/c/app', label: 'app (c)', open: false },
      { repoPath: '/work/d/lib', label: 'lib', open: false },
    ])
  })
})

describe('activityText', () => {
  it('writes a line an entry, with the time, what it was, how long it took, and what went wrong', () => {
    const entry = (fields: Partial<ActivityEntry>): ActivityEntry => ({
      id: 1,
      scope: 'repository',
      repoPath: repo,
      at: Date.parse('2026-11-01T10:02:03'),
      label: 'Committing',
      detail: 'Add the answer',
      durationMs: 12.4,
      ok: true,
      error: '',
      ...fields,
    })
    const text = activityText([
      entry({}),
      entry({ id: 2, label: 'Pushing', detail: '', ok: false, error: 'no configured destination\nfatal: aborted', durationMs: 3001 }),
    ])
    const [first, second] = text.split('\n')
    expect(first).toMatch(/^\d\d:\d\d:\d\d {2}Committing {2}Add the answer {2}\(12 ms\)$/)
    expect(first?.slice(0, 2)).toBe('10')
    expect(second).toMatch(/ {2}Pushing {2}\(3001 ms\) {2}FAILED: no configured destination \| fatal: aborted$/)
    expect(text.split('\n')).toHaveLength(2)
    expect(activityText([])).toBe('')
  })
})
