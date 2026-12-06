/** The status bar along the bottom of the window: the repository sync button, the activity log, the shortcuts, the zoom and the version. */
import { useState } from 'react'
import { Keyboard, RefreshCw, ScrollText, ZoomIn } from 'lucide-react'
import { useStore, type StoreApi } from 'zustand'
import type { Remote, WorkingTreeStatus } from '@opengit/core'
import { ZOOM_LEVELS } from '@shared/settings'
import { syncRepository } from '@renderer/state/actions/remote'
import { useActivity } from '@renderer/state/activityStore'
import { useApp } from '@renderer/state/appStore'
import type { RepoState } from '@renderer/state/repoStore'
import { openDropup } from '@renderer/state/uiStore'
import { IconButton } from '@renderer/ui/Button'
import { shortcutLabel } from '@renderer/ui/Misc'
import { cx } from '@renderer/util/cx'
import { aheadBehind } from '@renderer/util/format'
import { platform } from '@renderer/util/platform'
import { showAbout, showShortcuts } from './help'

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
      {repoStore && activeRepoPath && <RepoSyncButton key={activeRepoPath} store={repoStore} />}
      <div className="og-statusbar__spacer" />
      <span className="og-statusbar__activity">
        <IconButton icon={ScrollText} label="Activity log" tip={activityTip} size="sm" onClick={() => useApp.getState().showActivity()} />
        {unseenErrors > 0 && <span className="og-statusbar__dot" data-testid="activity-error-dot" aria-hidden />}
      </span>
      <IconButton icon={Keyboard} label="Keyboard shortcuts" tip={`Keyboard Shortcuts (${shortcutLabel('Mod+/', os)})`} size="sm" onClick={showShortcuts} />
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
        <button type="button" className="og-statusbar__item og-statusbar__version mono" data-tip="About opengit" onClick={() => showAbout(info)} data-testid="status-version">
          {info.version}
        </button>
      )}
    </footer>
  )
}
