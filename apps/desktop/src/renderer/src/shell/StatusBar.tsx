/** The status bar along the bottom of the window: the activity log, the shortcuts, the zoom and the version. */
import { Keyboard, ScrollText, ZoomIn } from 'lucide-react'
import { ZOOM_LEVELS } from '@shared/settings'
import { useApp } from '@renderer/state/appStore'
import { openDropup } from '@renderer/state/uiStore'
import { IconButton } from '@renderer/ui/Button'
import { shortcutLabel } from '@renderer/ui/Misc'
import { platform } from '@renderer/util/platform'
import { showAbout, showShortcuts } from './help'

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
  const os = platform()

  return (
    <footer className="og-statusbar" data-testid="status-bar">
      <div className="og-statusbar__spacer" />
      <IconButton icon={ScrollText} label="Activity log" tip="Activity log: what the app did, as it happened" size="sm" onClick={() => useApp.getState().showActivity()} />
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
