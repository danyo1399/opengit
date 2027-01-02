import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createGitApi } from '../src/main/git'
import { RepoManager } from '../src/main/repos'
import { DEFAULT_SETTINGS, mergeSettings } from '../src/shared/settings'
import {
  branchMatchesWorktreeName,
  classifyWorktreeFiles,
  DEFAULT_IGNORED_ARTIFACT_PATTERNS,
  isAttentionAgentSession,
  isIgnoredArtifactPath,
  isMergedIntoDefaultBranch,
  isRunningAgentSession,
  isSettled,
  isStoppedAgentSession,
  matchesArtifactPattern,
  needsAttention,
  normalizeIgnoredArtifactPatterns,
  parseIgnoredArtifactPatternsText,
  runningWorktreeAgentsWarning,
  runningWorktreeCheckoutAgentsWarning,
  visibleUntrackedCount,
  worktreeBadges,
  worktreeGroup,
  worktreeSettledIndicator,
} from '../src/shared/worktreeStatus'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function runGit(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Ada',
      GIT_AUTHOR_EMAIL: 'ada@example.com',
      GIT_COMMITTER_NAME: 'Ada',
      GIT_COMMITTER_EMAIL: 'ada@example.com',
    },
  }).trim()
}

describe('matchesArtifactPattern and isIgnoredArtifactPath', () => {
  it('matches all default artifact directories at root and nested paths without matching lookalikes', () => {
    for (const dir of ['.venv', 'venv', 'node_modules', '__pycache__', 'dist', 'target']) {
      expect(isIgnoredArtifactPath(`${dir}/file.txt`, DEFAULT_IGNORED_ARTIFACT_PATTERNS), dir).toBe(true)
      expect(isIgnoredArtifactPath(`packages/app/${dir}/nested/file.txt`, DEFAULT_IGNORED_ARTIFACT_PATTERNS), `nested ${dir}`).toBe(true)
    }

    expect(isIgnoredArtifactPath('prevent/app.py', DEFAULT_IGNORED_ARTIFACT_PATTERNS)).toBe(false)
    expect(isIgnoredArtifactPath('distribute/bundle.js', DEFAULT_IGNORED_ARTIFACT_PATTERNS)).toBe(false)
    expect(isIgnoredArtifactPath('.venv-backup/lib.py', DEFAULT_IGNORED_ARTIFACT_PATTERNS)).toBe(false)
    expect(isIgnoredArtifactPath('src/index.ts', DEFAULT_IGNORED_ARTIFACT_PATTERNS)).toBe(false)
  })

  it('supports glob patterns, root-anchored paths, and skips comments/blank entries', () => {
    const patterns = ['# comment', '', '*.pyc', 'build/**', '/dist/', 'apps/web/out/']

    expect(isIgnoredArtifactPath('foo.pyc', patterns)).toBe(true)
    expect(isIgnoredArtifactPath('pkg/sub/foo.pyc', patterns)).toBe(true)
    expect(isIgnoredArtifactPath('pkg/foo.py', patterns)).toBe(false)

    expect(isIgnoredArtifactPath('build/out.js', patterns)).toBe(true)
    expect(isIgnoredArtifactPath('packages/a/build/out.js', patterns)).toBe(true)

    expect(isIgnoredArtifactPath('dist/index.js', patterns)).toBe(true)
    expect(isIgnoredArtifactPath('apps/web/dist/index.js', patterns)).toBe(false)

    expect(isIgnoredArtifactPath('apps/web/out/chunk.js', patterns)).toBe(true)
    expect(isIgnoredArtifactPath('apps/api/out/chunk.js', patterns)).toBe(false)

    expect(matchesArtifactPattern('src/main.ts', '# ignored comment')).toBe(false)
    expect(matchesArtifactPattern('src/main.ts', '   ')).toBe(false)
  })
})

describe('classifyWorktreeFiles', () => {
  it('separates tracked changes from visible untracked files and ignored untracked artifacts', () => {
    const counts = classifyWorktreeFiles([
      { path: 'src/modified.ts', untracked: false },
      { path: 'src/deleted.ts', untracked: false },
      { path: 'src/renamed.ts', untracked: false },
      { path: 'notes.md', untracked: true },
      { path: '.venv/bin/python', untracked: true },
      { path: 'apps/web/node_modules/pkg/index.js', untracked: true },
      { path: 'dist/bundle.js', untracked: true },
    ])

    expect(counts).toEqual({
      trackedChanged: 3,
      untrackedChanged: 1,
      ignoredUntrackedCount: 3,
    })
  })
})

describe('needsAttention and isSettled', () => {
  const clean = { trackedChanged: 0, untrackedChanged: 0, unpushed: 0, mergedIntoDefault: true }

  it('requires attention when any of the 4 criteria matches', () => {
    expect(needsAttention(clean)).toBe(false)
    expect(isSettled(clean)).toBe(true)

    expect(needsAttention({ ...clean, trackedChanged: 1 })).toBe(true)
    expect(needsAttention({ ...clean, untrackedChanged: 2 })).toBe(true)
    expect(needsAttention({ ...clean, unpushed: 1 })).toBe(true)
    expect(needsAttention({ ...clean, mergedIntoDefault: false })).toBe(true)

    expect(isSettled({ ...clean, trackedChanged: 1 })).toBe(false)
    expect(isSettled({ ...clean, untrackedChanged: 1 })).toBe(false)
    expect(isSettled({ ...clean, unpushed: 1 })).toBe(false)
    expect(isSettled({ ...clean, mergedIntoDefault: false })).toBe(false)
  })

  it('classifies clean and dirty worktrees with an actively running agent as running (neither attention nor settled)', () => {
    expect(needsAttention(clean)).toBe(false)
    expect(isSettled(clean, { hasRunningAgent: true })).toBe(false)
    expect(worktreeGroup(clean)).toBe('settled')
    expect(worktreeGroup(clean, { hasRunningAgent: false })).toBe('settled')
    expect(worktreeGroup(clean, { hasRunningAgent: true })).toBe('running')

    for (const dirty of [
      { ...clean, trackedChanged: 1 },
      { ...clean, untrackedChanged: 1 },
      { ...clean, unpushed: 1 },
      { ...clean, mergedIntoDefault: false },
    ]) {
      expect(needsAttention(dirty)).toBe(true)
      expect(needsAttention(dirty, { hasRunningAgent: true })).toBe(false)
      expect(isSettled(dirty, { hasRunningAgent: true })).toBe(false)
      expect(worktreeGroup(dirty, { hasRunningAgent: false })).toBe('attention')
      expect(worktreeGroup(dirty, { hasRunningAgent: true })).toBe('running')
      expect(worktreeGroup(dirty, { hasRunningAgent: true, hasAttentionAgent: true })).toBe('attention')
    }
  })

  it('identifies actively running vs attention-needing agent sessions vs exited, done, failed, ended, or plain shells', () => {
    expect(isRunningAgentSession({ exitCode: null })).toBe(false)
    expect(isRunningAgentSession({ exitCode: 0, agent: {} })).toBe(false)
    expect(isRunningAgentSession({ exitCode: 1, agent: { status: { activity: 'working' } } })).toBe(false)
    for (const activity of ['ready', 'waiting', 'done', 'failed', 'ended'] as const) {
      expect(isRunningAgentSession({ exitCode: null, agent: { status: { activity } } }), activity).toBe(false)
    }

    expect(isRunningAgentSession({ exitCode: null, agent: {} })).toBe(true)
    expect(isRunningAgentSession({ exitCode: null, agent: { status: { activity: 'working' } } })).toBe(true)

    expect(isAttentionAgentSession({ exitCode: null })).toBe(false)
    expect(isAttentionAgentSession({ exitCode: 0, agent: { status: { activity: 'ready' } } })).toBe(false)
    expect(isAttentionAgentSession({ exitCode: 1, agent: { status: { activity: 'waiting' } } })).toBe(false)
    expect(isAttentionAgentSession({ exitCode: null, agent: {} })).toBe(false)
    for (const activity of ['working', 'done', 'failed', 'ended'] as const) {
      expect(isAttentionAgentSession({ exitCode: null, agent: { status: { activity } } }), activity).toBe(false)
    }
    for (const activity of ['ready', 'waiting'] as const) {
      expect(isAttentionAgentSession({ exitCode: null, agent: { status: { activity } } }), activity).toBe(true)
    }

    const cleanMerged = {
      trackedChanged: 0,
      untrackedChanged: 0,
      unpushed: 0,
      mergedIntoDefault: true,
      hasMergedCommits: true,
      missing: false,
      branch: 'feat/demo',
      defaultBranch: 'main',
    }
    const doneTab = { exitCode: null, agent: { status: { activity: 'done' as const } } }
    const doneRunning = isRunningAgentSession(doneTab)
    const doneStopped = isStoppedAgentSession(doneTab)
    expect(doneRunning).toBe(false)
    expect(doneStopped).toBe(true)
    expect(worktreeGroup(cleanMerged, { hasRunningAgent: doneRunning, hasStoppedAgent: doneStopped })).toBe('settled')
    expect(isSettled(cleanMerged, { hasRunningAgent: doneRunning, hasStoppedAgent: doneStopped })).toBe(true)
    expect(worktreeSettledIndicator(cleanMerged, { hasRunningAgent: doneRunning, hasStoppedAgent: doneStopped })).toEqual({
      kind: 'merged',
      label: 'Merged into main',
      tip: 'Merged into main with no pending changes',
    })

    for (const activity of ['ready', 'waiting'] as const) {
      const ctx = {
        hasRunningAgent: isRunningAgentSession({ exitCode: null, agent: { status: { activity } } }),
        hasAttentionAgent: isAttentionAgentSession({ exitCode: null, agent: { status: { activity } } }),
      }
      expect(needsAttention(cleanMerged, ctx), activity).toBe(true)
      expect(isSettled(cleanMerged, ctx), activity).toBe(false)
      expect(worktreeGroup(cleanMerged, ctx), activity).toBe('attention')
      expect(worktreeSettledIndicator(cleanMerged, ctx), activity).toBeNull()
      // Attention still wins even if another session in the same worktree is actively working.
      expect(needsAttention(cleanMerged, { ...ctx, hasRunningAgent: true }), `${activity}+running`).toBe(true)
      expect(worktreeGroup(cleanMerged, { ...ctx, hasRunningAgent: true }), `${activity}+running`).toBe('attention')
    }
  })

  it('keeps pending turns active instead of stopped when raw hook activity says done, failed, or ended', () => {
    for (const activity of ['done', 'failed', 'ended'] as const) {
      const tab = {
        exitCode: null,
        agent: {
          pendingTurn: true,
          startupState: 'unverified' as const,
          status: { activity },
        },
      }
      expect(isRunningAgentSession(tab)).toBe(true)
      expect(isAttentionAgentSession(tab)).toBe(false)
      expect(isStoppedAgentSession(tab)).toBe(false)
    }
    // Waiting for approval always takes precedence over pendingTurn and non-ready startupState.
    for (const startupState of ['booting', 'unverified', 'ready'] as const) {
      const waitingTab = {
        exitCode: null,
        agent: {
          pendingTurn: true,
          startupState,
          status: { activity: 'waiting' as const },
        },
      }
      expect(isRunningAgentSession(waitingTab)).toBe(false)
      expect(isAttentionAgentSession(waitingTab)).toBe(true)
    }
  })

  it('keeps unverified sessions running when stale activity says done, failed, or ended', () => {
    for (const activity of ['done', 'failed', 'ended'] as const) {
      const tab = {
        exitCode: null,
        agent: {
          startupState: 'unverified' as const,
          status: { activity },
        },
      }
      expect(isRunningAgentSession(tab)).toBe(true)
      expect(isAttentionAgentSession(tab)).toBe(false)
      expect(isStoppedAgentSession(tab)).toBe(false)
    }
  })

  it('identifies stopped agent sessions and requires attention when stopped on unmerged/unchanged checkouts unless another session is running', () => {
    expect(isStoppedAgentSession({ exitCode: null })).toBe(false)
    expect(isStoppedAgentSession({ exitCode: 0, agent: { status: { activity: 'done' } } })).toBe(false)
    expect(isStoppedAgentSession({ exitCode: 1, agent: { status: { activity: 'failed' } } })).toBe(false)
    expect(isStoppedAgentSession({ exitCode: null, agent: {} })).toBe(false)
    for (const activity of ['ready', 'working', 'waiting', 'ended'] as const) {
      expect(isStoppedAgentSession({ exitCode: null, agent: { status: { activity } } }), activity).toBe(false)
    }
    for (const activity of ['done', 'failed'] as const) {
      expect(isStoppedAgentSession({ exitCode: null, agent: { status: { activity } } }), activity).toBe(true)
    }

    const unchanged = {
      trackedChanged: 0,
      untrackedChanged: 0,
      unpushed: 0,
      mergedIntoDefault: true,
      hasMergedCommits: false,
      missing: false,
      branch: 'feat/unchanged',
      defaultBranch: 'main',
    }

    // Open Done or Failed session on an unchanged branch needs attention.
    for (const activity of ['done', 'failed'] as const) {
      const ctx = {
        hasRunningAgent: isRunningAgentSession({ exitCode: null, agent: { status: { activity } } }),
        hasStoppedAgent: isStoppedAgentSession({ exitCode: null, agent: { status: { activity } } }),
      }
      expect(needsAttention(unchanged, ctx), activity).toBe(true)
      expect(isSettled(unchanged, ctx), activity).toBe(false)
      expect(worktreeGroup(unchanged, ctx), activity).toBe('attention')
      expect(worktreeSettledIndicator(unchanged, ctx), activity).toBeNull()
    }

    // An actively running session on an unchanged or dirty worktree puts it in Running even alongside a stopped session.
    expect(needsAttention(unchanged, { hasRunningAgent: true, hasStoppedAgent: true })).toBe(false)
    expect(worktreeGroup(unchanged, { hasRunningAgent: true, hasStoppedAgent: true })).toBe('running')
    expect(needsAttention({ ...unchanged, trackedChanged: 1 }, { hasRunningAgent: true, hasStoppedAgent: true })).toBe(false)
    expect(worktreeGroup({ ...unchanged, trackedChanged: 1 }, { hasRunningAgent: true, hasStoppedAgent: true })).toBe('running')

    // Once ended or closed, the unchanged branch settles with "No changes".
    const endedCtx = {
      hasRunningAgent: isRunningAgentSession({ exitCode: null, agent: { status: { activity: 'ended' } } }),
      hasStoppedAgent: isStoppedAgentSession({ exitCode: null, agent: { status: { activity: 'ended' } } }),
    }
    expect(needsAttention(unchanged, endedCtx)).toBe(false)
    expect(isSettled(unchanged, endedCtx)).toBe(true)
    expect(worktreeGroup(unchanged, endedCtx)).toBe('settled')
    expect(worktreeSettledIndicator(unchanged, endedCtx)).toEqual({
      kind: 'unchanged',
      label: 'No changes',
      tip: 'No commits or pending changes beyond main',
    })

    // A merged PR settles even if git reflog/ancestry did not record local commits (e.g. squash merge).
    expect(isMergedIntoDefaultBranch(unchanged, { hasMergedPullRequest: true })).toBe(true)
    expect(needsAttention(unchanged, { hasStoppedAgent: true, hasMergedPullRequest: true })).toBe(false)
    expect(worktreeGroup(unchanged, { hasStoppedAgent: true, hasMergedPullRequest: true })).toBe('settled')
    expect(worktreeSettledIndicator(unchanged, { hasStoppedAgent: true, hasMergedPullRequest: true })).toEqual({
      kind: 'merged',
      label: 'Merged into main',
      tip: 'Merged into main with no pending changes',
    })

    // Default branch itself is never "merged into main"; ready/waiting/stopped sessions keep it in attention until closed.
    const onMain = { ...unchanged, branch: 'main' }
    expect(needsAttention(onMain, { hasAttentionAgent: true })).toBe(true)
    expect(worktreeGroup(onMain, { hasAttentionAgent: true })).toBe('attention')
    expect(needsAttention(onMain, { hasStoppedAgent: true })).toBe(true)
    expect(worktreeGroup(onMain, { hasStoppedAgent: true })).toBe('attention')
    expect(worktreeGroup(onMain, endedCtx)).toBe('settled')
    expect(worktreeSettledIndicator(onMain, endedCtx)).toEqual({
      kind: 'clean',
      label: 'Clean',
      tip: 'No pending changes or unpushed commits',
    })
  })
})

describe('worktreeSettledIndicator', () => {
  const base = {
    trackedChanged: 0,
    untrackedChanged: 0,
    unpushed: 0,
    mergedIntoDefault: true,
    hasMergedCommits: true,
    missing: false,
    branch: 'feat/demo',
    defaultBranch: 'main',
  }

  it('returns merged indicator for settled non-default branches and detached HEAD with merged commits when defaultBranch is known', () => {
    expect(worktreeSettledIndicator(base)).toEqual({
      kind: 'merged',
      label: 'Merged into main',
      tip: 'Merged into main with no pending changes',
    })
    expect(worktreeSettledIndicator({ ...base, defaultBranch: 'master' })).toEqual({
      kind: 'merged',
      label: 'Merged into master',
      tip: 'Merged into master with no pending changes',
    })
    expect(worktreeSettledIndicator({ ...base, branch: undefined })).toEqual({
      kind: 'merged',
      label: 'Merged into main',
      tip: 'Merged into main with no pending changes',
    })
    expect(worktreeSettledIndicator({ ...base, hasMergedCommits: false }, { hasMergedPullRequest: true })).toEqual({
      kind: 'merged',
      label: 'Merged into main',
      tip: 'Merged into main with no pending changes',
    })
  })

  it('returns unchanged indicator for settled non-default branches and detached HEAD with no merged commits', () => {
    expect(worktreeSettledIndicator({ ...base, hasMergedCommits: false })).toEqual({
      kind: 'unchanged',
      label: 'No changes',
      tip: 'No commits or pending changes beyond main',
    })
    expect(worktreeSettledIndicator({ ...base, branch: undefined, hasMergedCommits: false })).toEqual({
      kind: 'unchanged',
      label: 'No changes',
      tip: 'No commits or pending changes beyond main',
    })
  })

  it('returns clean indicator for settled default branch or when defaultBranch is unknown', () => {
    expect(worktreeSettledIndicator({ ...base, branch: 'main' })).toEqual({
      kind: 'clean',
      label: 'Clean',
      tip: 'No pending changes or unpushed commits',
    })
    expect(worktreeSettledIndicator({ ...base, defaultBranch: undefined })).toEqual({
      kind: 'clean',
      label: 'Clean',
      tip: 'No pending changes or unpushed commits',
    })
  })

  it('returns null when missing or needing attention', () => {
    expect(worktreeSettledIndicator({ ...base, missing: true })).toBeNull()
    expect(worktreeSettledIndicator({ ...base, trackedChanged: 1 })).toBeNull()
    expect(worktreeSettledIndicator({ ...base, untrackedChanged: 1 })).toBeNull()
    expect(worktreeSettledIndicator({ ...base, unpushed: 1 })).toBeNull()
    expect(worktreeSettledIndicator({ ...base, mergedIntoDefault: false })).toBeNull()
    expect(worktreeSettledIndicator(base, { hasRunningAgent: true })).toBeNull()
    expect(worktreeSettledIndicator(base, { hasAttentionAgent: true })).toBeNull()
    expect(worktreeSettledIndicator({ ...base, hasMergedCommits: false }, { hasStoppedAgent: true })).toBeNull()
    expect(worktreeSettledIndicator(base, { hasStoppedAgent: true })).toEqual({
      kind: 'merged',
      label: 'Merged into main',
      tip: 'Merged into main with no pending changes',
    })
  })
})

describe('worktreeBadges and visibleUntrackedCount', () => {
  it('orders badges by severity (unpushed, tracked, untracked) and respects showIgnoredArtifacts', () => {
    const summary = {
      trackedChanged: 5,
      untrackedChanged: 3,
      ignoredUntrackedCount: 4,
      unpushed: 2,
    }

    expect(visibleUntrackedCount(summary, false)).toBe(3)
    expect(visibleUntrackedCount(summary, true)).toBe(7)

    expect(worktreeBadges(summary)).toEqual([
      { kind: 'unpushed', label: '↑2', count: 2, tip: '2 unpushed commits' },
      { kind: 'tracked', label: '5 changed', count: 5, tip: '5 tracked files changed' },
      { kind: 'untracked', label: '+3 untracked', count: 3, tip: '3 untracked files' },
    ])

    expect(worktreeBadges(summary, { showIgnoredArtifacts: true })).toEqual([
      { kind: 'unpushed', label: '↑2', count: 2, tip: '2 unpushed commits' },
      { kind: 'tracked', label: '5 changed', count: 5, tip: '5 tracked files changed' },
      { kind: 'untracked', label: '+7 untracked', count: 7, tip: '7 untracked files (including 4 ignored)' },
    ])
  })

  it('emits no badge when only ignored artifacts exist', () => {
    const onlyIgnored = {
      trackedChanged: 0,
      untrackedChanged: 0,
      ignoredUntrackedCount: 12,
      unpushed: 0,
    }
    expect(worktreeBadges(onlyIgnored)).toEqual([])
    expect(worktreeBadges(onlyIgnored, { showIgnoredArtifacts: true })).toEqual([
      { kind: 'untracked', label: '+12 untracked', count: 12, tip: '12 untracked files (including 12 ignored)' },
    ])
  })
})

describe('ignored artifact settings helpers', () => {
  it('normalizes, parses, defaults, and merges ignoredArtifactPatterns', () => {
    expect(DEFAULT_SETTINGS.agents.ignoredArtifactPatterns).toEqual([...DEFAULT_IGNORED_ARTIFACT_PATTERNS])
    expect(normalizeIgnoredArtifactPatterns(undefined)).toEqual([...DEFAULT_IGNORED_ARTIFACT_PATTERNS])
    expect(normalizeIgnoredArtifactPatterns('invalid')).toEqual([...DEFAULT_IGNORED_ARTIFACT_PATTERNS])
    expect(normalizeIgnoredArtifactPatterns(['  dist/  ', '# comment', '', 'dist/', '*.log', 42])).toEqual(['dist/', '*.log'])
    expect(normalizeIgnoredArtifactPatterns([])).toEqual([])

    expect(parseIgnoredArtifactPatternsText('# ignore\n\n  .cache/ \n*.tmp\n.cache/\n')).toEqual(['.cache/', '*.tmp'])

    const merged = mergeSettings(DEFAULT_SETTINGS, { agents: { ignoredArtifactPatterns: ['custom/'] } })
    expect(merged.agents.ignoredArtifactPatterns).toEqual(['custom/'])
  })
})

describe('checkouts summary computation against a real git repository', () => {
  it('computes tracked, untracked, ignored, unpushed (with and without upstream), and mergedIntoDefault', async () => {
    const root = makeTempDir('opengit-wt-status-')
    const remoteDir = join(root, 'remote.git')
    const mainDir = join(root, 'repo')
    const wtDirty = join(root, 'wt-dirty')
    const wtIgnored = join(root, 'wt-ignored')
    const wtUnmerged = join(root, 'wt-unmerged')
    const wtSettled = join(root, 'wt-settled')

    mkdirSync(remoteDir, { recursive: true })
    runGit(remoteDir, 'init', '--bare', '-b', 'main')

    runGit(root, 'clone', remoteDir, mainDir)
    runGit(mainDir, 'checkout', '-b', 'main')
    writeFileSync(join(mainDir, 'README.md'), 'hello\n')
    writeFileSync(join(mainDir, 'old.txt'), 'old\n')
    writeFileSync(join(mainDir, 'keep.txt'), 'keep\n')
    runGit(mainDir, 'add', '-A')
    runGit(mainDir, 'commit', '-m', 'Initial commit')
    runGit(mainDir, 'push', '-u', 'origin', 'main')
    runGit(remoteDir, 'symbolic-ref', 'HEAD', 'refs/heads/main')
    runGit(mainDir, 'fetch', 'origin')
    runGit(mainDir, 'remote', 'set-head', 'origin', 'main')

    // 1. wt-dirty: 4 tracked changes (modified, staged, deleted, renamed), 1 visible untracked, 2 ignored artifacts, 1 unpushed (no upstream, ahead of main)
    runGit(mainDir, 'worktree', 'add', '-b', 'feat-dirty', wtDirty)
    writeFileSync(join(wtDirty, 'committed.txt'), 'c\n')
    runGit(wtDirty, 'add', 'committed.txt')
    runGit(wtDirty, 'commit', '-m', 'Unpushed local commit')
    writeFileSync(join(wtDirty, 'README.md'), 'modified\n')
    writeFileSync(join(wtDirty, 'staged.txt'), 'staged\n')
    runGit(wtDirty, 'add', 'staged.txt')
    runGit(wtDirty, 'rm', '-q', 'old.txt')
    runGit(wtDirty, 'mv', 'keep.txt', 'moved.txt')
    writeFileSync(join(wtDirty, 'notes.txt'), 'note\n')
    mkdirSync(join(wtDirty, '.venv', 'lib'), { recursive: true })
    writeFileSync(join(wtDirty, '.venv', 'lib', 'site.py'), '# venv\n')
    mkdirSync(join(wtDirty, 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(join(wtDirty, 'node_modules', 'pkg', 'index.js'), 'module.exports = {}\n')

    // 2. wt-ignored: only ignored artifacts, merged into main, no unpushed commits -> settled
    runGit(mainDir, 'worktree', 'add', '-b', 'feat-ignored', wtIgnored)
    mkdirSync(join(wtIgnored, 'dist'), { recursive: true })
    writeFileSync(join(wtIgnored, 'dist', 'app.js'), '// built\n')
    mkdirSync(join(wtIgnored, '__pycache__'), { recursive: true })
    writeFileSync(join(wtIgnored, '__pycache__', 'mod.pyc'), 'pyc\n')

    // 3. wt-unmerged: pushed to origin/feat-unmerged (unpushed = 0), clean tree, but not merged into main
    runGit(mainDir, 'worktree', 'add', '-b', 'feat-unmerged', wtUnmerged)
    writeFileSync(join(wtUnmerged, 'feature.txt'), 'feature\n')
    runGit(wtUnmerged, 'add', 'feature.txt')
    runGit(wtUnmerged, 'commit', '-m', 'Pushed feature commit')
    runGit(wtUnmerged, 'push', '-u', 'origin', 'feat-unmerged')

    // 4. wt-settled: clean branch at main tip
    runGit(mainDir, 'worktree', 'add', '-b', 'feat-settled', wtSettled)

    let patterns = [...DEFAULT_IGNORED_ARTIFACT_PATTERNS]
    const repos = new RepoManager(() => undefined)
    const gitApi = createGitApi({
      repos,
      onProgress: () => undefined,
      getIgnoredArtifactPatterns: async () => patterns,
    })

    const initial = await gitApi.checkouts(mainDir)
    const byBranch = new Map(initial.map((item) => [item.branch, item]))

    expect(byBranch.get('main')).toMatchObject({
      trackedChanged: 0,
      untrackedChanged: 0,
      ignoredUntrackedCount: 0,
      unpushed: 0,
      mergedIntoDefault: true,
      hasMergedCommits: false,
      defaultBranch: 'main',
    })

    expect(byBranch.get('feat-dirty')).toMatchObject({
      trackedChanged: 4,
      untrackedChanged: 1,
      ignoredUntrackedCount: 2,
      unpushed: 1,
      mergedIntoDefault: false,
      hasMergedCommits: false,
      defaultBranch: 'main',
    })

    const ignoredSummary = byBranch.get('feat-ignored')!
    expect(ignoredSummary).toMatchObject({
      trackedChanged: 0,
      untrackedChanged: 0,
      ignoredUntrackedCount: 2,
      unpushed: 0,
      mergedIntoDefault: true,
      hasMergedCommits: false,
      defaultBranch: 'main',
    })
    expect(isSettled(ignoredSummary)).toBe(true)

    const unmergedSummary = byBranch.get('feat-unmerged')!
    expect(unmergedSummary).toMatchObject({
      trackedChanged: 0,
      untrackedChanged: 0,
      ignoredUntrackedCount: 0,
      unpushed: 0,
      mergedIntoDefault: false,
      hasMergedCommits: false,
      defaultBranch: 'main',
    })
    expect(needsAttention(unmergedSummary)).toBe(true)

    const settledFresh = byBranch.get('feat-settled')!
    expect(settledFresh.hasMergedCommits).toBe(false)
    expect(isSettled(settledFresh)).toBe(true)
    expect(worktreeSettledIndicator(settledFresh)?.kind).toBe('unchanged')

    // Custom pattern list: stop ignoring dist/, add *.txt
    patterns = ['*.txt']
    const custom = await gitApi.checkouts(mainDir)
    const customByBranch = new Map(custom.map((item) => [item.branch, item]))
    expect(customByBranch.get('feat-ignored')).toMatchObject({
      untrackedChanged: 2,
      ignoredUntrackedCount: 0,
    })
    expect(customByBranch.get('feat-dirty')).toMatchObject({
      trackedChanged: 4,
      untrackedChanged: 2,
      ignoredUntrackedCount: 1,
    })

    // Merging feat-unmerged into main marks it settled with merged commits
    runGit(mainDir, 'merge', '--no-ff', 'feat-unmerged', '-m', 'Merge feat-unmerged')
    const afterMerge = await gitApi.checkouts(mainDir)
    const mergedSummary = afterMerge.find((item) => item.branch === 'feat-unmerged')!
    expect(mergedSummary.mergedIntoDefault).toBe(true)
    expect(mergedSummary.hasMergedCommits).toBe(true)
    expect(mergedSummary.defaultBranch).toBe('main')
    expect(isSettled(mergedSummary)).toBe(true)

    // Fast-forward merge, rebase + fast-forward, 0-commit rebase, and reset back to main
    const wtFf = join(root, 'wt-ff')
    const wtRebased = join(root, 'wt-rebased')
    const wtEmptyRebased = join(root, 'wt-empty-rebased')
    const wtReset = join(root, 'wt-reset')

    runGit(mainDir, 'worktree', 'add', '-b', 'feat-ff', wtFf)
    writeFileSync(join(wtFf, 'ff.txt'), 'ff\n')
    runGit(wtFf, 'add', 'ff.txt')
    runGit(wtFf, 'commit', '-m', 'FF commit')
    runGit(mainDir, 'merge', '--ff-only', 'feat-ff')

    runGit(mainDir, 'worktree', 'add', '-b', 'feat-rebased', wtRebased)
    runGit(mainDir, 'worktree', 'add', '-b', 'feat-empty-rebased', wtEmptyRebased)
    writeFileSync(join(wtRebased, 'rebased.txt'), 'rebased\n')
    runGit(wtRebased, 'add', 'rebased.txt')
    runGit(wtRebased, 'commit', '-m', 'Rebased commit')

    // Advance main so rebasing onto main creates a new commit for feat-rebased,
    // while 0-commit feat-empty-rebased simply moves its tip onto main.
    writeFileSync(join(mainDir, 'upstream.txt'), 'upstream\n')
    runGit(mainDir, 'add', 'upstream.txt')
    runGit(mainDir, 'commit', '-m', 'Advance main')

    runGit(wtRebased, 'rebase', 'main')
    runGit(mainDir, 'merge', '--ff-only', 'feat-rebased')

    runGit(wtEmptyRebased, 'rebase', 'main')

    runGit(mainDir, 'worktree', 'add', '-b', 'feat-reset', wtReset)
    writeFileSync(join(wtReset, 'reset.txt'), 'temp\n')
    runGit(wtReset, 'add', 'reset.txt')
    runGit(wtReset, 'commit', '-m', 'Discarded commit')
    runGit(wtReset, 'reset', '--hard', 'main')

    const topology = new Map((await gitApi.checkouts(mainDir)).map((item) => [item.branch, item]))
    expect(topology.get('feat-ff')).toMatchObject({ mergedIntoDefault: true, hasMergedCommits: true })
    expect(topology.get('feat-rebased')).toMatchObject({ mergedIntoDefault: true, hasMergedCommits: true })
    expect(topology.get('feat-empty-rebased')).toMatchObject({ mergedIntoDefault: true, hasMergedCommits: false })
    expect(topology.get('feat-reset')).toMatchObject({ mergedIntoDefault: true, hasMergedCommits: false })

    // Squash-merged and cherry-picked branches are never ancestors of main; their commits
    // still land there, so they must be detected as merged and settle.
    const wtSquashed = join(root, 'wt-squashed')
    const wtPicked = join(root, 'wt-picked')

    runGit(mainDir, 'worktree', 'add', '-b', 'feat-squashed', wtSquashed)
    writeFileSync(join(wtSquashed, 'squashed-a.txt'), 'a\n')
    runGit(wtSquashed, 'add', 'squashed-a.txt')
    runGit(wtSquashed, 'commit', '-m', 'Squashed part 1')
    writeFileSync(join(wtSquashed, 'squashed-b.txt'), 'b\n')
    runGit(wtSquashed, 'add', 'squashed-b.txt')
    runGit(wtSquashed, 'commit', '-m', 'Squashed part 2')

    runGit(mainDir, 'worktree', 'add', '-b', 'feat-picked', wtPicked)
    writeFileSync(join(wtPicked, 'picked.txt'), 'picked\n')
    runGit(wtPicked, 'add', 'picked.txt')
    runGit(wtPicked, 'commit', '-m', 'Picked commit')

    runGit(mainDir, 'merge', '--squash', 'feat-squashed')
    runGit(mainDir, 'commit', '-m', 'Squash feat-squashed')
    runGit(mainDir, 'cherry-pick', 'feat-picked')

    const squashedTopology = new Map((await gitApi.checkouts(mainDir)).map((item) => [item.branch, item]))
    const squashedSummary = squashedTopology.get('feat-squashed')!
    expect(squashedSummary).toMatchObject({ mergedIntoDefault: true, hasMergedCommits: true, unpushed: 0 })
    expect(isSettled(squashedSummary)).toBe(true)
    expect(worktreeSettledIndicator(squashedSummary)?.kind).toBe('merged')
    const pickedSummary = squashedTopology.get('feat-picked')!
    expect(pickedSummary).toMatchObject({ mergedIntoDefault: true, hasMergedCommits: true, unpushed: 0 })
    expect(isSettled(pickedSummary)).toBe(true)

    repos.close()
  }, 15_000)

  it('uses opengit.defaultBranch override (local and remote-only) for worktree status and falls back when stale', async () => {
    const root = makeTempDir('opengit-wt-override-')
    const remoteDir = join(root, 'remote.git')
    const mainDir = join(root, 'repo')
    const wtDevelop = join(root, 'wt-develop')
    const wtDevChild = join(root, 'wt-dev-child')
    const wtMainOnly = join(root, 'wt-main-only')

    mkdirSync(remoteDir, { recursive: true })
    runGit(remoteDir, 'init', '--bare', '-b', 'main')

    runGit(root, 'clone', remoteDir, mainDir)
    runGit(mainDir, 'checkout', '-b', 'main')
    writeFileSync(join(mainDir, 'README.md'), 'hello\n')
    runGit(mainDir, 'add', '-A')
    runGit(mainDir, 'commit', '-m', 'Initial commit')
    runGit(mainDir, 'push', '-u', 'origin', 'main')
    runGit(remoteDir, 'symbolic-ref', 'HEAD', 'refs/heads/main')
    runGit(mainDir, 'fetch', 'origin')
    runGit(mainDir, 'remote', 'set-head', 'origin', 'main')

    runGit(mainDir, 'worktree', 'add', '-b', 'feat-main-only', wtMainOnly)
    writeFileSync(join(wtMainOnly, 'main-only.txt'), 'main only\n')
    runGit(wtMainOnly, 'add', 'main-only.txt')
    runGit(wtMainOnly, 'commit', '-m', 'Main only commit')

    runGit(mainDir, 'worktree', 'add', '-b', 'develop', wtDevelop)
    writeFileSync(join(wtDevelop, 'develop.txt'), 'develop\n')
    runGit(wtDevelop, 'add', 'develop.txt')
    runGit(wtDevelop, 'commit', '-m', 'Develop commit')
    runGit(mainDir, 'push', '-u', 'origin', 'develop')

    runGit(mainDir, 'merge', '--no-ff', 'feat-main-only', '-m', 'Merge feat-main-only into main')
    runGit(mainDir, 'push', 'origin', 'main')

    runGit(mainDir, 'worktree', 'add', '-b', 'feat-on-develop', wtDevChild, 'develop')
    writeFileSync(join(wtDevChild, 'child.txt'), 'child\n')
    runGit(wtDevChild, 'add', 'child.txt')
    runGit(wtDevChild, 'commit', '-m', 'Child merged into develop')
    runGit(wtDevelop, 'merge', '--no-ff', 'feat-on-develop', '-m', 'Merge feat-on-develop into develop')
    runGit(wtDevelop, 'push', 'origin', 'develop')

    runGit(mainDir, 'config', '--local', 'opengit.defaultBranch', 'develop')

    const repos = new RepoManager(() => undefined)
    const gitApi = createGitApi({
      repos,
      onProgress: () => undefined,
      getIgnoredArtifactPatterns: async () => [...DEFAULT_IGNORED_ARTIFACT_PATTERNS],
    })

    const overrideMap = new Map((await gitApi.checkouts(mainDir)).map((item) => [item.branch, item]))
    expect(overrideMap.get('develop')).toMatchObject({
      defaultBranch: 'develop',
      mergedIntoDefault: true,
      hasMergedCommits: false,
      unpushed: 0,
    })
    expect(overrideMap.get('feat-on-develop')).toMatchObject({
      defaultBranch: 'develop',
      mergedIntoDefault: true,
      hasMergedCommits: true,
    })
    expect(overrideMap.get('feat-main-only')).toMatchObject({
      defaultBranch: 'develop',
      mergedIntoDefault: false,
      unpushed: 1,
    })

    // Remote-only override works when no local develop branch exists.
    runGit(mainDir, 'worktree', 'remove', wtDevelop)
    runGit(mainDir, 'branch', '-D', 'develop')
    const remoteOverrideMap = new Map((await gitApi.checkouts(mainDir)).map((item) => [item.branch, item]))
    expect(remoteOverrideMap.get('feat-on-develop')).toMatchObject({
      defaultBranch: 'develop',
      mergedIntoDefault: true,
      hasMergedCommits: true,
    })

    // Stale override silently falls back to origin/main.
    runGit(mainDir, 'config', '--local', 'opengit.defaultBranch', 'nonexistent')
    const staleMap = new Map((await gitApi.checkouts(mainDir)).map((item) => [item.branch, item]))
    expect(staleMap.get('feat-main-only')).toMatchObject({
      defaultBranch: 'main',
      mergedIntoDefault: true,
    })

    repos.close()
  }, 15_000)
})

describe('runningWorktreeAgentsWarning', () => {
  it('formats singular, plural, and combined agent session and chat warnings', () => {
    expect(runningWorktreeAgentsWarning({ agentSessions: 0, agentChats: 0 })).toBe('')
    expect(runningWorktreeAgentsWarning({ agentSessions: 1, agentChats: 0 })).toBe(
      'An AI agent session is currently running in this worktree and will be closed.',
    )
    expect(runningWorktreeAgentsWarning({ agentSessions: 2, agentChats: 0 })).toBe(
      '2 AI agent sessions are currently running in this worktree and will be closed.',
    )
    expect(runningWorktreeAgentsWarning({ agentSessions: 0, agentChats: 1 })).toBe(
      'An AI agent chat is currently running in this worktree and will be stopped and removed.',
    )
    expect(runningWorktreeAgentsWarning({ agentSessions: 0, agentChats: 2 })).toBe(
      '2 AI agent chats are currently running in this worktree and will be stopped and removed.',
    )
    expect(runningWorktreeAgentsWarning({ agentSessions: 1, agentChats: 1 })).toBe(
      '1 AI agent chat and 1 AI agent session are currently running in this worktree and will be stopped and removed.',
    )
    expect(runningWorktreeAgentsWarning({ agentSessions: 3, agentChats: 2 })).toBe(
      '2 AI agent chats and 3 AI agent sessions are currently running in this worktree and will be stopped and removed.',
    )
  })
})

describe('branchMatchesWorktreeName', () => {
  it('matches exact names and slash-normalized worktree names', () => {
    expect(branchMatchesWorktreeName('footer', 'footer')).toBe(true)
    expect(branchMatchesWorktreeName('feat/worktree-warn', 'feat-worktree-warn')).toBe(true)
    expect(branchMatchesWorktreeName('feat/nested/topic', 'feat-nested-topic')).toBe(true)
    expect(branchMatchesWorktreeName('feat\\topic', 'feat-topic')).toBe(true)
    expect(branchMatchesWorktreeName('main', 'feat-worktree-warn')).toBe(false)
    expect(branchMatchesWorktreeName('feat/other', 'feat-worktree-warn')).toBe(false)
    expect(branchMatchesWorktreeName('', 'feat-worktree-warn')).toBe(false)
    expect(branchMatchesWorktreeName('main', '')).toBe(false)
  })
})

describe('runningWorktreeCheckoutAgentsWarning', () => {
  it('formats singular, plural, and combined agent session and chat warnings for branch switches', () => {
    expect(runningWorktreeCheckoutAgentsWarning({ agentSessions: 0, agentChats: 0 })).toBe('')
    expect(runningWorktreeCheckoutAgentsWarning({ agentSessions: 1, agentChats: 0 })).toBe(
      'An AI agent session is currently running in this worktree; switching branches could disrupt its work.',
    )
    expect(runningWorktreeCheckoutAgentsWarning({ agentSessions: 2, agentChats: 0 })).toBe(
      '2 AI agent sessions are currently running in this worktree; switching branches could disrupt their work.',
    )
    expect(runningWorktreeCheckoutAgentsWarning({ agentSessions: 0, agentChats: 1 })).toBe(
      'An AI agent chat is currently running in this worktree; switching branches could disrupt its work.',
    )
    expect(runningWorktreeCheckoutAgentsWarning({ agentSessions: 0, agentChats: 2 })).toBe(
      '2 AI agent chats are currently running in this worktree; switching branches could disrupt their work.',
    )
    expect(runningWorktreeCheckoutAgentsWarning({ agentSessions: 1, agentChats: 1 })).toBe(
      '1 AI agent chat and 1 AI agent session are currently running in this worktree; switching branches could disrupt their work.',
    )
    expect(runningWorktreeCheckoutAgentsWarning({ agentSessions: 3, agentChats: 2 })).toBe(
      '2 AI agent chats and 3 AI agent sessions are currently running in this worktree; switching branches could disrupt their work.',
    )
  })
})
