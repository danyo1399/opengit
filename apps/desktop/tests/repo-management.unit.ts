import { describe, expect, it } from 'vitest'
import type { Remote, WorkingTreeStatus } from '@opengit/core'
import { parseOpenTabs, snapshotOpenTabs } from '../src/shared/openTabs'
import {
  DRAWER_DEFAULT_WIDTH,
  DRAWER_MAX_WIDTH,
  DRAWER_MIN_MAIN_WIDTH,
  DRAWER_MIN_WIDTH,
  buildAllRepositories,
  clampDrawerWidth,
  loadRepoMgmtPrefs,
  matchesRepoFilter,
  parseRemoteMeta,
  saveRepoMgmtPrefs,
  summarizeWip,
} from '../src/renderer/src/util/repoManagement'

describe('parseRemoteMeta', () => {
  it('parses GitHub HTTPS and SSH remotes', () => {
    const https: Remote[] = [{ name: 'origin', fetchUrl: 'https://github.com/danyo1399/opengit.git', isDefault: true }]
    expect(parseRemoteMeta(https)).toEqual({
      owner: 'danyo1399',
      fullName: 'danyo1399/opengit',
      webUrl: 'https://github.com/danyo1399/opengit',
      forgeName: 'GitHub',
    })

    const ssh: Remote[] = [{ name: 'origin', fetchUrl: 'git@github.com:Cymonz/turborepo.git', isDefault: true }]
    expect(parseRemoteMeta(ssh)).toEqual({
      owner: 'Cymonz',
      fullName: 'Cymonz/turborepo',
      webUrl: 'https://github.com/Cymonz/turborepo',
      forgeName: 'GitHub',
    })
  })

  it('parses GitLab, Bitbucket, and Azure DevOps remotes', () => {
    expect(parseRemoteMeta([{ name: 'origin', fetchUrl: 'https://gitlab.com/acme/webapp.git', isDefault: true }])).toEqual({
      owner: 'acme',
      fullName: 'acme/webapp',
      webUrl: 'https://gitlab.com/acme/webapp',
      forgeName: 'GitLab',
    })

    expect(parseRemoteMeta([{ name: 'origin', fetchUrl: 'git@bitbucket.org:team/service.git', isDefault: true }])).toEqual({
      owner: 'team',
      fullName: 'team/service',
      webUrl: 'https://bitbucket.org/team/service',
      forgeName: 'Bitbucket',
    })

    expect(parseRemoteMeta([{ name: 'origin', fetchUrl: 'https://dev.azure.com/contoso/Core/_git/api', isDefault: true }])).toEqual({
      owner: 'contoso',
      fullName: 'Core/api',
      webUrl: 'https://dev.azure.com/contoso/Core/_git/api',
      forgeName: 'Azure DevOps',
    })
  })

  it('returns empty metadata when no remotes exist', () => {
    expect(parseRemoteMeta([])).toEqual({
      owner: '',
      fullName: '',
      webUrl: null,
      forgeName: null,
    })
  })
})

describe('summarizeWip', () => {
  it('groups file changes into added, modified, deleted, and conflicted counts', () => {
    expect(summarizeWip(null)).toBeNull()

    const clean: WorkingTreeStatus = {
      head: { type: 'branch', name: 'main', sha: 'abc' },
      files: [],
      clean: true,
      stagedCount: 0,
      unstagedCount: 0,
      untrackedCount: 0,
      conflictCount: 0,
    }
    expect(summarizeWip(clean)).toEqual({ added: 0, modified: 0, deleted: 0, conflicted: 0, total: 0 })

    const dirty: WorkingTreeStatus = {
      ...clean,
      clean: false,
      files: [
        { path: 'a.ts', indexStatus: '?', worktreeStatus: '?', kind: 'untracked', staged: false, unstaged: false, untracked: true, conflicted: false },
        { path: 'b.ts', indexStatus: 'A', worktreeStatus: ' ', kind: 'added', staged: true, unstaged: false, untracked: false, conflicted: false },
        { path: 'c.ts', indexStatus: ' ', worktreeStatus: 'M', kind: 'modified', staged: false, unstaged: true, untracked: false, conflicted: false },
        { path: 'd.ts', indexStatus: 'R', worktreeStatus: ' ', kind: 'renamed', staged: true, unstaged: false, untracked: false, conflicted: false },
        { path: 'e.ts', indexStatus: ' ', worktreeStatus: 'D', kind: 'deleted', staged: false, unstaged: true, untracked: false, conflicted: false },
        { path: 'f.ts', indexStatus: 'U', worktreeStatus: 'U', kind: 'conflicted', staged: false, unstaged: false, untracked: false, conflicted: true },
      ],
    }
    expect(summarizeWip(dirty)).toEqual({ added: 2, modified: 2, deleted: 1, conflicted: 1, total: 6 })
  })
})

describe('buildAllRepositories & matchesRepoFilter', () => {
  it('deduplicates across sources and sorts alphabetically', () => {
    const all = buildAllRepositories({
      open: [{ path: '/repos/zeta', name: 'zeta', tabId: 'repo:/repos/zeta' }],
      favorites: [{ path: '/repos/alpha', name: 'alpha', lastOpened: 1 }],
      recents: [
        { path: '/repos/zeta/', name: 'zeta', lastOpened: 2 },
        { path: '/repos/beta', name: 'beta', lastOpened: 3 },
      ],
      workspaces: [{ id: 'w1', name: 'Work', repoPaths: ['/repos/beta', '/repos/gamma'] }],
    })
    expect(all.map((entry) => entry.name)).toEqual(['alpha', 'beta', 'gamma', 'zeta'])
    expect(all.find((entry) => entry.name === 'zeta')?.tabId).toBe('repo:/repos/zeta')
  })

  it('matches multi-word queries against name, owner, branch, and path', () => {
    const entry = { path: '/src/danyo/opengit', name: 'opengit' }
    const info = {
      branch: 'feat/repo-mgmt',
      detached: false,
      ahead: 0,
      behind: 0,
      hasRemotes: true,
      owner: 'danyo1399',
      fullName: 'danyo1399/opengit',
      webUrl: 'https://github.com/danyo1399/opengit',
      forgeName: 'GitHub',
      wip: null,
      wipLoaded: false,
    }
    expect(matchesRepoFilter(entry, info, '')).toBe(true)
    expect(matchesRepoFilter(entry, info, 'danyo1399 repo-mgmt')).toBe(true)
    expect(matchesRepoFilter(entry, info, 'opengit main')).toBe(false)
  })
})

describe('openTabs repo-management persistence', () => {
  it('round-trips repo-management as activeTab', () => {
    const repoA = { id: 'repo:/a', kind: 'repo' as const, repoPath: '/a' }
    const repoMgmt = { id: 'repo-management', kind: 'repo-management' as const }

    const snap = snapshotOpenTabs([repoA, repoMgmt], repoMgmt.id, null)
    expect(snap).toEqual({ repoPaths: ['/a'], activeTab: { kind: 'repo-management' } })
    expect(parseOpenTabs(snap)).toEqual({ repoPaths: ['/a'], activeTab: { kind: 'repo-management' } })

    // When no repo tabs remain, repo-management is not stored as activeTab.
    expect(snapshotOpenTabs([repoMgmt], repoMgmt.id, snap.activeTab)).toEqual({ repoPaths: [], activeTab: null })
  })
})

describe('drawer width clamping and prefs persistence', () => {
  it('clamps drawer width within bounds and available container width', () => {
    expect(clampDrawerWidth(540)).toBe(540)
    expect(clampDrawerWidth(480.6)).toBe(481)
    expect(clampDrawerWidth(120)).toBe(DRAWER_MIN_WIDTH)
    expect(clampDrawerWidth(5000)).toBe(DRAWER_MAX_WIDTH)
    expect(clampDrawerWidth(900, 1000)).toBe(1000 - DRAWER_MIN_MAIN_WIDTH)
    expect(clampDrawerWidth(500, 400)).toBe(DRAWER_MIN_WIDTH)
    expect(clampDrawerWidth(Number.NaN)).toBe(DRAWER_DEFAULT_WIDTH)
    expect(clampDrawerWidth(Number.POSITIVE_INFINITY)).toBe(DRAWER_DEFAULT_WIDTH)
  })

  it('persists and validates drawerWidth in localStorage preferences', () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    const store = new Map<string, string>()
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
          store.set(key, value)
        },
        removeItem: (key: string) => {
          store.delete(key)
        },
      },
    })

    try {
      expect(loadRepoMgmtPrefs().drawerWidth).toBeNull()

      saveRepoMgmtPrefs({
        showWipSummary: true,
        collapsedSections: [],
        hiddenSections: [],
        sectionColors: {},
        drawerWidth: 680,
      })
      expect(loadRepoMgmtPrefs().drawerWidth).toBe(680)

      store.set(
        'opengit.repo-management.prefs',
        JSON.stringify({ drawerWidth: 100 }),
      )
      expect(loadRepoMgmtPrefs().drawerWidth).toBe(DRAWER_MIN_WIDTH)

      store.set(
        'opengit.repo-management.prefs',
        JSON.stringify({ drawerWidth: 'wide' }),
      )
      expect(loadRepoMgmtPrefs().drawerWidth).toBeNull()
    } finally {
      if (original) Object.defineProperty(globalThis, 'localStorage', original)
      else Reflect.deleteProperty(globalThis, 'localStorage')
    }
  })
})
