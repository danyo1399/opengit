/**
 * Per-bot scheduled routines sub-view for Remote Web.
 * CSP-safe (zero inline styles): lists routines with timezone-aware schedule
 * display, accessible enabled switch, Run now, and Delete with confirmation.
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
import type { RemoteWebBotSummary } from '@shared/remoteWeb'
import {
  formatLocalDateTimeWithZone,
  formatRoutineSchedule,
  isRoutineAutoFinished,
  safeRoutineTimezone,
  sortBotRoutines,
  type BotRoutine,
  type RoutineStatus,
} from '@shared/routines'
import { cx } from '@renderer/util/cx'
import { useRemoteBots } from '../store'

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

function RemoteRoutineRow({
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
  const setBotRoutineEnabled = useRemoteBots((state) => state.setBotRoutineEnabled)
  const deleteBotRoutine = useRemoteBots((state) => state.deleteBotRoutine)
  const runBotRoutineNow = useRemoteBots((state) => state.runBotRoutineNow)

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
      className={cx('rw-routine-item', `rw-routine-item--${routine.status}`)}
      data-testid="bot-routine-row"
      data-routine-id={routine.id}
      data-routine-status={routine.status}
    >
      <div className="rw-routine-item__head">
        <div className="rw-routine-item__title-block">
          <span className="rw-routine-item__name" data-testid="bot-routine-name">
            {routine.name}
          </span>
          <span
            className={cx('rw-routine-status', `rw-routine-status--${routine.status}`)}
            data-testid="bot-routine-status"
          >
            {routine.status === 'retrying' && routine.pendingRetryAttempt
              ? `Retrying (${routine.pendingRetryAttempt}/${routine.maxAttempts})`
              : statusLabel(routine.status)}
          </span>
          {botDisabled && !autoFinished && (
            <span
              className="rw-routine-bot-disabled-badge"
              data-testid="bot-routine-bot-disabled-badge"
              title="Paused because this bot is disabled; per-routine enabled state is preserved"
            >
              <PauseCircle className="rw-icon rw-icon--xs" aria-hidden />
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
            className={cx('rw-routine-switch', isSwitchOn && 'rw-routine-switch--on')}
            disabled={switchDisabled}
            onClick={() => void handleToggle()}
            data-testid="bot-routine-toggle"
          >
            <span className="rw-routine-switch__thumb" aria-hidden />
          </button>
        )}
      </div>

      <div className="rw-routine-item__schedule" data-testid="bot-routine-schedule">
        <CalendarClock className="rw-icon rw-icon--xs" aria-hidden />
        <span>{scheduleLabel}</span>
      </div>

      <div className="rw-routine-item__meta">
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
        <div className="rw-routine-item__summary" data-testid="bot-routine-last-summary">
          {routine.lastRunSummary}
        </div>
      )}

      {routine.lastRunError && (
        <div className="rw-routine-item__error" data-testid="bot-routine-last-error">
          <AlertTriangle className="rw-icon rw-icon--xs" aria-hidden />
          <span>{routine.lastRunError}</span>
        </div>
      )}

      <div className="rw-routine-item__instructions">
        {expanded ? (
          <div className="rw-routine-item__instructions-full selectable" data-testid="bot-routine-instructions-full">
            {routine.instructions}
          </div>
        ) : (
          <div className="rw-routine-item__instructions-preview">{instructionsPreview}</div>
        )}
        {hasLongInstructions && (
          <button
            type="button"
            className="rw-routine-item__expand"
            onClick={() => setExpanded((prev) => !prev)}
            data-testid="bot-routine-expand"
          >
            {expanded ? <ChevronDown className="rw-icon rw-icon--xs" aria-hidden /> : <ChevronRight className="rw-icon rw-icon--xs" aria-hidden />}
            <span>{expanded ? 'Show less' : 'Show full instructions'}</span>
          </button>
        )}
      </div>

      <div className="rw-routine-item__actions">
        <button
          type="button"
          className="rw-btn rw-btn--sm"
          disabled={runningNow || deleting || botDisabled}
          title={botDisabled ? 'Enable the bot before running routines' : undefined}
          onClick={() => void handleRunNow()}
          data-testid="bot-routine-run-now"
        >
          {runningNow ? <LoaderCircle className="rw-icon rw-icon--xs rw-spin" aria-hidden /> : <Play className="rw-icon rw-icon--xs" aria-hidden />}
          <span>Run now</span>
        </button>

        {confirmDelete ? (
          <div className="rw-routine-item__confirm">
            <button
              type="button"
              className="rw-btn rw-btn--sm rw-btn--danger"
              disabled={deleting}
              onClick={() => void handleConfirmDelete()}
              data-testid="bot-routine-delete-confirm"
            >
              {deleting ? 'Deleting…' : 'Confirm delete'}
            </button>
            <button
              type="button"
              className="rw-btn rw-btn--sm"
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
            className="rw-btn rw-btn--sm rw-btn--danger"
            disabled={deleting}
            onClick={() => setConfirmDelete(true)}
            data-testid="bot-routine-delete"
          >
            <Trash2 className="rw-icon rw-icon--xs" aria-hidden />
            <span>Delete</span>
          </button>
        )}
      </div>
    </li>
  )
}

export function RoutinesSubView({
  bot,
  onBack,
}: {
  bot: RemoteWebBotSummary
  onBack: () => void
}) {
  const routines = useRemoteBots((state) => state.routinesByBot[bot.id])
  const loaded = useRemoteBots((state) => Boolean(state.routinesLoadedByBot[bot.id]))
  const loading = useRemoteBots((state) => Boolean(state.routinesLoadingByBot[bot.id]))
  const loadError = useRemoteBots((state) => state.routinesErrorByBot[bot.id] ?? null)
  const profileTimezone = useRemoteBots((state) => state.profileTimezone)
  const degraded = useRemoteBots((state) => state.degraded)
  const loadBotRoutines = useRemoteBots((state) => state.loadBotRoutines)
  const setBotDisabled = useRemoteBots((state) => state.setBotDisabled)
  const botDisabled = Boolean(bot.disabled)

  const timezone = safeRoutineTimezone(profileTimezone || routines?.[0]?.timezone)

  useEffect(() => {
    if (!loaded && !loading && !loadError) {
      void loadBotRoutines(bot.id).catch(() => undefined)
    }
  }, [bot.id, loaded, loading, loadError, loadBotRoutines])

  const sortedRoutines = useMemo(() => sortBotRoutines(routines ?? []), [routines])

  return (
    <div className="rw-subview rw-routines" data-testid="bot-routines-view">
      <div className="rw-subview__header">
        <button
          type="button"
          className="rw-subview__back"
          onClick={onBack}
          data-testid="bot-routines-back"
        >
          <ArrowLeft className="rw-icon rw-icon--xs" aria-hidden />
          <span>Back to chat</span>
        </button>
        <div className="rw-subview__title-group">
          <CalendarClock className="rw-icon rw-icon--xs" aria-hidden />
          <span className="rw-subview__title">Routines</span>
          <span className="rw-subview__count" data-testid="bot-routines-count">
            {sortedRoutines.length}
          </span>
        </div>
      </div>

      <div className="rw-routines__tz-bar" data-testid="bot-routines-timezone-bar">
        <Globe className="rw-icon rw-icon--xs" aria-hidden />
        <span>
          Profile timezone: <strong data-testid="bot-routines-timezone">{timezone}</strong>
        </span>
        <span className="rw-routines__tz-hint">Change in Desktop Preferences › Bots → About me</span>
      </div>

      {botDisabled && (
        <div
          className="rw-disabled-banner rw-routines__disabled-banner"
          role="status"
          data-testid="bot-routines-disabled-banner"
        >
          <PauseCircle className="rw-icon-xs" aria-hidden />
          <span className="rw-disabled-banner__text">
            Bot is disabled — scheduled routines are paused and Run now is unavailable. Per-routine enabled flags are preserved.
          </span>
          <button
            type="button"
            className="rw-btn rw-btn--sm rw-disabled-banner__btn"
            disabled={Boolean(degraded)}
            data-testid="bot-routines-enable-bot-btn"
            onClick={() => void setBotDisabled(bot.id, false)}
          >
            <Play className="rw-icon-2xs" aria-hidden />
            <span>Enable</span>
          </button>
        </div>
      )}

      <div className="rw-subview__body">
        {!loaded && loadError ? (
          <div className="rw-routines__empty rw-routines__empty--error" data-testid="bot-routines-error">
            <AlertTriangle className="rw-icon rw-icon--xs" aria-hidden />
            <span>{loadError}</span>
            <button
              type="button"
              className="rw-btn rw-btn--sm"
              data-testid="bot-routines-retry"
              onClick={() => void loadBotRoutines(bot.id, { force: true }).catch(() => undefined)}
            >
              Retry
            </button>
          </div>
        ) : (!loaded || loading) && sortedRoutines.length === 0 ? (
          <div className="rw-routines__empty" data-testid="bot-routines-loading">
            <LoaderCircle className="rw-icon rw-icon--xs rw-spin" aria-hidden />
            <span>Loading routines…</span>
          </div>
        ) : sortedRoutines.length === 0 ? (
          <div className="rw-routines__empty" data-testid="bot-routines-empty">
            No routines yet — ask a bot to schedule one.
          </div>
        ) : (
          <ul className="rw-routines__list" data-testid="bot-routines-list">
            {sortedRoutines.map((routine) => (
              <RemoteRoutineRow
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
