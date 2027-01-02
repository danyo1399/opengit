/**
 * Per-bot scheduled routines sub-view inside the Desktop Bots pane.
 * Lists routines sorted by next run / updated with timezone-aware schedule
 * display, accessible enabled toggle, Run now, Delete with confirmation,
 * and a shortcut to Preferences › Bots → About me to adjust the profile timezone.
 */
import { useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  ArrowLeft,
  CalendarClock,
  ChevronDown,
  ChevronRight,
  Globe,
  LoaderCircle,
  PauseCircle,
  Play,
  Trash2,
} from 'lucide-react'
import type { BotSummary } from '@shared/bots'
import {
  formatLocalDateTimeWithZone,
  formatRoutineSchedule,
  isRoutineAutoFinished,
  safeRoutineTimezone,
  sortBotRoutines,
  type BotRoutine,
  type RoutineStatus,
} from '@shared/routines'
import { useApp } from '@renderer/state/appStore'
import { useBots } from '@renderer/state/botStore'
import { navigateToPreferences } from '@renderer/util/windowNavigation'
import { cx } from '@renderer/util/cx'

function statusLabel(status: RoutineStatus): string {
  switch (status) {
    case 'active':
      return 'Active'
    case 'paused':
      return 'Paused'
    case 'completed':
      return 'Completed'
    case 'failed':
      return 'Failed'
    case 'running':
      return 'Running'
    case 'retrying':
      return 'Retrying'
  }
}

function RoutineRow({
  botId,
  botDisabled,
  routine,
  timezone,
}: {
  botId: string
  botDisabled: boolean
  routine: BotRoutine
  timezone: string
}) {
  const setBotRoutineEnabled = useBots((state) => state.setBotRoutineEnabled)
  const deleteBotRoutine = useBots((state) => state.deleteBotRoutine)
  const runBotRoutineNow = useBots((state) => state.runBotRoutineNow)

  const [expanded, setExpanded] = useState(false)
  const [toggling, setToggling] = useState(false)
  const [runningNow, setRunningNow] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [deleting, setDeleting] = useState(false)

  const isManual = routine.scheduleKind === 'manual'
  const autoFinished = isRoutineAutoFinished(routine)
  const isSwitchOn = routine.enabled && !autoFinished
  const switchDisabled = toggling || deleting || autoFinished

  const scheduleLabel = useMemo(
    () =>
      formatRoutineSchedule(
        {
          scheduleKind: routine.scheduleKind,
          runAt: routine.runAt,
          cronExpression: routine.cronExpression,
        },
        timezone,
      ),
    [routine.scheduleKind, routine.runAt, routine.cronExpression, timezone],
  )

  const instructionsPreview = useMemo(() => {
    const firstLine = routine.instructions.replace(/\s+/g, ' ').trim()
    return firstLine.length > 140 ? `${firstLine.slice(0, 139).trimEnd()}…` : firstLine
  }, [routine.instructions])

  const hasLongInstructions = routine.instructions.length > 140 || routine.instructions.includes('\n')

  const handleToggle = async () => {
    if (switchDisabled) return
    setToggling(true)
    try {
      await setBotRoutineEnabled(botId, routine.id, !routine.enabled)
    } finally {
      setToggling(false)
    }
  }

  const handleRunNow = async () => {
    if (runningNow || deleting || botDisabled) return
    setRunningNow(true)
    try {
      await runBotRoutineNow(botId, routine.id)
    } finally {
      setRunningNow(false)
    }
  }

  const handleConfirmDelete = async () => {
    if (deleting) return
    setDeleting(true)
    try {
      await deleteBotRoutine(botId, routine.id)
    } finally {
      setDeleting(false)
      setConfirmDelete(false)
    }
  }

  return (
    <li
      className={cx('og-bots__routine-item', `og-bots__routine-item--${routine.status}`)}
      data-testid="bot-routine-row"
      data-routine-id={routine.id}
      data-routine-status={routine.status}
    >
      <div className="og-bots__routine-row-head">
        <div className="og-bots__routine-title-block">
          <span className="og-bots__routine-name" data-testid="bot-routine-name">
            {routine.name}
          </span>
          <span
            className={cx('og-bots__routine-status', `og-bots__routine-status--${routine.status}`)}
            data-testid="bot-routine-status"
          >
            {routine.status === 'retrying' && routine.pendingRetryAttempt
              ? `Retrying (${routine.pendingRetryAttempt}/${routine.maxAttempts})`
              : statusLabel(routine.status)}
          </span>
          {botDisabled && !autoFinished && (
            <span
              className="og-bots__routine-bot-disabled-badge"
              data-testid="bot-routine-bot-disabled-badge"
              title="Paused because this bot is disabled; per-routine enabled state is preserved"
            >
              <PauseCircle className="og-bots__routine-inline-icon" aria-hidden />
              <span>Paused (bot disabled)</span>
            </span>
          )}
        </div>

        {!isManual && (
          <button
            type="button"
            role="switch"
            aria-checked={isSwitchOn}
            aria-label={`Toggle routine ${routine.name}`}
            className={cx('og-bots__routine-switch', isSwitchOn && 'og-bots__routine-switch--on')}
            disabled={switchDisabled}
            onClick={() => void handleToggle()}
            data-testid="bot-routine-toggle"
            title={
              autoFinished
                ? `One-off routine ${routine.status}; ask the bot to reschedule it`
                : isSwitchOn
                  ? 'Pause routine'
                  : 'Enable routine'
            }
          >
            <span className="og-bots__routine-switch-thumb" aria-hidden />
          </button>
        )}
      </div>

      <div className="og-bots__routine-schedule" data-testid="bot-routine-schedule">
        <CalendarClock className="og-bots__routine-inline-icon" aria-hidden />
        <span>{scheduleLabel}</span>
      </div>

      <div className="og-bots__routine-meta">
        {!isManual && (
          <span data-testid="bot-routine-next-run">
            <strong>Next:</strong>{' '}
            {botDisabled
              ? 'Paused (bot disabled)'
              : routine.nextRunAt !== null
                ? `${formatLocalDateTimeWithZone(routine.nextRunAt, timezone)}${routine.activeRun ? ' (provisional)' : ''}`
                : 'Not scheduled'}
          </span>
        )}
        <span data-testid="bot-routine-last-run">
          <strong>Last:</strong>{' '}
          {routine.lastRunAt !== null
            ? `${formatLocalDateTimeWithZone(routine.lastRunAt, timezone)}${routine.lastRunStatus ? ` · ${routine.lastRunStatus}` : ''}`
            : 'Never'}
        </span>
      </div>

      {routine.lastRunSummary && (
        <div className="og-bots__routine-summary" data-testid="bot-routine-last-summary">
          {routine.lastRunSummary}
        </div>
      )}

      {routine.lastRunError && (
        <div className="og-bots__routine-error" data-testid="bot-routine-last-error">
          <AlertTriangle className="og-bots__routine-inline-icon" aria-hidden />
          <span>{routine.lastRunError}</span>
        </div>
      )}

      <div className="og-bots__routine-instructions">
        {expanded ? (
          <div className="og-bots__routine-instructions-full selectable" data-testid="bot-routine-instructions-full">
            {routine.instructions}
          </div>
        ) : (
          <div className="og-bots__routine-instructions-preview">{instructionsPreview}</div>
        )}
        {hasLongInstructions && (
          <button
            type="button"
            className="og-bots__routine-expand"
            onClick={() => setExpanded((prev) => !prev)}
            data-testid="bot-routine-expand"
          >
            {expanded ? <ChevronDown className="og-bots__routine-inline-icon" aria-hidden /> : <ChevronRight className="og-bots__routine-inline-icon" aria-hidden />}
            <span>{expanded ? 'Show less' : 'Show full instructions'}</span>
          </button>
        )}
      </div>

      <div className="og-bots__routine-actions">
        <button
          type="button"
          className="og-bots__routine-action-btn"
          disabled={runningNow || deleting || botDisabled}
          title={botDisabled ? 'Enable the bot before running routines' : undefined}
          onClick={() => void handleRunNow()}
          data-testid="bot-routine-run-now"
        >
          {runningNow ? <LoaderCircle className="og-bots__routine-inline-icon og-chat__spin" aria-hidden /> : <Play className="og-bots__routine-inline-icon" aria-hidden />}
          <span>Run now</span>
        </button>

        {confirmDelete ? (
          <div className="og-bots__routine-confirm-delete">
            <button
              type="button"
              className="og-bots__routine-action-btn og-bots__routine-action-btn--danger"
              disabled={deleting}
              onClick={() => void handleConfirmDelete()}
              data-testid="bot-routine-delete-confirm"
            >
              {deleting ? 'Deleting…' : 'Confirm delete'}
            </button>
            <button
              type="button"
              className="og-bots__routine-action-btn"
              disabled={deleting}
              onClick={() => setConfirmDelete(false)}
              data-testid="bot-routine-delete-cancel"
            >
              Cancel
            </button>
          </div>
        ) : (
          <button
            type="button"
            className="og-bots__routine-action-btn og-bots__routine-action-btn--danger"
            disabled={deleting}
            onClick={() => setConfirmDelete(true)}
            data-testid="bot-routine-delete"
          >
            <Trash2 className="og-bots__routine-inline-icon" aria-hidden />
            <span>Delete</span>
          </button>
        )}
      </div>
    </li>
  )
}

export function BotRoutinesView({
  bot,
  onBack,
}: {
  bot: BotSummary
  onBack: () => void
}) {
  const routines = useBots((state) => state.routinesByBot[bot.id])
  const loaded = useBots((state) => Boolean(state.routinesLoadedByBot[bot.id]))
  const loading = useBots((state) => Boolean(state.routinesLoadingByBot[bot.id]))
  const loadError = useBots((state) => state.routinesErrorByBot[bot.id] ?? null)
  const loadBotRoutines = useBots((state) => state.loadBotRoutines)
  const setBotDisabled = useBots((state) => state.setBotDisabled)
  const degraded = useBots((state) => state.degraded)
  const userTimezone = useApp((state) => state.settings.userContext.timezone)
  const botDisabled = Boolean(bot.disabled)

  const timezone = safeRoutineTimezone(userTimezone)

  useEffect(() => {
    void loadBotRoutines(bot.id).catch(() => undefined)
  }, [bot.id, loadBotRoutines])

  const sortedRoutines = useMemo(() => sortBotRoutines(routines ?? []), [routines])

  return (
    <div className="og-bots__routines-view" data-testid="bot-routines-view">
      <div className="og-bots__routines-header">
        <button
          type="button"
          className="og-bots__routines-back"
          onClick={onBack}
          data-testid="bot-routines-back"
        >
          <ArrowLeft className="og-bots__routine-inline-icon" aria-hidden />
          <span>Back to chat</span>
        </button>
        <div className="og-bots__routines-title-group">
          <CalendarClock className="og-bots__routine-inline-icon" aria-hidden />
          <span className="og-bots__routines-title">Routines</span>
          <span className="og-bots__routines-count" data-testid="bot-routines-count">
            {sortedRoutines.length}
          </span>
        </div>
      </div>

      <div className="og-bots__routines-tz-bar" data-testid="bot-routines-timezone-bar">
        <Globe className="og-bots__routine-inline-icon" aria-hidden />
        <span>
          Profile timezone: <strong data-testid="bot-routines-timezone">{timezone}</strong>
        </span>
        <button
          type="button"
          className="og-bots__routines-tz-link"
          onClick={() => navigateToPreferences('bots', undefined, 'about-me')}
          data-testid="bot-routines-timezone-link"
        >
          Preferences › Bots → About me
        </button>
      </div>

      {botDisabled && (
        <div
          className="og-bots__disabled-banner og-bots__routines-disabled-banner"
          role="status"
          data-testid="bot-routines-disabled-banner"
        >
          <PauseCircle className="og-bots__disabled-banner-icon" aria-hidden />
          <span className="og-bots__disabled-banner-text">
            Bot is disabled — scheduled routines are paused and Run now is unavailable. Per-routine enabled flags are preserved.
          </span>
          <button
            type="button"
            className="og-bots__disabled-enable-btn"
            disabled={Boolean(degraded)}
            data-testid="bot-routines-enable-bot-btn"
            onClick={() => void setBotDisabled(bot.id, false)}
          >
            <Play className="og-bots__disabled-enable-icon" aria-hidden />
            <span>Enable</span>
          </button>
        </div>
      )}

      <div className="og-bots__routines-body">
        {!loaded && loadError ? (
          <div className="og-bots__routines-empty og-bots__routines-empty--error" data-testid="bot-routines-error">
            <AlertTriangle className="og-bots__routine-inline-icon" aria-hidden />
            <span>{loadError}</span>
            <button
              type="button"
              className="og-bots__routine-action-btn"
              data-testid="bot-routines-retry"
              onClick={() => void loadBotRoutines(bot.id, { force: true }).catch(() => undefined)}
            >
              Retry
            </button>
          </div>
        ) : (!loaded || loading) && sortedRoutines.length === 0 ? (
          <div className="og-bots__routines-empty" data-testid="bot-routines-loading">
            <LoaderCircle className="og-bots__routine-inline-icon og-chat__spin" aria-hidden />
            <span>Loading routines…</span>
          </div>
        ) : sortedRoutines.length === 0 ? (
          <div className="og-bots__routines-empty" data-testid="bot-routines-empty">
            No routines yet — ask a bot to schedule one.
          </div>
        ) : (
          <ul className="og-bots__routines-list" data-testid="bot-routines-list">
            {sortedRoutines.map((routine) => (
              <RoutineRow
                key={routine.id}
                botId={bot.id}
                botDisabled={botDisabled}
                routine={routine}
                timezone={timezone}
              />
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
