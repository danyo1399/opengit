/**
 * The built-in terminal panel: a row of tabs, one shell each, under the commit graph.
 * The main process owns the shells; this only draws what they print and forwards what is typed.
 */
import { useEffect, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent } from 'react'
import { FitAddon } from '@xterm/addon-fit'
import { Terminal, type ITheme } from '@xterm/xterm'
import { ChevronDown, Plus, X } from 'lucide-react'
import { api } from '@renderer/api/client'
import { addTerminal, closeTerminal, hideTerminal } from '@renderer/state/actions/terminal'
import { useApp } from '@renderer/state/appStore'
import { TERMINAL_SHORTCUTS, matchShortcut } from '@renderer/util/shortcuts'
import { useRepo, useRepoStore, type TerminalTab } from '@renderer/state/repoStore'
import { openMenuAt } from '@renderer/state/uiStore'
import { cx } from '@renderer/util/cx'
import { shellPath } from '@renderer/util/paths'
import { IconButton } from '@renderer/ui/Button'
import '@xterm/xterm/css/xterm.css'
import './TerminalPanel.css'

const HEIGHT_KEY = 'opengit.terminal-height'
const DEFAULT_HEIGHT = 260
const MIN_HEIGHT = 100

function readHeight(): number {
  try {
    const saved = JSON.parse(localStorage.getItem(HEIGHT_KEY) ?? 'null') as unknown
    return typeof saved === 'number' && saved >= MIN_HEIGHT ? saved : DEFAULT_HEIGHT
  } catch {
    return DEFAULT_HEIGHT
  }
}

/** The theme's own colours and typeface, as xterm needs them. */
function appearance(): { theme: ITheme; fontFamily: string; fontSize: number } {
  const style = getComputedStyle(document.documentElement)
  const token = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback
  const ink = token('--text', '#d6dae3')
  const paper = token('--bg-input', '#1a1d24')
  const faint = token('--text-faint', '#6b7487')
  const color = (name: string, fallback: string) => token(name, fallback)
  return {
    fontFamily: token('--font-mono', 'Menlo, monospace'),
    fontSize: Number.parseFloat(token('--font-size-mono', '12px')) || 12,
    theme: {
      background: paper,
      foreground: ink,
      cursor: ink,
      cursorAccent: paper,
      selectionBackground: 'rgba(125, 165, 215, 0.38)',
      black: '#2a2f3a',
      red: color('--danger', '#ef6a62'),
      green: color('--success', '#58c26a'),
      yellow: color('--warning', '#e8b64c'),
      blue: color('--accent', '#3d9bf5'),
      magenta: '#c678dd',
      cyan: '#56b6c2',
      white: ink,
      brightBlack: faint,
      brightRed: color('--danger', '#ef6a62'),
      brightGreen: color('--success', '#58c26a'),
      brightYellow: color('--warning', '#e8b64c'),
      brightBlue: color('--accent', '#3d9bf5'),
      brightMagenta: '#d19cec',
      brightCyan: '#7fd4e0',
      brightWhite: ink,
    },
  }
}

/**
 * Paste the clipboard into a terminal as a terminal window does: copied files
 * as their paths, text as it is, and an image with no text (a screenshot) as
 * the path of a temporary copy. An image that comes with text, as a cell
 * copied from a spreadsheet does, is only another form of the text.
 * `text` is the clipboard's text where the caller already has it.
 */
async function pasteClipboard(terminal: Terminal, text?: string): Promise<void> {
  const windows = useApp.getState().info?.platform === 'win32'
  const plain = text ?? (await navigator.clipboard.readText().catch(() => ''))
  const files = await api.terminal.clipboardFiles(!plain).catch(() => [])
  const pasted = files.length ? files.map((file) => shellPath(file, windows)).join(' ') : plain
  if (pasted) terminal.paste(pasted)
}

/** One shell. It keeps drawing, and so keeps its output, while another tab is on show. */
function TerminalView({ tab, onShow }: { tab: TerminalTab; onShow: boolean }) {
  const host = useRef<HTMLDivElement>(null)
  const term = useRef<Terminal | null>(null)
  const fit = useRef<FitAddon | null>(null)
  const theme = useApp((state) => state.settings.theme)
  const uiScale = useApp((state) => state.settings.uiScale)

  // Fit to the space there is now, and tell the shell.
  const resize = () => {
    const terminal = term.current
    if (!terminal || !fit.current || !onShow || !host.current?.clientWidth) return
    fit.current.fit()
    api.terminal.resize(tab.id, terminal.cols, terminal.rows)
  }

  useEffect(() => {
    if (!host.current) return
    const { theme: colors, fontFamily, fontSize } = appearance()
    const terminal = new Terminal({ cursorBlink: true, scrollback: 10_000, lineHeight: 1.3, fontFamily, fontSize, theme: colors, rightClickSelectsWord: false })
    const fitter = new FitAddon()
    terminal.loadAddon(fitter)
    terminal.open(host.current)
    term.current = terminal
    fit.current = fitter

    // The keys that work the terminal panel and the tabs belong to the app, not to the shell: leave them to it.
    const mac = useApp.getState().info?.platform === 'darwin'
    terminal.attachCustomKeyEventHandler((event) => {
      if (event.type !== 'keydown') return true
      const shortcut = matchShortcut(event, mac)
      if (shortcut && TERMINAL_SHORTCUTS.has(shortcut.id)) return false
      // Outside macOS the browser does not copy and paste for a terminal; Ctrl+Shift+C and V do.
      if (mac || !event.ctrlKey || !event.shiftKey) return true
      if (event.code === 'KeyC' && terminal.hasSelection()) {
        void navigator.clipboard.writeText(terminal.getSelection())
        return false
      }
      if (event.code === 'KeyV') {
        void pasteClipboard(terminal)
        return false
      }
      return true
    })

    // The page's own paste hands xterm the clipboard's text only: a copied file or image would paste nothing, or just a name.
    const paste = (event: ClipboardEvent) => {
      const data = event.clipboardData
      if (!data) return
      const text = data.getData('text/plain')
      if (text && !data.types.includes('Files')) return
      event.preventDefault()
      event.stopImmediatePropagation()
      void pasteClipboard(terminal, text)
    }
    const element = host.current
    element.addEventListener('paste', paste, true)

    const input = terminal.onData((data) => api.terminal.write(tab.id, data))
    const stop = [
      window.opengit.on('terminal:data', ({ id, data }) => {
        if (id === tab.id) terminal.write(data)
      }),
      window.opengit.on('terminal:exit', ({ id, exitCode }) => {
        if (id !== tab.id) return
        // The app notes the end itself (see App.tsx), closing the tab when the shell ended cleanly.
        terminal.write(`\x1b[90m[Process exited with code ${exitCode}]\x1b[0m\r\n`)
      }),
    ]
    const observer = new ResizeObserver(resize)
    observer.observe(host.current)
    requestAnimationFrame(resize)
    return () => {
      observer.disconnect()
      element.removeEventListener('paste', paste, true)
      input.dispose()
      for (const off of stop) off()
      terminal.dispose()
      term.current = null
    }
    // The shell is bound to the tab, not to how the panel looks.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.id])

  // The theme and the type size can change under a running shell.
  useEffect(() => {
    const terminal = term.current
    if (!terminal) return
    const { theme: colors, fontFamily, fontSize } = appearance()
    terminal.options.theme = colors
    terminal.options.fontFamily = fontFamily
    terminal.options.fontSize = fontSize
    resize()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [theme, uiScale])

  // Coming on show: fit again, since the space may have changed, and take the keys.
  useEffect(() => {
    if (!onShow) return
    requestAnimationFrame(() => {
      resize()
      term.current?.focus()
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onShow])

  const menu = (event: ReactMouseEvent) => {
    event.preventDefault()
    const terminal = term.current
    if (!terminal) return
    openMenuAt(event.clientX, event.clientY, [
        {
          label: 'Copy',
          disabled: !terminal.hasSelection(),
          onSelect: () => void navigator.clipboard.writeText(terminal.getSelection()),
        },
        {
          label: 'Paste',
          onSelect: () => void pasteClipboard(terminal),
        },
        { type: 'separator' },
        {
          label: 'Clear',
          onSelect: () => {
            terminal.clear()
            terminal.focus()
          },
        },
      ])
  }

  return <div ref={host} className={cx('og-terminal__view', !onShow && 'og-terminal__view--off')} data-testid="terminal-view" data-terminal={tab.id} onContextMenu={menu} />
}

/** The panel: its tabs on top, the shell on show below them, and an edge to drag for height. */
export function TerminalPanel({ hidden }: { hidden: boolean }) {
  const store = useRepoStore()
  const tabs = useRepo((state) => state.terminals)
  const active = useRepo((state) => state.activeTerminal)
  const [height, setHeight] = useState(readHeight)
  const lastY = useRef(0)
  const [dragging, setDragging] = useState(false)

  const dragTo = (y: number) =>
    setHeight((current) => {
      // Dragging the edge up makes the panel taller, but never taller than the window allows.
      const next = Math.min(Math.round(window.innerHeight * 0.8), Math.max(MIN_HEIGHT, current + (lastY.current - y)))
      lastY.current = y
      localStorage.setItem(HEIGHT_KEY, JSON.stringify(next))
      return next
    })

  return (
    <section
      className={cx('og-terminal', hidden && 'og-terminal--hidden', dragging && 'og-terminal--dragging')}
      style={{ '--og-terminal-height': `${height}px` } as CSSProperties}
      data-testid="terminal-panel"
      aria-label="Terminal"
      aria-hidden={hidden}
    >
      {!hidden && (
        <div
          className="og-terminal__edge"
          role="separator"
          aria-orientation="horizontal"
          aria-label="Resize the terminal"
          onPointerDown={(event) => {
            event.preventDefault()
            lastY.current = event.clientY
            setDragging(true)
            event.currentTarget.setPointerCapture(event.pointerId)
          }}
          onPointerMove={(event) => dragging && dragTo(event.clientY)}
          onPointerUp={() => setDragging(false)}
          onPointerCancel={() => setDragging(false)}
        />
      )}
      <header className="og-terminal__tabs">
        {tabs.map((tab) => (
          <div key={tab.id} className={cx('og-terminal__tab', tab.id === active && 'og-terminal__tab--active')} data-testid="terminal-tab">
            <button
              type="button"
              className="og-terminal__select"
              disabled={tab.id === active}
              // Showing a tab gives it the keys, see `onShow` below.
              onClick={() => store.setState({ activeTerminal: tab.id })}
            >
              {tab.title}
              {tab.exitCode !== null && <span className="og-terminal__exited">exited</span>}
            </button>
            <button
              type="button"
              className="og-terminal__close"
              aria-label={`Close ${tab.title}`}
              data-testid="terminal-tab-close"
              onClick={() => closeTerminal(store, tab.id)}
            >
              <X className="og-btn__icon" aria-hidden />
            </button>
          </div>
        ))}
        <IconButton icon={Plus} label="New terminal" size="sm" onClick={() => void addTerminal(store)} data-testid="terminal-new" />
        <span className="og-terminal__spacer" />
        <IconButton
          icon={ChevronDown}
          label="Hide terminal"
          tip="Hide the terminal. Its shells go on running."
          size="sm"
          onClick={() => hideTerminal(store)}
          data-testid="terminal-hide"
        />
      </header>
      <div className="og-terminal__body">
        {tabs.map((tab) => (
          <TerminalView key={tab.id} tab={tab} onShow={!hidden && tab.id === active} />
        ))}
      </div>
    </section>
  )
}
