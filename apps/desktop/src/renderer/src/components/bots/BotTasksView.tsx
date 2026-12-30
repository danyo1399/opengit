/**
 * Unified per-bot Tasks sub-view inside the Desktop Bots pane (shared by both
 * top-level bots and sub-bots from #185).
 *
 * Displays active tasks first and bounded recent terminal tasks across:
 * - Direct bot-to-bot message waits
 * - Channel mention waits
 * - CLI agent watches
 * - Bot-owned background jobs
 * - Bot-owned / run-as workflow runs
 *
 * Includes status pills, target descriptors with live avatar/deleted fallback,
 * elapsed time/duration, lineage/navigation links, and confirmed cancellation
 * with structured idempotent/partial/error handling.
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
  type BotSummary,
  type BotTaskKind,
  type BotTaskStatus,
  type BotTaskSummary,
} from '@shared/bots'
import { useBots } from '@renderer/state/botStore'
import { navigateToCliSessions, navigateToJobs, navigateToWorkflows } from '@renderer/util/windowNavigation'
import { toast } from '@renderer/state/uiStore'
import { IconButton } from '@renderer/ui/Button'
import { confirm } from '@renderer/ui/confirm'
import { cx } from '@renderer/util/cx'
import { BotAvatar, type BotAvatarSubject } from './BotAvatar'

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

function targetAvatarSubject(
  task: BotTaskSummary,
  botsById: ReadonlyMap<string, BotSummary>,
): BotAvatarSubject | null {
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

function TaskRow({
  botId,
  task,
  nowMs,
  botsById,
  onJumpToMessage,
}: {
  botId: string
  task: BotTaskSummary
  nowMs: number
  botsById: ReadonlyMap<string, BotSummary>
  onJumpToMessage?: (messageId: number) => void
}) {
  const openBot = useBots((s) => s.openBot)
  const cancelBotTask = useBots((s) => s.cancelBotTask)
  const degraded = useBots((s) => s.degraded)
  const [cancelling, setCancelling] = useState(false)

  const active = isActiveBotTaskStatus(task.status)
  const KindIcon = kindIcon(task.kind)
  const avatar = targetAvatarSubject(task, botsById)
  const durationMs = active
    ? Math.max(0, nowMs - (task.startedAt ?? task.createdAt))
    : Math.max(0, (task.finishedAt ?? task.updatedAt) - (task.startedAt ?? task.createdAt))

  const handleCancel = async () => {
    if (!task.cancellable || cancelling || degraded) return
    const copy = buildCancelTaskConfirmationCopy(task)
    const confirmed = await confirm({
      title: copy.title,
      description: copy.body,
      ...(copy.note ? { body: copy.note } : {}),
      confirmLabel: copy.confirmLabel,
      danger: true,
    })
    if (!confirmed) return
    setCancelling(true)
    try {
      const result = await cancelBotTask(botId, task.taskId)
      if (!result.ok) {
        toast('error', 'Could not cancel task', result.error || 'Cancellation failed.')
      } else if (result.outcome === 'partial') {
        toast(
          'warning',
          'Task cancelled with partial cleanup',
          result.partialErrors?.join('; ') || 'The wait record was cancelled, but target cleanup could not be fully confirmed.',
        )
      } else if (result.outcome === 'already_terminal') {
        toast('info', 'Task already finished', `Status is ${botTaskStatusLabel(result.status ?? task.status)}.`)
      } else if (result.kind === 'cli_watch') {
        toast('info', 'CLI watch cancelled', 'The CLI agent session itself is still running.')
      } else {
        toast('info', 'Task cancelled', task.title)
      }
    } finally {
      setCancelling(false)
    }
  }

  const canOpenTargetBot = task.target.kind === 'bot' && !task.target.deleted && botsById.has(task.target.id)
  const canOpenChannel = task.kind === 'channel_wait' && Boolean(task.refs.channelId) && botsById.has(task.refs.channelId!)
  const outgoingMsgNum =
    task.refs.outgoingMessageId && /^\d+$/.test(task.refs.outgoingMessageId)
      ? Number(task.refs.outgoingMessageId)
      : null

  const handleOpenTarget = () => {
    if (canOpenChannel && task.refs.channelId) {
      void openBot(task.refs.channelId, { subView: 'channel' })
      return
    }
    if (canOpenTargetBot) {
      void openBot(task.target.id)
      return
    }
    if (task.kind === 'background_job') {
      navigateToJobs()
      return
    }
    if (task.kind === 'workflow_run') {
      navigateToWorkflows()
      return
    }
    if (task.kind === 'cli_watch') {
      navigateToCliSessions(task.refs.cliAgentId ?? undefined)
    }
  }

  const openTargetLabel = canOpenChannel
    ? 'Open channel'
    : canOpenTargetBot
      ? `Open ${task.target.name}`
      : task.kind === 'background_job'
        ? 'Open Background jobs'
        : task.kind === 'workflow_run'
          ? 'Open Workflows'
          : task.kind === 'cli_watch'
            ? 'Open CLI sessions'
            : null

  return (
    <li
      className={cx('og-bots__task-item', `og-bots__task-item--${statusTone(task.status)}`)}
      data-testid="bot-task-row"
      data-task-id={task.taskId}
      data-task-kind={task.kind}
      data-task-status={task.status}
    >
      <div className="og-bots__task-head">
        <span className="og-bots__task-kind-pill" data-testid="bot-task-kind">
          <KindIcon className="og-bots__task-kind-icon" aria-hidden />
          <span>{botTaskKindLabel(task.kind)}</span>
        </span>
        <span
          className={cx('og-bots__task-status', `og-bots__task-status--${statusTone(task.status)}`)}
          data-testid="bot-task-status"
        >
          {active && task.status === 'running' && <LoaderCircle className="og-spin og-bots__task-status-icon" aria-hidden />}
          {active && task.status !== 'running' && <Hourglass className="og-bots__task-status-icon" aria-hidden />}
          {task.status === 'completed' && <CheckCircle2 className="og-bots__task-status-icon" aria-hidden />}
          {(task.status === 'failed' || task.status === 'timed_out') && (
            <AlertTriangle className="og-bots__task-status-icon" aria-hidden />
          )}
          {task.status === 'cancelled' && <XCircle className="og-bots__task-status-icon" aria-hidden />}
          <span>{botTaskStatusLabel(task.status)}</span>
        </span>
        <span
          className="og-bots__task-duration"
          data-testid="bot-task-duration"
          title={active ? 'Elapsed time' : 'Total duration'}
        >
          <Clock className="og-bots__task-duration-icon" aria-hidden />
          <span>{formatTaskDurationMs(durationMs)}</span>
        </span>
      </div>

      <div className="og-bots__task-title" data-testid="bot-task-title">
        {task.title}
      </div>

      <div className="og-bots__task-meta">
        <span className="og-bots__task-target" data-testid="bot-task-target">
          {avatar ? (
            <BotAvatar bot={avatar} size="sm" />
          ) : task.target.kind === 'cli_agent' ? (
            <Terminal className="og-bots__task-target-icon" aria-hidden />
          ) : task.target.kind === 'workflow' ? (
            <Workflow className="og-bots__task-target-icon" aria-hidden />
          ) : task.target.kind === 'job' ? (
            <Briefcase className="og-bots__task-target-icon" aria-hidden />
          ) : (
            <Bot className="og-bots__task-target-icon" aria-hidden />
          )}
          <span className="og-bots__task-target-name">
            {task.target.name}
            {task.target.deleted ? ' (deleted)' : ''}
          </span>
          {task.target.secondaryLabel && (
            <span className="og-bots__task-target-secondary">{task.target.secondaryLabel}</span>
          )}
        </span>

        {task.metadata?.waitReason && active && (
          <span className="og-bots__task-chip">{task.metadata.waitReason}</span>
        )}
        {task.metadata?.until && (
          <span className="og-bots__task-chip">until: {task.metadata.until}</span>
        )}
        {task.refs.traceId && (
          <span className="og-bots__task-chip" title={`Trace ${task.refs.traceId}`}>
            trace {task.refs.traceId.slice(0, 8)}
          </span>
        )}
      </div>

      {!active && (task.outcome || task.error) && (
        <div
          className={cx(
            'og-bots__task-outcome',
            (task.status === 'failed' || task.status === 'timed_out' || task.metadata?.resultTone === 'warning') &&
              'og-bots__task-outcome--error',
          )}
          data-testid="bot-task-outcome"
        >
          {task.error ? task.error : `Outcome: ${task.outcome}`}
        </div>
      )}

      <div className="og-bots__task-actions">
        {outgoingMsgNum !== null && onJumpToMessage && (
          <button
            type="button"
            className="og-bots__task-action-btn"
            onClick={() => onJumpToMessage(outgoingMsgNum)}
            data-testid="bot-task-jump-message"
          >
            <MessageSquare className="og-bots__task-action-icon" aria-hidden />
            <span>Message #{outgoingMsgNum}</span>
          </button>
        )}
        {openTargetLabel && (
          <button
            type="button"
            className="og-bots__task-action-btn"
            onClick={handleOpenTarget}
            data-testid="bot-task-open-target"
          >
            <ArrowUpRight className="og-bots__task-action-icon" aria-hidden />
            <span>{openTargetLabel}</span>
          </button>
        )}
        {task.cancellable && (
          <button
            type="button"
            className="og-bots__task-action-btn og-bots__task-action-btn--danger"
            disabled={cancelling || Boolean(degraded)}
            onClick={() => void handleCancel()}
            data-testid="bot-task-cancel-btn"
          >
            {cancelling ? (
              <LoaderCircle className="og-spin og-bots__task-action-icon" aria-hidden />
            ) : (
              <XCircle className="og-bots__task-action-icon" aria-hidden />
            )}
            <span>{cancelling ? 'Cancelling…' : 'Cancel'}</span>
          </button>
        )}
      </div>
    </li>
  )
}

export function BotTasksView({
  bot,
  onBack,
  onJumpToMessage,
}: {
  bot: BotSummary
  onBack: () => void
  onJumpToMessage?: (messageId: number) => void
}) {
  const bots = useBots((s) => s.bots)
  const tasks = useBots((s) => s.tasksByBot[bot.id] ?? EMPTY_TASKS)
  const loaded = useBots((s) => Boolean(s.tasksLoadedByBot[bot.id]))
  const loading = useBots((s) => Boolean(s.tasksLoadingByBot[bot.id]))
  const error = useBots((s) => s.tasksErrorByBot[bot.id] ?? null)
  const loadBotTasks = useBots((s) => s.loadBotTasks)

  const [filter, setFilter] = useState<TaskFilter>('all')
  const [nowMs, setNowMs] = useState(() => Date.now())

  useEffect(() => {
    void loadBotTasks(bot.id, { force: !loaded })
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

  return (
    <div className="og-bots__subview og-bots__tasks-view" data-testid="bot-tasks-view" data-bot-id={bot.id}>
      <div className="og-bots__subview-head">
        <IconButton
          icon={ArrowLeft}
          label="Back to chat"
          tip="Back to chat"
          size="sm"
          onClick={onBack}
          data-testid="bot-tasks-back"
        />
        <span className="og-bots__subview-title">
          <ListTodo className="og-bots__subview-title-icon" aria-hidden />
          Tasks
        </span>
        {totalActiveCount > 0 && (
          <span className="og-bots__tasks-active-pill" data-testid="bot-tasks-active-count">
            {totalActiveCount} active
          </span>
        )}
        <div className="og-bots__subview-head-actions">
          <IconButton
            icon={RefreshCw}
            label="Refresh tasks"
            tip="Refresh tasks"
            size="sm"
            onClick={() => void loadBotTasks(bot.id, { force: true })}
            data-testid="bot-tasks-refresh"
          />
        </div>
      </div>

      <div className="og-bots__tasks-filters" role="tablist" aria-label="Filter tasks" data-testid="bot-tasks-filters">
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
            className={cx('og-bots__tasks-filter-chip', filter === key && 'og-bots__tasks-filter-chip--active')}
            onClick={() => setFilter(key)}
            data-testid={`bot-tasks-filter-${key}`}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="og-bots__tasks-body">
        {loading && !loaded ? (
          <div className="og-bots__subview-state" data-testid="bot-tasks-loading">
            <LoaderCircle className="og-spin" aria-hidden />
            <span>Loading tasks…</span>
          </div>
        ) : error && !loaded ? (
          <div className="og-bots__subview-state og-bots__subview-state--error" data-testid="bot-tasks-error">
            <AlertTriangle aria-hidden />
            <span>{error}</span>
            <button
              type="button"
              className="og-link-btn"
              onClick={() => void loadBotTasks(bot.id, { force: true })}
            >
              Retry
            </button>
          </div>
        ) : filteredTasks.length === 0 ? (
          <div className="og-bots__subview-empty" data-testid="bot-tasks-empty">
            <ListTodo className="og-bots__subview-empty-icon" aria-hidden />
            <p className="og-bots__subview-empty-title">
              {tasks.length === 0 ? 'No tasks yet' : 'No matching tasks'}
            </p>
            <p className="og-bots__subview-empty-desc">
              {tasks.length === 0
                ? 'Active and recent async work appears here: direct bot-to-bot message waits, channel mention waits, CLI agent watches, bot background jobs, and workflow runs.'
                : 'Try switching the filter above to inspect other task kinds or recent finished tasks.'}
            </p>
          </div>
        ) : (
          <>
            {activeTasks.length > 0 && (
              <section className="og-bots__tasks-section" aria-label="Active tasks" data-testid="bot-tasks-active-section">
                <h4 className="og-bots__tasks-section-title">Active ({activeTasks.length})</h4>
                <ul className="og-bots__tasks-list">
                  {activeTasks.map((task) => (
                    <TaskRow
                      key={task.taskId}
                      botId={bot.id}
                      task={task}
                      nowMs={nowMs}
                      botsById={botsById}
                      onJumpToMessage={onJumpToMessage}
                    />
                  ))}
                </ul>
              </section>
            )}

            {terminalTasks.length > 0 && (
              <section className="og-bots__tasks-section" aria-label="Recent tasks" data-testid="bot-tasks-recent-section">
                <h4 className="og-bots__tasks-section-title">Recent ({terminalTasks.length})</h4>
                <ul className="og-bots__tasks-list">
                  {terminalTasks.map((task) => (
                    <TaskRow
                      key={task.taskId}
                      botId={bot.id}
                      task={task}
                      nowMs={nowMs}
                      botsById={botsById}
                      onJumpToMessage={onJumpToMessage}
                    />
                  ))}
                </ul>
              </section>
            )}
          </>
        )}
      </div>
    </div>
  )
}
