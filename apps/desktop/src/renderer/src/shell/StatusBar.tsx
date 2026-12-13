/** The status bar along the bottom of the window: the repository sync button, the activity log, the shortcuts, the GitHub link, the zoom and the version. */
import { useState, type MouseEvent as ReactMouseEvent } from 'react'
import { Copy, ExternalLink, Keyboard, Radio, RefreshCw, ScrollText, Square, ZoomIn } from 'lucide-react'
import { useStore, type StoreApi } from 'zustand'
import type { Remote, WorkingTreeStatus } from '@opengit/core'
import { OPENGIT_GITHUB_URL } from '@shared/aboutInfo'
import { ZOOM_LEVELS } from '@shared/settings'
import { api, errorMessage } from '@renderer/api/client'
import { buildPreviewUrl, isHtmlPath } from '@renderer/components/code/htmlUtils'
import { liveServerForRepo, startLiveServer, stopLiveServer } from '@renderer/state/actions/liveServer'
import { syncRepository } from '@renderer/state/actions/remote'
import { copyText } from '@renderer/state/actions/repository'
import { useActivity } from '@renderer/state/activityStore'
import { useApp } from '@renderer/state/appStore'
import type { RepoState } from '@renderer/state/repoStore'
import { openDropup, toast } from '@renderer/state/uiStore'
import { IconButton } from '@renderer/ui/Button'
import { shortcutLabel } from '@renderer/ui/Misc'
import { cx } from '@renderer/util/cx'
import { aheadBehind } from '@renderer/util/format'
import { platform } from '@renderer/util/platform'
import { showAbout, showShortcuts } from './help'

export { OPENGIT_GITHUB_URL }

/** GitHub Octocat mark sized to match `.og-icon-btn--sm` icons. */
function GitHubMark() {
  return (
    <svg className="og-btn__icon" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
    </svg>
  )
}

/** Tooltip text for the footer repository sync button. */
export function syncTooltip({
  syncing,
  remotes,
  branch,
  shortcut,
}: {
  syncing: boolean
  remotes: readonly Remote[]
  branch: WorkingTreeStatus['branch'] | undefined
  shortcut: string
}): string {
  if (syncing) return 'Syncing repository…'
  const base =
    remotes.length === 0
      ? 'Sync: refresh repository'
      : remotes.length === 1
        ? `Sync: fetch ${remotes[0].name} and update repository`
        : 'Sync: fetch all remotes and update repository'
  const lines = [`${base} (${shortcut})`]
  if (branch?.upstream && !branch.gone && (branch.ahead > 0 || branch.behind > 0)) {
    const counts = [branch.ahead > 0 ? `${branch.ahead} ahead` : '', branch.behind > 0 ? `${branch.behind} behind` : '']
      .filter(Boolean)
      .join(', ')
    lines.push(`${counts} ${branch.upstream}`)
  }
  return lines.join('\n')
}

/** Sync button on the left of the status bar for the active repository tab. */
function RepoSyncButton({ store }: { store: StoreApi<RepoState> }) {
  const repoPath = useStore(store, (state) => state.path)
  const loaded = useStore(store, (state) => state.loaded)
  const remotes = useStore(store, (state) => state.remotes)
  const branch = useStore(store, (state) => state.status?.branch)
  const busy = useApp((state) => state.busy[repoPath])
  const [syncing, setSyncing] = useState(false)

  const isSpinning = syncing || busy === 'Fetching'
  const tracking = branch?.upstream && !branch.gone && (branch.ahead > 0 || branch.behind > 0) ? aheadBehind(branch.ahead, branch.behind) : ''
  const tip = syncTooltip({ syncing: isSpinning, remotes, branch, shortcut: shortcutLabel('Mod+L', platform()) })

  const onSync = async () => {
    if (isSpinning || !loaded) return
    setSyncing(true)
    try {
      await syncRepository(store)
    } finally {
      setSyncing(false)
    }
  }

  return (
    <button
      type="button"
      className={cx('og-statusbar__item og-statusbar__sync', isSpinning && 'og-statusbar__sync--spinning')}
      aria-label={isSpinning ? 'Syncing repository' : 'Sync repository'}
      aria-busy={isSpinning || undefined}
      data-tip={tip}
      data-testid="status-sync"
      disabled={!loaded || isSpinning}
      onClick={() => void onSync()}
    >
      <RefreshCw aria-hidden />
      {tracking && <span className="og-statusbar__counts mono">{tracking}</span>}
    </button>
  )
}

/** Built-in Live Server toggle on the left of the status bar for the active repository tab. */
function LiveServerButton({ store }: { store: StoreApi<RepoState> }) {
  const repoPath = useStore(store, (state) => state.path)
  const view = useStore(store, (state) => state.view)
  const liveServer = useApp((state) => liveServerForRepo(state.liveServers, repoPath))
  const [busy, setBusy] = useState(false)

  const activeHtmlFile = view?.kind === 'file' && !view.rev && isHtmlPath(view.path) ? view.path : undefined

  const onToggle = async () => {
    if (busy) return
    setBusy(true)
    try {
      if (liveServer) await stopLiveServer(repoPath)
      else await startLiveServer(repoPath, { openInBrowser: true, filePath: activeHtmlFile })
    } finally {
      setBusy(false)
    }
  }

  const onContextMenu = (event: ReactMouseEvent<HTMLButtonElement>) => {
    if (!liveServer) return
    event.preventDefault()
    const targetUrl = activeHtmlFile ? buildPreviewUrl(liveServer.url, activeHtmlFile) : liveServer.url
    openDropup(event.currentTarget, [
      {
        label: 'Open in browser',
        icon: <ExternalLink />,
        onSelect: () => void api.app.openExternal(targetUrl).catch((error: unknown) => toast('error', 'Could not open in browser', errorMessage(error))),
      },
      {
        label: 'Copy URL',
        icon: <Copy />,
        onSelect: () => void copyText(targetUrl, 'URL'),
      },
      { type: 'separator' },
      {
        label: 'Stop Live Server',
        icon: <Square />,
        onSelect: () => void stopLiveServer(repoPath),
      },
    ])
  }

  const tip = liveServer
    ? `Live Server running at ${liveServer.url}\nClick to stop · Right-click for options`
    : 'Start built-in Live Server on 127.0.0.1'

  return (
    <button
      type="button"
      className={cx('og-statusbar__item og-statusbar__live', liveServer && 'og-statusbar__live--active')}
      aria-label={liveServer ? `Stop Live Server (Port ${liveServer.port})` : 'Go Live'}
      aria-pressed={Boolean(liveServer)}
      aria-busy={busy || undefined}
      data-tip={tip}
      data-testid="status-live-server"
      disabled={busy}
      onClick={() => void onToggle()}
      onContextMenu={onContextMenu}
    >
      {liveServer && <span className="og-statusbar__live-dot" aria-hidden />}
      <Radio aria-hidden />
      <span className={cx(liveServer && 'mono')}>{liveServer ? `Port: ${liveServer.port}` : 'Go Live'}</span>
    </button>
  )
}

/** The zooms, largest first, the one the window is at checked. */
function openZoomMenu(anchor: HTMLElement): void {
  const app = useApp.getState()
  const current = app.settings.zoom
  openDropup(
    anchor,
    [...ZOOM_LEVELS].reverse().map((zoom) => ({
      label: `${zoom}%`,
      checked: zoom === current,
      onSelect: () => void app.updateSettings({ zoom }),
    })),
  )
}

export function StatusBar() {
  const zoom = useApp((state) => state.settings.zoom)
  const info = useApp((state) => state.info)
  const tabs = useApp((state) => state.tabs)
  const activeId = useApp((state) => state.activeTabId)
  const activeTab = tabs.find((tab) => tab.id === activeId) ?? null
  const activeRepoPath = activeTab?.kind === 'repo' ? activeTab.repoPath : null
  const repoStore = useApp((state) => (activeRepoPath ? state.repoStores[activeRepoPath] : undefined))
  const unseenErrors = useActivity((state) => state.unseenErrors)
  const os = platform()
  const activityTip =
    unseenErrors > 0
      ? `Activity log: ${unseenErrors} new ${unseenErrors === 1 ? 'error' : 'errors'}`
      : 'Activity log: what the app did, as it happened'

  return (
    <footer className="og-statusbar" data-testid="status-bar">
      {repoStore && activeRepoPath && (
        <>
          <RepoSyncButton key={activeRepoPath} store={repoStore} />
          <LiveServerButton key={`live:${activeRepoPath}`} store={repoStore} />
        </>
      )}
      <div className="og-statusbar__spacer" />
      <span className="og-statusbar__activity">
        <IconButton icon={ScrollText} label="Activity log" tip={activityTip} size="sm" onClick={() => useApp.getState().showActivity()} />
        {unseenErrors > 0 && <span className="og-statusbar__dot" data-testid="activity-error-dot" aria-hidden />}
      </span>
      <IconButton icon={Keyboard} label="Keyboard shortcuts" tip={`Keyboard Shortcuts (${shortcutLabel('Mod+/', os)})`} size="sm" onClick={showShortcuts} />
      <a
        href={OPENGIT_GITHUB_URL}
        target="_blank"
        rel="noreferrer"
        draggable={false}
        className="og-icon-btn og-icon-btn--sm"
        aria-label="GitHub repository"
        data-tip="GitHub repository"
        data-testid="status-github"
        onClick={(event) => {
          event.preventDefault()
          void api.app.openExternal(OPENGIT_GITHUB_URL)
        }}
      >
        <GitHubMark />
      </a>
      <button
        type="button"
        className="og-statusbar__item"
        aria-label={`Zoom: ${zoom}%`}
        aria-haspopup="menu"
        data-tip={`Zoom (${shortcutLabel('Mod+=', os)} and ${shortcutLabel('Mod+-', os)})`}
        onClick={(event) => openZoomMenu(event.currentTarget)}
        data-testid="status-zoom"
      >
        <ZoomIn aria-hidden />
        {zoom}%
      </button>
      {info && (
        <button type="button" className="og-statusbar__item og-statusbar__version mono" data-tip={`About ${info.appName || 'opengit'}`} onClick={() => showAbout(info)} data-testid="status-version">
          {info.version}
        </button>
      )}
    </footer>
  )
}
