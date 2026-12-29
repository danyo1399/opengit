/**
 * The built-in terminal panel: a row of tabs, one shell each, under the commit graph.
 * The main process owns the shells; this only draws what they print and forwards what is typed.
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent } from 'react'
import { FitAddon } from '@xterm/addon-fit'
import { Terminal, type ITheme } from '@xterm/xterm'
import { ChevronDown, Maximize2, Minimize2, Plus, X } from 'lucide-react'
import { promptsForRepo, terminalPromptPasteText } from '@shared/prompts'
import { resolveRepoDisplayName } from '@shared/settings'
import { api } from '@renderer/api/client'
import { renameAgentSession } from '@renderer/state/actions/agents'
import { addTerminalSelectionToChat } from '@renderer/state/actions/chatContext'
import { openPromptDialog } from '@renderer/state/actions/prompts'
import { addTerminal, closeTerminal, hideTerminal, toggleTerminalMaximized } from '@renderer/state/actions/terminal'
import { useApp, type Tab } from '@renderer/state/appStore'
import { usePrompts } from '@renderer/state/promptsStore'
import { TERMINAL_SHORTCUTS, ZOOM_SHORTCUTS, matchShortcut } from '@renderer/util/shortcuts'
import { isWorktreeTerminal, useRepo, useRepoStore, type TerminalTab } from '@renderer/state/repoStore'
import { openMenuAt, useUi } from '@renderer/state/uiStore'
import { readClipboardText, writeClipboardText } from '@renderer/util/clipboard'
import { cx } from '@renderer/util/cx'
import { openExternalUrl } from '@renderer/util/externalLinks'
import { baseName } from '@renderer/util/format'
import { platform } from '@renderer/util/platform'
import { buildPromptsSubmenu } from '@renderer/util/promptMenu'
import { keptTerminal, takeBufferedTerminalOutput, type KeptTerminal } from './keptTerminals'
import { buildTerminalContextMenu } from './terminalContextMenu'
import { createTerminalLinks } from './terminalLinks'
import { shellPath } from '@renderer/util/paths'
import { agentTerminalLabel } from '@renderer/util/agentSession'
import { AgentIcon } from '@renderer/ui/AgentIcon'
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
  const ink = token('--text', '#d8dbe0')
  const paper = token('--bg-input', '#1e2226')
  const faint = token('--text-faint', '#6b707a')
  const color = (name: string, fallback: string) => token(name, fallback)
  return {
    fontFamily: token('--font-mono', 'Menlo, monospace'),
    fontSize: Number.parseFloat(token('--font-size-mono', '12px')) || 12,
    theme: {
      background: paper,
      foreground: ink,
      cursor: ink,
      cursorAccent: paper,
      selectionBackground: token('--term-selection', 'rgba(77, 136, 235, 0.35)'),
      black: token('--term-black', '#262a30'),
      red: color('--danger', '#e05d56'),
      green: color('--success', '#4db563'),
      yellow: color('--warning', '#e0a842'),
      blue: color('--accent', '#4d88eb'),
      magenta: token('--term-magenta', '#b48eff'),
      cyan: token('--term-cyan', '#56b6c2'),
      white: ink,
      brightBlack: faint,
      brightRed: color('--danger', '#e05d56'),
      brightGreen: color('--success', '#4db563'),
      brightYellow: color('--warning', '#e0a842'),
      brightBlue: color('--accent', '#4d88eb'),
      brightMagenta: token('--term-bright-magenta', '#cdaeff'),
      brightCyan: token('--term-bright-cyan', '#7fd4e0'),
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
  const plain = text ?? (await readClipboardText())
  const files = await api.terminal.clipboardFiles(!plain).catch(() => [])
  const pasted = files.length ? files.map((file) => shellPath(file, windows)).join(' ') : plain
  if (pasted) terminal.paste(pasted)
}

/**
 * The xterm for shell `id`, drawing into an element of its own that is placed in `host` first, so that
 * xterm can measure its type. It hears the shell from now until its tab is closed, whether on show or not.
 */
function makeTerminal(id: string, host: HTMLElement): KeptTerminal {
  const { theme: colors, fontFamily, fontSize } = appearance()
  let terminal!: Terminal
  const links = createTerminalLinks({
    hasSelection: () => terminal.hasSelection(),
    openExternal: (url) => {
      void openExternalUrl(url)
    },
    showTooltip: (tooltip) => useUi.getState().showTooltip(tooltip),
    getTooltip: () => useUi.getState().tooltip,
  })
  terminal = new Terminal({
    cursorBlink: true,
    scrollback: 10_000,
    lineHeight: 1.3,
    fontFamily,
    fontSize,
    theme: colors,
    rightClickSelectsWord: false,
    linkHandler: links.linkHandler,
  })
  const fitter = new FitAddon()
  terminal.loadAddon(fitter)
  const webLinks = terminal.registerLinkProvider(links.createWebLinkProvider(() => terminal.buffer.active))
  const element = document.createElement('div')
  element.className = 'og-terminal__screen'
  host.appendChild(element)
  terminal.open(element)

  // The keys that work the terminal panel, the tabs and zoom belong to the app, not to the shell: leave them to it.
  const mac = useApp.getState().info?.platform === 'darwin'
  terminal.attachCustomKeyEventHandler((event) => {
    if (event.type !== 'keydown') return true
    const shortcut = matchShortcut(event, mac)
    if (shortcut && (TERMINAL_SHORTCUTS.has(shortcut.id) || ZOOM_SHORTCUTS.has(shortcut.id))) return false
    // Outside macOS the browser does not copy and paste for a terminal; Ctrl+Shift+C and V do.
    if (mac || !event.ctrlKey || !event.shiftKey) return true
    if (event.code === 'KeyC' && terminal.hasSelection()) {
      void writeClipboardText(terminal.getSelection())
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
  element.addEventListener('paste', paste, true)

  const input = terminal.onData((data) => api.terminal.write(id, data))
  const pendingOutput = takeBufferedTerminalOutput(id)
  const stop = [
    window.opengit.on('terminal:data', (event) => {
      if (event.id === id) terminal.write(event.data)
    }),
    window.opengit.on('terminal:exit', (event) => {
      if (event.id !== id) return
      // The app notes the end itself (see App.tsx), closing the tab when the shell ended cleanly.
      terminal.write(`\x1b[90m[Process exited with code ${event.exitCode}]\x1b[0m\r\n`)
    }),
  ]
  for (const chunk of pendingOutput) terminal.write(chunk)
  return {
    terminal,
    fit: fitter,
    element,
    clearLinkTooltip: links.clearTooltip,
    dispose: () => {
      links.clearTooltip()
      webLinks.dispose()
      element.removeEventListener('paste', paste, true)
      input.dispose()
      for (const off of stop) off()
      terminal.dispose()
    },
  }
}

/** One shell. It keeps drawing, and so keeps its output, while another tab is on show, or another app tab. */
function TerminalView({ tab, onShow }: { tab: TerminalTab; onShow: boolean }) {
  const store = useRepoStore()
  const host = useRef<HTMLDivElement>(null)
  const term = useRef<Terminal | null>(null)
  const fit = useRef<FitAddon | null>(null)
  const clearLinkTooltip = useRef<(() => void) | null>(null)
  const theme = useApp((state) => state.settings.theme)
  const uiScale = useApp((state) => state.settings.uiScale)
  // Read when the space changes, long after the render that set the observer up.
  const showing = useRef(onShow)
  showing.current = onShow

  // Fit to the space there is now, and tell the shell.
  const resize = () => {
    const terminal = term.current
    if (!terminal || !fit.current || !showing.current || !host.current?.clientWidth) return
    fit.current.fit()
    api.terminal.resize(tab.id, terminal.cols, terminal.rows)
  }

  useEffect(() => {
    const place = host.current
    if (!place) return
    const kept = keptTerminal(tab.id, () => makeTerminal(tab.id, place))
    // Back from another app tab, the terminal there was is put here, with all it holds.
    if (kept.element.parentElement !== place) place.appendChild(kept.element)
    term.current = kept.terminal
    fit.current = kept.fit
    clearLinkTooltip.current = kept.clearLinkTooltip
    const observer = new ResizeObserver(resize)
    observer.observe(place)
    requestAnimationFrame(() => {
      resize()
      // Drawn again at once, not when the shell next prints.
      kept.terminal.refresh(0, kept.terminal.rows - 1)
    })
    return () => {
      observer.disconnect()
      kept.clearLinkTooltip()
      // Kept for when the view comes back; it is let go when the tab is closed.
      kept.element.remove()
      term.current = null
      fit.current = null
      clearLinkTooltip.current = null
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
    if (!onShow) {
      clearLinkTooltip.current?.()
      return
    }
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
    const hasSelection = terminal.hasSelection()
    const selection = hasSelection ? terminal.getSelection() : ''
    const hasSelectedText = selection.trim().length > 0
    const repoState = store.getState()
    const repoPath = repoState.path
    const appState = useApp.getState()
    const commonDir =
      repoState.info?.commonDir ??
      appState.tabs.find((item): item is Extract<Tab, { kind: 'repo' }> => item.kind === 'repo' && item.repoPath === repoPath)?.commonDir ??
      null
    const repoName = resolveRepoDisplayName(appState.settings.repoAliases, {
      repoPath,
      commonDir,
      commonDirs: appState.repoCommonDirs,
      fallbackName: repoState.info?.name ?? baseName(repoPath),
    })
    const { repo: repoPrompts, profile: profilePrompts } = promptsForRepo(usePrompts.getState(), commonDir)
    const maximized = repoState.terminalMaximized
    openMenuAt(
      event.clientX,
      event.clientY,
      buildTerminalContextMenu({
        hasSelection,
        maximized,
        platform: platform(),
        onCopy: () => {
          const text = terminal.getSelection() || selection
          if (text) void writeClipboardText(text)
          terminal.focus()
        },
        onPaste: () => {
          void pasteClipboard(terminal).finally(() => terminal.focus())
        },
        onSelectAll: () => {
          terminal.selectAll()
          terminal.focus()
        },
        onAddToChat: hasSelectedText
          ? () => {
              const text = terminal.getSelection() || selection
              addTerminalSelectionToChat(store, { title: tab.title, cwd: tab.cwd, selectedText: text })
            }
          : undefined,
        promptsSubmenu: buildPromptsSubmenu({
          repoPrompts,
          profilePrompts,
          onInsert: (entry) => {
            const pasted = terminalPromptPasteText(entry.body)
            if (pasted) terminal.paste(pasted)
            terminal.focus()
          },
          onManage: () => useApp.getState().showPreferences('prompts', repoPath),
        }),
        onSaveSelectionAsPrompt: hasSelectedText
          ? () => {
              const text = terminal.getSelection() || selection
              void openPromptDialog({
                mode: 'capture',
                initialBody: text,
                defaultScope: 'profile',
                repoCommonDir: commonDir,
                repoName,
              })
            }
          : undefined,
        onDeleteLine: () => {
          api.terminal.write(tab.id, '\x15')
          terminal.focus()
        },
        onClear: () => {
          terminal.clear()
          terminal.focus()
        },
        onToggleMaximize: () => {
          toggleTerminalMaximized(store)
          terminal.focus()
        },
        onKill: () => closeTerminal(store, tab.id),
        onHide: () => hideTerminal(store),
      }),
    )
  }

  return <div ref={host} className={cx('og-terminal__view', !onShow && 'og-terminal__view--off')} data-testid="terminal-view" data-terminal={tab.id} onContextMenu={menu} />
}

/** The panel: its tabs on top, the shell on show below them, and an edge to drag for height. */
export function TerminalPanel({ hidden, fillCenter = false }: { hidden: boolean; fillCenter?: boolean }) {
  const store = useRepoStore()
  const repoPath = useRepo((state) => state.path)
  const worktrees = useRepo((state) => state.worktrees)
  const allTabs = useRepo((state) => state.terminals)
  const rawActive = useRepo((state) => state.activeTerminal)
  const tabs = useMemo(() => allTabs.filter((tab) => isWorktreeTerminal(tab, repoPath, worktrees)), [allTabs, repoPath, worktrees])
  const active = rawActive && tabs.some((tab) => tab.id === rawActive) ? rawActive : (tabs[0]?.id ?? null)
  const maximized = useRepo((state) => state.terminalMaximized)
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
      className={cx(
        'og-terminal',
        hidden && 'og-terminal--hidden',
        !hidden && maximized && 'og-terminal--maximized',
        !hidden && !maximized && fillCenter && 'og-terminal--fill',
        dragging && 'og-terminal--dragging',
      )}
      style={{ '--og-terminal-height': `${height}px` } as CSSProperties}
      data-testid="terminal-panel"
      aria-label="Terminal"
      aria-hidden={hidden}
    >
      {!hidden && !maximized && !fillCenter && (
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
          <div
            key={tab.id}
            className={cx('og-terminal__tab', tab.id === active && 'og-terminal__tab--active')}
            data-testid="terminal-tab"
            onContextMenu={
              tab.agent
                ? (event) => {
                    event.preventDefault()
                    event.stopPropagation()
                    openMenuAt(event.clientX, event.clientY, [
                      { label: 'Rename session…', onSelect: () => void renameAgentSession(store, tab.id) },
                      { type: 'separator' },
                      { label: 'Close session', danger: true, onSelect: () => closeTerminal(store, tab.id) },
                    ])
                  }
                : undefined
            }
          >
            <button
              type="button"
              className="og-terminal__select"
              aria-current={tab.id === active ? 'true' : undefined}
              data-tip={tab.agent ? tab.title : tab.cwd || undefined}
              // Showing a tab gives it the keys, see `onShow` below.
              onClick={() => {
                if (tab.id === active) return
                store.setState({ activeTerminal: tab.id })
              }}
            >
              {tab.agent && <AgentIcon agentId={tab.agent.id} agentName={tab.agent.name} className="og-terminal__agent-icon" />}
              <span className="og-terminal__label">{tab.agent ? agentTerminalLabel(tab.agent, tab.cwd) : tab.title}</span>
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
          icon={maximized ? Minimize2 : Maximize2}
          label={maximized ? 'Minimize terminal' : 'Maximize terminal'}
          tip={maximized ? 'Restore terminal size' : 'Maximize terminal'}
          size="sm"
          onClick={() => toggleTerminalMaximized(store)}
          data-testid="terminal-maximize"
        />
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
