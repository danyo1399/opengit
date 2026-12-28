/**
 * Per-bot unified Tasks sub-view for Remote Web (shared by top-level bots and
 * sub-bots from #185). Strictly CSP-safe (zero inline styles).
 */
import { useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUpRight,
  Bot,
  Briefcase,
  CheckCircle2,
  Clock,
  Eye,
  Hourglass,
  ListTodo,
  LoaderCircle,
  MessageSquare,
  Radio,
  RefreshCw,
  Terminal,
  Workflow,
  XCircle,
} from 'lucide-react'
import {
  botTaskKindLabel,
  botTaskStatusLabel,
  buildCancelTaskConfirmationCopy,
  fallbackBotAvatarColor,
  fallbackBotAvatarEmoji,
  formatTaskDurationMs,
  isActiveBotTaskStatus,
  type BotAvatarColorId,
  type BotTaskKind,
  type BotTaskStatus,
  type BotTaskSummary,
} from '@shared/bots'
import type { RemoteWebBotSummary } from '@shared/remoteWeb'
import { cx } from '@renderer/util/cx'
import { useRemoteBots } from '../store'
import { ConfirmDialog } from './Dialogs'
import { BotAvatar, type RemoteBotAvatarSubject } from './TranscriptView'

const EMPTY_TASKS: BotTaskSummary[] = []

type TaskFilter = 'all' | 'active' | BotTaskKind

function kindIcon(kind: BotTaskKind) {
  switch (kind) {
    case 'direct_wait':
      return MessageSquare
    case 'channel_wait':
      return Radio
    case 'cli_watch':
      return Eye
    case 'background_job':
      return Briefcase
    case 'workflow_run':
      return Workflow
  }
}

function statusTone(status: BotTaskStatus): string {
  switch (status) {
    case 'running':
      return 'running'
    case 'waiting':
    case 'queued':
      return 'waiting'
    case 'waiting_approval':
    case 'paused':
      return 'attention'
    case 'completed':
      return 'completed'
    case 'failed':
    case 'timed_out':
      return 'failed'
    case 'cancelled':
      return 'cancelled'
  }
}

function targetAvatar(
  task: BotTaskSummary,
  botsById: ReadonlyMap<string, RemoteWebBotSummary>,
): RemoteBotAvatarSubject | null {
  if (task.target.kind !== 'bot') return null
  const live = botsById.get(task.target.id)
  if (live) return live
  return {
    id: task.target.id,
    name: task.target.name,
    avatarKind: task.target.avatarKind ?? 'emoji',
    avatarColor: (task.target.avatarColor as BotAvatarColorId | undefined) ?? fallbackBotAvatarColor(task.target.id),
    avatarEmoji: task.target.avatarEmoji ?? fallbackBotAvatarEmoji(task.target.id),
    avatarImageVersion: task.target.avatarImageVersion ?? null,
  }
}

function RemoteTaskRow({
  botId,
  task,
  nowMs,
  botsById,
  onRequestCancel,
  cancelling,
  degraded,
  onJumpToMessage,
}: {
  botId: string
  task: BotTaskSummary
  nowMs: number
  botsById: ReadonlyMap<string, RemoteWebBotSummary>
  onRequestCancel: (task: BotTaskSummary) => void
  cancelling: boolean
  degraded: boolean
  onJumpToMessage?: (messageId: number) => void
}) {
  const openBot = useRemoteBots((s) => s.openBot)
  const active = isActiveBotTaskStatus(task.status)
  const KindIcon = kindIcon(task.kind)
  const avatar = targetAvatar(task, botsById)
  const durationMs = active
    ? Math.max(0, nowMs - (task.startedAt ?? task.createdAt))
    : Math.max(0, (task.finishedAt ?? task.updatedAt) - (task.startedAt ?? task.createdAt))

  const canOpenTargetBot = task.target.kind === 'bot' && !task.target.deleted && botsById.has(task.target.id)
  const canOpenChannel = task.kind === 'channel_wait' && Boolean(task.refs.channelId) && botsById.has(task.refs.channelId!)
  const outgoingMsgNum =
    task.refs.outgoingMessageId && /^\d+$/.test(task.refs.outgoingMessageId)
      ? Number(task.refs.outgoingMessageId)
      : null

  return (
    <li
      className={cx('rw-task-item', `rw-task-item--${statusTone(task.status)}`)}
      data-testid="bot-task-row"
      data-task-id={task.taskId}
      data-task-kind={task.kind}
      data-task-status={task.status}
    >
      <div className="rw-task-item__head">
        <span className="rw-task-kind-pill" data-testid="bot-task-kind">
          <KindIcon className="rw-icon-xs" aria-hidden />
          <span>{botTaskKindLabel(task.kind)}</span>
        </span>
        <span
          className={cx('rw-task-status', `rw-task-status--${statusTone(task.status)}`)}
          data-testid="bot-task-status"
        >
          {active && task.status === 'running' && <LoaderCircle className="rw-icon-xs rw-spin" aria-hidden />}
          {active && task.status !== 'running' && <Hourglass className="rw-icon-xs" aria-hidden />}
          {task.status === 'completed' && <CheckCircle2 className="rw-icon-xs" aria-hidden />}
          {(task.status === 'failed' || task.status === 'timed_out') && (
            <AlertTriangle className="rw-icon-xs" aria-hidden />
          )}
          {task.status === 'cancelled' && <XCircle className="rw-icon-xs" aria-hidden />}
          <span>{botTaskStatusLabel(task.status)}</span>
        </span>
        <span className="rw-task-duration" data-testid="bot-task-duration">
          <Clock className="rw-icon-xs" aria-hidden />
          <span>{formatTaskDurationMs(durationMs)}</span>
        </span>
      </div>

      <div className="rw-task-item__title" data-testid="bot-task-title">
        {task.title}
      </div>

      <div className="rw-task-item__meta">
        <span className="rw-task-target" data-testid="bot-task-target">
          {avatar ? (
            <BotAvatar bot={avatar} size="sm" />
          ) : task.target.kind === 'cli_agent' ? (
            <Terminal className="rw-icon-xs" aria-hidden />
          ) : task.target.kind === 'workflow' ? (
            <Workflow className="rw-icon-xs" aria-hidden />
          ) : task.target.kind === 'job' ? (
            <Briefcase className="rw-icon-xs" aria-hidden />
          ) : (
            <Bot className="rw-icon-xs" aria-hidden />
          )}
          <span className="rw-task-target__name">
            {task.target.name}
            {task.target.deleted ? ' (deleted)' : ''}
          </span>
          {task.target.secondaryLabel && (
            <span className="rw-task-target__secondary">{task.target.secondaryLabel}</span>
          )}
        </span>

        {task.metadata?.waitReason && active && (
          <span className="rw-task-chip">{task.metadata.waitReason}</span>
        )}
        {task.metadata?.until && (
          <span className="rw-task-chip">until: {task.metadata.until}</span>
        )}
        {task.refs.traceId && (
          <span className="rw-task-chip">trace {task.refs.traceId.slice(0, 8)}</span>
        )}
      </div>

      {!active && (task.outcome || task.error) && (
        <div
          className={cx(
            'rw-task-outcome',
            (task.status === 'failed' || task.status === 'timed_out' || task.metadata?.resultTone === 'warning') &&
              'rw-task-outcome--error',
          )}
          data-testid="bot-task-outcome"
        >
          {task.error ? task.error : `Outcome: ${task.outcome}`}
        </div>
      )}

      <div className="rw-task-actions">
        {outgoingMsgNum !== null && onJumpToMessage && (
          <button
            type="button"
            className="rw-btn rw-btn--xs"
            onClick={() => onJumpToMessage(outgoingMsgNum)}
            data-testid="bot-task-jump-message"
          >
            <MessageSquare className="rw-icon-xs" aria-hidden />
            <span>Message #{outgoingMsgNum}</span>
          </button>
        )}
        {canOpenChannel && task.refs.channelId ? (
          <button
            type="button"
            className="rw-btn rw-btn--xs"
            onClick={() => void openBot(task.refs.channelId!, { subView: 'channel' })}
            data-testid="bot-task-open-target"
          >
            <ArrowUpRight className="rw-icon-xs" aria-hidden />
            <span>Open channel</span>
          </button>
        ) : canOpenTargetBot ? (
          <button
            type="button"
            className="rw-btn rw-btn--xs"
            onClick={() => void openBot(task.target.id)}
            data-testid="bot-task-open-target"
          >
            <ArrowUpRight className="rw-icon-xs" aria-hidden />
            <span>Open {task.target.name}</span>
          </button>
        ) : task.kind === 'workflow_run' ? (
          <button
            type="button"
            className="rw-btn rw-btn--xs"
            onClick={() => void openBot(botId, { subView: 'workflows' })}
            data-testid="bot-task-open-target"
          >
            <ArrowUpRight className="rw-icon-xs" aria-hidden />
            <span>Open workflows</span>
          </button>
        ) : null}

        {task.cancellable && (
          <button
            type="button"
            className="rw-btn rw-btn--xs rw-btn--danger"
            disabled={cancelling || degraded}
            onClick={() => onRequestCancel(task)}
            data-testid="bot-task-cancel-btn"
          >
            {cancelling ? (
              <LoaderCircle className="rw-icon-xs rw-spin" aria-hidden />
            ) : (
              <XCircle className="rw-icon-xs" aria-hidden />
            )}
            <span>{cancelling ? 'Cancelling…' : 'Cancel'}</span>
          </button>
        )}
      </div>
    </li>
  )
}

export function TasksSubView({
  bot,
  onBack,
  onJumpToMessage,
}: {
  bot: RemoteWebBotSummary
  onBack: () => void
  onJumpToMessage?: (messageId: number) => void
}) {
  const bots = useRemoteBots((s) => s.bots)
  const degraded = useRemoteBots((s) => Boolean(s.degraded))
  const tasks = useRemoteBots((s) => s.tasksByBot[bot.id] ?? EMPTY_TASKS)
  const loaded = useRemoteBots((s) => Boolean(s.tasksLoadedByBot[bot.id]))
  const loading = useRemoteBots((s) => Boolean(s.tasksLoadingByBot[bot.id]))
  const error = useRemoteBots((s) => s.tasksErrorByBot[bot.id] ?? null)
  const loadBotTasks = useRemoteBots((s) => s.loadBotTasks)
  const cancelBotTask = useRemoteBots((s) => s.cancelBotTask)
  const pushToast = useRemoteBots((s) => s.pushToast)

  const [filter, setFilter] = useState<TaskFilter>('all')
  const [nowMs, setNowMs] = useState(() => Date.now())
  const [pendingCancelTask, setPendingCancelTask] = useState<BotTaskSummary | null>(null)
  const [cancellingId, setCancellingId] = useState<string | null>(null)

  useEffect(() => {
    void loadBotTasks(bot.id, { force: !loaded }).catch(() => undefined)
  }, [bot.id, loadBotTasks, loaded])

  const hasActiveTasks = useMemo(() => tasks.some((t) => isActiveBotTaskStatus(t.status)), [tasks])
  useEffect(() => {
    if (!hasActiveTasks) return
    const timer = setInterval(() => setNowMs(Date.now()), 1_000)
    return () => clearInterval(timer)
  }, [hasActiveTasks])

  const botsById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots])

  const filteredTasks = useMemo(() => {
    if (filter === 'all') return tasks
    if (filter === 'active') return tasks.filter((t) => isActiveBotTaskStatus(t.status))
    return tasks.filter((t) => t.kind === filter)
  }, [tasks, filter])

  const activeTasks = useMemo(
    () => filteredTasks.filter((t) => isActiveBotTaskStatus(t.status)),
    [filteredTasks],
  )
  const terminalTasks = useMemo(
    () => filteredTasks.filter((t) => !isActiveBotTaskStatus(t.status)),
    [filteredTasks],
  )
  const totalActiveCount = useMemo(() => tasks.filter((t) => isActiveBotTaskStatus(t.status)).length, [tasks])

  const confirmCopy = pendingCancelTask ? buildCancelTaskConfirmationCopy(pendingCancelTask) : null

  const handleConfirmCancel = async () => {
    if (!pendingCancelTask) return
    const task = pendingCancelTask
    setCancellingId(task.taskId)
    try {
      const result = await cancelBotTask(bot.id, task.taskId)
      if (!result.ok) {
        pushToast('error', 'Could not cancel task', result.error || 'Cancellation failed.')
      } else if (result.outcome === 'partial') {
        pushToast(
          'error',
          'Task cancelled with partial cleanup',
          result.partialErrors?.join('; ') || 'Wait cancelled, but target cleanup could not be fully confirmed.',
        )
      } else if (result.outcome === 'already_terminal') {
        pushToast('info', 'Task already finished', `Status is ${botTaskStatusLabel(result.status ?? task.status)}.`)
      } else if (result.kind === 'cli_watch') {
        pushToast('info', 'CLI watch cancelled', 'The CLI agent session itself is still running.')
      } else {
        pushToast('info', 'Task cancelled', task.title)
      }
    } finally {
      setCancellingId(null)
      setPendingCancelTask(null)
    }
  }

  return (
    <div className="rw-subview rw-tasks-view" data-testid="bot-tasks-view" data-bot-id={bot.id}>
      <div className="rw-subview__header">
        <button
          type="button"
          className="rw-icon-btn"
          aria-label="Back to chat"
          data-testid="bot-tasks-back"
          onClick={onBack}
        >
          <ArrowLeft className="rw-icon" aria-hidden />
        </button>
        <div className="rw-subview__title">
          <ListTodo className="rw-icon" aria-hidden />
          <span>Tasks</span>
          {totalActiveCount > 0 && (
            <span className="rw-tasks-active-pill" data-testid="bot-tasks-active-count">
              {totalActiveCount} active
            </span>
          )}
        </div>
        <button
          type="button"
          className="rw-icon-btn"
          aria-label="Refresh tasks"
          data-testid="bot-tasks-refresh"
          onClick={() => void loadBotTasks(bot.id, { force: true }).catch(() => undefined)}
        >
          <RefreshCw className="rw-icon" aria-hidden />
        </button>
      </div>

      <div className="rw-tasks-filters" role="tablist" aria-label="Filter tasks" data-testid="bot-tasks-filters">
        {(
          [
            ['all', 'All'],
            ['active', `Active${totalActiveCount > 0 ? ` (${totalActiveCount})` : ''}`],
            ['direct_wait', 'Direct'],
            ['channel_wait', 'Channel'],
            ['cli_watch', 'CLI watch'],
            ['background_job', 'Jobs'],
            ['workflow_run', 'Workflows'],
          ] as Array<[TaskFilter, string]>
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={filter === key}
            className={cx('rw-tasks-filter-chip', filter === key && 'rw-tasks-filter-chip--active')}
            onClick={() => setFilter(key)}
            data-testid={`bot-tasks-filter-${key}`}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="rw-subview__body rw-tasks-body">
        {loading && !loaded ? (
          <div className="rw-empty" data-testid="bot-tasks-loading">
            <LoaderCircle className="rw-icon rw-spin" aria-hidden />
            <span>Loading tasks…</span>
          </div>
        ) : error && !loaded ? (
          <div className="rw-empty rw-empty--error" data-testid="bot-tasks-error">
            <AlertTriangle className="rw-icon" aria-hidden />
            <p>{error}</p>
            <button
              type="button"
              className="rw-btn"
              onClick={() => void loadBotTasks(bot.id, { force: true }).catch(() => undefined)}
            >
              Retry
            </button>
          </div>
        ) : filteredTasks.length === 0 ? (
          <div className="rw-empty" data-testid="bot-tasks-empty">
            <ListTodo className="rw-empty__icon" aria-hidden />
            <p className="rw-empty__title">{tasks.length === 0 ? 'No tasks yet' : 'No matching tasks'}</p>
            <p className="rw-empty__desc">
              {tasks.length === 0
                ? 'Active and recent async work appears here: direct bot-to-bot message waits, channel mention waits, CLI agent watches, bot background jobs, and workflow runs.'
                : 'Try switching the filter above to inspect other task kinds or recent finished tasks.'}
            </p>
          </div>
        ) : (
          <>
            {activeTasks.length > 0 && (
              <section className="rw-tasks-section" aria-label="Active tasks" data-testid="bot-tasks-active-section">
                <h4 className="rw-tasks-section__title">Active ({activeTasks.length})</h4>
                <ul className="rw-tasks-list">
                  {activeTasks.map((task) => (
                    <RemoteTaskRow
                      key={task.taskId}
                      botId={bot.id}
                      task={task}
                      nowMs={nowMs}
                      botsById={botsById}
                      onRequestCancel={setPendingCancelTask}
                      cancelling={cancellingId === task.taskId}
                      degraded={degraded}
                      onJumpToMessage={onJumpToMessage}
                    />
                  ))}
                </ul>
              </section>
            )}

            {terminalTasks.length > 0 && (
              <section className="rw-tasks-section" aria-label="Recent tasks" data-testid="bot-tasks-recent-section">
                <h4 className="rw-tasks-section__title">Recent ({terminalTasks.length})</h4>
                <ul className="rw-tasks-list">
                  {terminalTasks.map((task) => (
                    <RemoteTaskRow
                      key={task.taskId}
                      botId={bot.id}
                      task={task}
                      nowMs={nowMs}
                      botsById={botsById}
                      onRequestCancel={setPendingCancelTask}
                      cancelling={cancellingId === task.taskId}
                      degraded={degraded}
                      onJumpToMessage={onJumpToMessage}
                    />
                  ))}
                </ul>
              </section>
            )}
          </>
        )}
      </div>

      {pendingCancelTask && confirmCopy && (
        <ConfirmDialog
          title={confirmCopy.title}
          description={confirmCopy.body}
          body={confirmCopy.note ? <p className="rw-confirm-note">{confirmCopy.note}</p> : undefined}
          confirmLabel={confirmCopy.confirmLabel}
          danger
          onConfirm={() => handleConfirmCancel()}
          onClose={() => {
            if (!cancellingId) setPendingCancelTask(null)
          }}
        />
      )}
    </div>
  )
}
