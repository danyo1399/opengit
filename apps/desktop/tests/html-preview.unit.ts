import { readFileSync } from 'node:fs'
import path from 'node:path'
import type { FileChange } from '@opengit/core'
import type { StoreApi } from 'zustand'
import { describe, expect, it, vi } from 'vitest'
import type { RepoState } from '@renderer/state/repoStore'
import { buildPreviewUrl, HTML_IFRAME_SANDBOX, isHtmlPath } from '@renderer/components/code/htmlUtils'

vi.mock('@renderer/api/client', () => ({ api: {}, errorMessage: (error: Error) => error.message }))
vi.mock('@renderer/state/appStore', () => ({
  useApp: {
    getState: () => ({ settings: { editor: '' }, liveServers: {} }),
    setState: vi.fn(),
  },
}))
vi.mock('@renderer/state/actions', () => ({
  copyText: vi.fn(),
  deleteEntry: vi.fn(),
  deleteFile: vi.fn(),
  discardPaths: vi.fn(),
  duplicateEntry: vi.fn(),
  exportWorkingTreePatch: vi.fn(),
  ignoreFile: vi.fn(),
  ignoreFolder: vi.fn(),
  moveEntry: vi.fn(),
  newFile: vi.fn(),
  openFileInDiffTool: vi.fn(),
  openInTerminal: vi.fn(),
  renameEntry: vi.fn(),
  runOperation: vi.fn(),
  saveWorkingTreePatch: vi.fn(),
  stagePaths: vi.fn(),
  stashPaths: vi.fn(),
  unstagePaths: vi.fn(),
}))
vi.mock('@renderer/state/actions/github', () => ({ openProposal: vi.fn() }))
vi.mock('@renderer/state/actions/worktrees', () => ({
  findWorktreeInCommitGraph: vi.fn(),
  removeWorktree: vi.fn(),
  removeWorktreeAndDeleteBranch: vi.fn(),
  resolveWorktreeSha: vi.fn(),
}))
vi.mock('@renderer/ui/confirm', () => ({ confirm: vi.fn(async () => true) }))
vi.mock('@renderer/ui/prompt', () => ({ prompt: vi.fn(async () => null) }))

const { fileMenu, workingTreeFileMenu } = await import('@renderer/state/actions/fileMenus')

function makeStore(): StoreApi<RepoState> {
  const state = {
    path: '/repo',
    status: {
      head: { type: 'branch', name: 'main', sha: '1'.repeat(40) },
      clean: false,
      files: [],
    },
    addChatContext: vi.fn(),
    openView: vi.fn(),
  } as unknown as RepoState
  return { getState: () => state } as StoreApi<RepoState>
}

function makeChange(filePath: string): FileChange {
  return {
    path: filePath,
    indexStatus: ' ',
    worktreeStatus: 'M',
    kind: 'modified',
    staged: false,
    unstaged: true,
    untracked: false,
    conflicted: false,
  }
}

describe('htmlUtils', () => {
  it('detects .html and .htm paths case-insensitively and rejects unrelated extensions', () => {
    expect(isHtmlPath('index.html')).toBe(true)
    expect(isHtmlPath('page.htm')).toBe(true)
    expect(isHtmlPath('public/INDEX.HTML')).toBe(true)
    expect(isHtmlPath('nested/legacy.HTM')).toBe(true)

    expect(isHtmlPath('index.xhtml')).toBe(false)
    expect(isHtmlPath('README.md')).toBe(false)
    expect(isHtmlPath('index.html.bak')).toBe(false)
    expect(isHtmlPath('html')).toBe(false)
    expect(isHtmlPath('styles.css')).toBe(false)
  })

  it('builds properly encoded preview URLs from base URL and relative paths', () => {
    expect(buildPreviewUrl('http://127.0.0.1:5500', 'index.html')).toBe('http://127.0.0.1:5500/index.html')
    expect(buildPreviewUrl('http://127.0.0.1:5500/', '/docs/getting started/page #1.html')).toBe(
      'http://127.0.0.1:5500/docs/getting%20started/page%20%231.html',
    )
    expect(buildPreviewUrl('http://127.0.0.1:5500', 'sub\\dir\\demo%20.htm')).toBe(
      'http://127.0.0.1:5500/sub/dir/demo%2520.htm',
    )
    expect(buildPreviewUrl('http://127.0.0.1:5500/', '')).toBe('http://127.0.0.1:5500/')
  })

  it('keeps iframe sandbox isolated without top-level navigation permissions', () => {
    const tokens = HTML_IFRAME_SANDBOX.split(/\s+/)
    expect(tokens).toEqual(
      expect.arrayContaining([
        'allow-scripts',
        'allow-same-origin',
        'allow-forms',
        'allow-modals',
        'allow-popups',
        'allow-popups-to-escape-sandbox',
      ]),
    )
    expect(tokens).not.toContain('allow-top-navigation')
    expect(tokens).not.toContain('allow-top-navigation-by-user-activation')
  })

  it('allows loopback frames in renderer/index.html CSP without wildcard origins', () => {
    const indexHtml = readFileSync(path.resolve(import.meta.dirname, '../src/renderer/index.html'), 'utf8')
    const cspMatch = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(indexHtml)
    expect(cspMatch).not.toBeNull()
    const csp = cspMatch![1]
    const frameSrc = csp
      .split(';')
      .map((part) => part.trim())
      .find((part) => part.startsWith('frame-src '))
    expect(frameSrc).toBeDefined()
    expect(frameSrc).toContain('http://127.0.0.1:*')
    expect(frameSrc).not.toMatch(/(^|\s)\*(\s|$)/)
  })
})

describe('HTML Live Server menu items', () => {
  it('offers "Open with Live Server" only for HTML files in fileMenu and workingTreeFileMenu', () => {
    const store = makeStore()

    const htmlFileLabels = fileMenu(store, makeChange('public/index.html'), 'unstaged').map((item) => item.label)
    expect(htmlFileLabels).toContain('Open in default app')
    expect(htmlFileLabels).toContain('Open with Live Server')

    const tsFileLabels = fileMenu(store, makeChange('src/main.ts'), 'unstaged').map((item) => item.label)
    expect(tsFileLabels).toContain('Open in default app')
    expect(tsFileLabels).not.toContain('Open with Live Server')

    const wtHtmlLabels = workingTreeFileMenu(store, 'demo.htm').map((item) => item.label)
    expect(wtHtmlLabels).toContain('Open in default app')
    expect(wtHtmlLabels).toContain('Open with Live Server')

    const wtMdLabels = workingTreeFileMenu(store, 'README.md').map((item) => item.label)
    expect(wtMdLabels).toContain('Open in default app')
    expect(wtMdLabels).not.toContain('Open with Live Server')
  })
})
