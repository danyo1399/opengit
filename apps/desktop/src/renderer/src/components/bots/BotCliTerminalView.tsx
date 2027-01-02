/**
 * Embedded live diagnostic & interactive control terminal sub-view for a
 * CLI-agent-backed bot's hidden persistent interactive PTY session.
 *
 * - Attaches to the bot's existing PTY (never spawns a duplicate session).
 * - Preserves scrollback across detach/reattach; closing this view leaves
 *   the persistent CLI process running.
 * - Starts read-only by default for safe inspection; users explicitly toggle
 *   interactive control to type prompts, custom slash commands, `/compact`,
 *   or `Esc` (which pauses automatic inbox dispatch & compaction until settled).
 * - Surfaces per-bot `--log-file` diagnostics path and live session metadata.
 */
import { useEffect, useRef, useState } from 'react'
import { FitAddon } from '@xterm/addon-fit'
import { Terminal, type ITheme } from '@xterm/xterm'
import {
  ArrowLeft,
  Copy,
  Eye,
  FileText,
  FolderOpen,
  Keyboard,
  LoaderCircle,
  Minimize2,
  PauseCircle,
  Play,
  RotateCcw,
  Terminal as TerminalIcon,
} from 'lucide-react'
import {
  cliBotHarnessDisplayName,
  type BotSummary,
  type CliBotSessionStatus,
  type CliBotTerminalControlMode,
} from '@shared/bots'
import { api, errorMessage } from '@renderer/api/client'
import { useApp } from '@renderer/state/appStore'
import { useBots } from '@renderer/state/botStore'
import { toast } from '@renderer/state/uiStore'
import { writeClipboardText } from '@renderer/util/clipboard'
import { cx } from '@renderer/util/cx'
import { IconButton } from '@renderer/ui/Button'
import '@xterm/xterm/css/xterm.css'

function readTerminalAppearance(): { theme: ITheme; fontFamily: string; fontSize: number } {
  const style = getComputedStyle(document.documentElement)
  const token = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback
  const ink = token('--text', '#d8dbe0')
  const paper = token('--bg-input', '#1e2226')
  const faint = token('--text-faint', '#6b707a')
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
      red: token('--danger', '#e05d56'),
      green: token('--success', '#4db563'),
      yellow: token('--warning', '#e0a842'),
      blue: token('--accent', '#4d88eb'),
      magenta: token('--term-magenta', '#b48eff'),
      cyan: token('--term-cyan', '#56b6c2'),
      white: ink,
      brightBlack: faint,
      brightRed: token('--danger', '#e05d56'),
      brightGreen: token('--success', '#4db563'),
      brightYellow: token('--warning', '#e0a842'),
      brightBlue: token('--accent', '#4d88eb'),
      brightMagenta: token('--term-bright-magenta', '#cdaeff'),
      brightCyan: token('--term-bright-cyan', '#7fd4e0'),
      brightWhite: ink,
    },
  }
}

function statusLabel(status: CliBotSessionStatus): string {
  switch (status) {
    case 'starting':
      return 'Starting…'
    case 'working':
      return 'Working'
    case 'compacting':
      return 'Compacting…'
    case 'manual':
      return 'Manual control'
    case 'idle':
      return 'Idle'
    case 'ended':
      return 'Stopped'
    case 'error':
      return 'Error'
  }
}

export interface BotCliTerminalViewProps {
  bot: BotSummary
  onBack: () => void
  onCompact?: () => void
  onNewConversation?: () => void
}

export function BotCliTerminalView({ bot, onBack, onCompact, onNewConversation }: BotCliTerminalViewProps) {
  const hostRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const controlModeRef = useRef<CliBotTerminalControlMode>('readonly')
  const theme = useApp((state) => state.settings.theme)
  const uiScale = useApp((state) => state.settings.uiScale)
  const degraded = useBots((state) => state.degraded)
  const setBotDisabled = useBots((state) => state.setBotDisabled)
  const botDisabled = Boolean(bot.disabled)

  const [controlMode, setControlMode] = useState<CliBotTerminalControlMode>('readonly')
  const [attaching, setAttaching] = useState(!botDisabled)
  const [attachError, setAttachError] = useState<string | null>(null)
  const [live, setLive] = useState(false)
  const [status, setStatus] = useState<CliBotSessionStatus>(bot.cliSessionStatus ?? 'idle')
  const [manualControlActive, setManualControlActive] = useState(Boolean(bot.cliManualControl))
  const [logFilePath, setLogFilePath] = useState<string>(bot.cliLogFilePath ?? '')
  const [conversationId, setConversationId] = useState<string | null>(bot.cliLaunchConfig?.conversationId ?? null)
  const [pid, setPid] = useState<number | null>(null)
  const [plainScrollback, setPlainScrollback] = useState('')

  controlModeRef.current = controlMode

  useEffect(() => {
    if (botDisabled) {
      setAttaching(false)
      setAttachError(null)
      setLive(false)
      setStatus('ended')
      setManualControlActive(false)
      setPid(null)
      setControlMode('readonly')
      return
    }
    const place = hostRef.current
    if (!place) return
    let cancelled = false

    const { theme: colors, fontFamily, fontSize } = readTerminalAppearance()
    const terminal = new Terminal({
      cursorBlink: false,
      scrollback: 10_000,
      lineHeight: 1.3,
      fontFamily,
      fontSize,
      theme: colors,
      disableStdin: false,
    })
    const fitAddon = new FitAddon()
    terminal.loadAddon(fitAddon)
    terminal.open(place)
    try {
      fitAddon.fit()
    } catch {
      // Initial layout may be zero-sized before paint.
    }
    termRef.current = terminal
    fitRef.current = fitAddon

    const attachmentId =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `cli-term-${Date.now()}-${Math.random().toString(36).slice(2)}`
    let snapshotApplied = false
    let lastWrittenSeq = 0
    let activePid: number | null = null
    const pendingChunks: Array<{ seq: number; data: string }> = []

    const inputDisposable = terminal.onData((data) => {
      if (controlModeRef.current !== 'interactive') return
      void api.bots.writeCliTerminal(bot.id, data).catch((cause) => {
        toast('error', 'Terminal input failed', errorMessage(cause))
      })
    })

    const offData = window.opengit.on('bots:cli-terminal-data', (event) => {
      if (event.botId !== bot.id) return
      if (!snapshotApplied) {
        pendingChunks.push({ seq: event.seq, data: event.data })
        return
      }
      if (event.seq <= lastWrittenSeq) return
      lastWrittenSeq = event.seq
      terminal.write(event.data)
      setPlainScrollback((prev) => `${prev}${event.data}`.slice(-32_000))
    })

    const offState = window.opengit.on('bots:cli-terminal-state', (event) => {
      if (event.botId !== bot.id) return
      if (snapshotApplied && event.live && event.pid !== null && activePid !== null && event.pid !== activePid) {
        // Defense-in-depth if the underlying session handle is ever replaced with a fresh seq counter.
        lastWrittenSeq = 0
      }
      if (event.pid !== null) {
        activePid = event.pid
      }
      setLive(event.live)
      setStatus(event.status)
      setManualControlActive(event.manualControlActive)
      setConversationId(event.conversationId)
      setLogFilePath(event.logFilePath)
      setPid(event.pid)
      if (!event.live && event.exitCode !== undefined && event.exitCode !== null) {
        terminal.write(`\r\n\x1b[90m[CLI process exited with code ${event.exitCode}]\x1b[0m\r\n`)
      }
    })

    const resize = () => {
      if (!place.clientWidth || !place.clientHeight) return
      try {
        fitAddon.fit()
        void api.bots.resizeCliTerminal(bot.id, terminal.cols, terminal.rows).catch(() => undefined)
      } catch {
        // Ignore transient resize errors.
      }
    }
    const resizeObserver = new ResizeObserver(resize)
    resizeObserver.observe(place)

    setAttaching(true)
    setAttachError(null)
    void api.bots
      .attachCliTerminal(bot.id, { cols: terminal.cols || 100, rows: terminal.rows || 30, attachmentId })
      .then((snapshot) => {
        if (cancelled) return
        setLive(snapshot.live)
        setStatus(snapshot.status)
        setManualControlActive(snapshot.manualControlActive)
        setLogFilePath(snapshot.logFilePath)
        setConversationId(snapshot.conversationId)
        setPid(snapshot.pid)
        activePid = snapshot.pid
        lastWrittenSeq = snapshot.scrollbackSeq
        let combinedPlain = snapshot.scrollback
        if (snapshot.scrollback) {
          terminal.write(snapshot.scrollback)
        }
        snapshotApplied = true
        for (const chunk of pendingChunks.splice(0)) {
          if (chunk.seq <= lastWrittenSeq) continue
          lastWrittenSeq = chunk.seq
          terminal.write(chunk.data)
          combinedPlain += chunk.data
        }
        if (combinedPlain) {
          setPlainScrollback(combinedPlain.slice(-32_000))
        }
        setAttaching(false)
        requestAnimationFrame(resize)
      })
      .catch((cause) => {
        if (cancelled) return
        pendingChunks.length = 0
        const msg = errorMessage(cause)
        setAttachError(msg)
        setAttaching(false)
      })

    return () => {
      cancelled = true
      pendingChunks.length = 0
      resizeObserver.disconnect()
      inputDisposable.dispose()
      offData()
      offState()
      terminal.dispose()
      termRef.current = null
      fitRef.current = null
      void api.bots.detachCliTerminal(bot.id, attachmentId).catch(() => undefined)
    }
  }, [bot.id, botDisabled])

  useEffect(() => {
    const terminal = termRef.current
    if (!terminal) return
    const { theme: colors, fontFamily, fontSize } = readTerminalAppearance()
    terminal.options.theme = colors
    terminal.options.fontFamily = fontFamily
    terminal.options.fontSize = fontSize
    try {
      fitRef.current?.fit()
    } catch {
      // Ignore layout error.
    }
  }, [theme, uiScale])

  useEffect(() => {
    const terminal = termRef.current
    if (!terminal) return
    terminal.options.cursorBlink = controlMode === 'interactive'
    if (controlMode === 'interactive') {
      terminal.focus()
    }
  }, [controlMode])

  const sendDirect = (data: string) => {
    if (controlMode !== 'interactive') return
    void api.bots.writeCliTerminal(bot.id, data).catch((cause) => {
      toast('error', 'Terminal input failed', errorMessage(cause))
    })
    termRef.current?.focus()
  }

  const copyLogPath = () => {
    if (!logFilePath) return
    void writeClipboardText(logFilePath).then(() => toast('info', 'Copied log path', logFilePath))
  }

  const canRunIdleActions =
    !botDisabled && !bot.busy && !bot.compacting && !manualControlActive && status !== 'working' && status !== 'compacting' && (bot.queuedCount ?? 0) === 0
  const canStartNewConversation =
    !bot.busy && !bot.compacting && !manualControlActive && status !== 'working' && status !== 'compacting'

  return (
    <section
      className="og-bots__cli-terminal"
      data-testid="bot-cli-terminal-view"
      data-disabled={botDisabled ? 'true' : 'false'}
    >
      <div className="og-bots__cli-terminal-bar">
        <button
          type="button"
          className="og-bots__subview-back"
          onClick={onBack}
          data-testid="bot-cli-terminal-back"
        >
          <ArrowLeft aria-hidden />
          <span>Chat</span>
        </button>

        <span className="og-bots__cli-terminal-title">
          <TerminalIcon aria-hidden />
          <span>{cliBotHarnessDisplayName(bot.cliHarnessId)} terminal</span>
        </span>

        <span
          className={cx(
            'og-bots__cli-status-pill',
            botDisabled ? 'og-bots__cli-status-pill--disabled' : `og-bots__cli-status-pill--${status}`,
          )}
          data-testid="bot-cli-terminal-status"
          data-status={botDisabled ? 'disabled' : status}
        >
          {botDisabled ? 'Disabled' : statusLabel(status)}
        </span>

        <button
          type="button"
          className={cx(
            'og-bots__cli-control-toggle',
            controlMode === 'interactive' && 'og-bots__cli-control-toggle--active',
          )}
          data-testid="bot-cli-terminal-control-toggle"
          data-control-mode={controlMode}
          disabled={botDisabled || !live}
          onClick={() => setControlMode((prev) => (prev === 'readonly' ? 'interactive' : 'readonly'))}
        >
          {controlMode === 'interactive' ? (
            <>
              <Keyboard aria-hidden />
              <span>Interactive</span>
            </>
          ) : (
            <>
              <Eye aria-hidden />
              <span>Take control</span>
            </>
          )}
        </button>
      </div>

      {botDisabled ? (
        <div
          className="og-bots__cli-terminal-disabled"
          role="status"
          data-testid="bot-cli-terminal-disabled"
        >
          <PauseCircle className="og-bots__cli-terminal-disabled-icon" aria-hidden />
          <div className="og-bots__cli-terminal-disabled-copy">
            <strong>CLI terminal paused while bot is disabled</strong>
            <p>
              No CLI session is spawned or attached while this bot is disabled. Enable the bot to resume
              its persistent CLI terminal session.
            </p>
          </div>
          <button
            type="button"
            className="og-bots__disabled-enable-btn"
            disabled={Boolean(degraded)}
            data-testid="bot-cli-terminal-enable-btn"
            onClick={() => void setBotDisabled(bot.id, false)}
          >
            <Play className="og-bots__disabled-enable-icon" aria-hidden />
            <span>Enable bot</span>
          </button>
        </div>
      ) : (
      <>

      <div
        className={cx(
          'og-bots__cli-terminal-banner',
          controlMode === 'interactive' && 'og-bots__cli-terminal-banner--interactive',
        )}
        data-testid="bot-cli-terminal-mode-banner"
      >
        {controlMode === 'interactive' ? (
          <>
            <span>
              Interactive control active
              {manualControlActive ? ' — inbox dispatch & auto-compaction paused until idle.' : ' — type prompts, /compact, or Esc.'}
            </span>
            <div className="og-bots__cli-terminal-quick-actions">
              <button
                type="button"
                className="og-bots__cli-quick-btn"
                data-testid="bot-cli-terminal-send-esc"
                disabled={!live}
                onClick={() => sendDirect('\x1b')}
              >
                Esc
              </button>
              <button
                type="button"
                className="og-bots__cli-quick-btn"
                data-testid="bot-cli-terminal-send-compact"
                disabled={!live || !canRunIdleActions}
                onClick={() => sendDirect('/compact\r')}
              >
                /compact
              </button>
            </div>
          </>
        ) : (
          <span>
            Read-only diagnostics — closing this view leaves the bot running. Click <strong>Take control</strong> to interact.
          </span>
        )}
      </div>

      <div className="og-bots__cli-diagnostics" data-testid="bot-cli-diagnostics">
        <div className="og-bots__cli-diag-row">
          <FileText className="og-bots__cli-icon" aria-hidden />
          <span className="og-bots__cli-diag-label">Log:</span>
          <code className="og-bots__cli-diag-path" data-testid="bot-cli-log-file-path" title={logFilePath}>
            {logFilePath || 'Not configured'}
          </code>
          {logFilePath && (
            <div className="og-bots__cli-diag-actions">
              <IconButton icon={Copy} label="Copy log path" tip="Copy log file path" size="sm" onClick={copyLogPath} />
              <IconButton
                icon={FolderOpen}
                label="Reveal log file"
                tip="Show log file in folder"
                size="sm"
                onClick={() => void api.app.showItemInFolder(logFilePath)}
              />
            </div>
          )}
        </div>
        <div className="og-bots__cli-diag-meta">
          <span data-testid="bot-cli-diag-pid">PID: {pid ?? '—'}</span>
          <span data-testid="bot-cli-diag-conversation" title={conversationId ?? undefined}>
            Conversation: {conversationId ? `${conversationId.slice(0, 14)}${conversationId.length > 14 ? '…' : ''}` : 'New'}
          </span>
          <div className="og-bots__cli-diag-btns">
            {onCompact && (
              <button
                type="button"
                className="og-bots__cli-quick-btn"
                data-testid="bot-cli-diag-compact"
                disabled={!canRunIdleActions || !bot.cliHasCompactableHistory}
                onClick={onCompact}
              >
                <Minimize2 aria-hidden />
                <span>Compact</span>
              </button>
            )}
            {onNewConversation && (
              <button
                type="button"
                className="og-bots__cli-quick-btn"
                data-testid="bot-cli-diag-new-conversation"
                disabled={!canStartNewConversation}
                onClick={onNewConversation}
              >
                <RotateCcw aria-hidden />
                <span>New conversation</span>
              </button>
            )}
          </div>
        </div>
      </div>

      {attaching && (
        <div className="og-bots__cli-terminal-state" data-testid="bot-cli-terminal-loading">
          <LoaderCircle className="og-chat__spin" aria-hidden />
          <span>Attaching to persistent CLI session…</span>
        </div>
      )}

      {attachError && (
        <div className="og-bots__cli-terminal-error" role="alert" data-testid="bot-cli-terminal-error">
          {attachError}
        </div>
      )}

      <div
        ref={hostRef}
        className="og-bots__cli-terminal-host"
        data-testid="bot-cli-terminal-host"
        data-scrollback-length={String(plainScrollback.length)}
        data-has-output={plainScrollback.length > 0 ? 'true' : 'false'}
      />
      {/* Accessible hidden text mirror of recent ANSI-stripped scrollback for deterministic E2E assertions. */}
      <pre className="og-sr-only" data-testid="bot-cli-terminal-text">
        {plainScrollback.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g, '')}
      </pre>
      </>
      )}
    </section>
  )
}
