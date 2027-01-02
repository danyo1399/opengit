/**
 * Global CLI Sessions view: profile-wide list of all recorded CLI agent sessions
 * with filters/search, degraded SQLite handling, and a read-only detail inspector
 * showing lifecycle metadata, frozen launch configuration, and full untruncated
 * transcript timeline with live appends and backward pagination.
 */
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  Brain,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  FolderOpen,
  GitBranch,
  History,
  MessageSquare,
  RefreshCw,
  Search,
  SquareTerminal,
  Wrench,
  X,
  XCircle,
} from 'lucide-react'
import { resolveDisplayModelAndEffort } from '@shared/opencodeConfig'
import {
  cliAgentLifecycleState,
  type CliAgentLifecycleState,
  type CliAgentListFilter,
  type CliAgentMessageRecord,
  type CliAgentRecord,
  type CliAgentTurnCompletionRecord,
  type OpengitDatabaseDegradedInfo,
} from '@shared/cliAgents'
import {
  cliAgentActivityTimestamp,
  cliAgentDisplayName,
  cliAgentSessionTitle,
  filterCliAgents,
  formatLaunchConfigText,
  formatToolPayloadText,
  formatTranscriptText,
  groupCliAgentTranscript,
  MISSING_CONFIG_NOTICE,
  type CliTranscriptBlock,
  type CliTranscriptTurn,
} from '@shared/cliSessions'
import { resolveRepoDisplayName } from '@shared/settings'
import { copyText } from '@renderer/state/actions/repository'
import { useApp } from '@renderer/state/appStore'
import { useCliAgents } from '@renderer/state/cliAgentsStore'
import { MarkdownView } from '@renderer/components/code/MarkdownView'
import { AgentIcon } from '@renderer/ui/AgentIcon'
import { Button, IconButton } from '@renderer/ui/Button'
import { Banner, EmptyState } from '@renderer/ui/Misc'
import { cx } from '@renderer/util/cx'
import { baseName, formatDuration, fullDateTime, relativeTime } from '@renderer/util/format'
import '../styles/cli-sessions.css'

type StatusFilter = 'all' | CliAgentLifecycleState
type DatePreset = 'any' | '24h' | '7d' | '30d' | 'custom'
type DateField = 'activity' | 'createdAt'

const STATUS_CHIPS: ReadonlyArray<{ id: StatusFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'working', label: 'Working' },
  { id: 'idle', label: 'Idle' },
  { id: 'ended', label: 'Ended' },
]

function lifecycleBadgeLabel(agent: CliAgentRecord): string {
  const state = cliAgentLifecycleState(agent)
  if (state === 'working') return 'Working'
  if (state === 'idle') return 'Idle'
  if (agent.exitCode !== null && agent.exitCode !== 0) return `Exited (${agent.exitCode})`
  return 'Ended'
}

function isFailedExit(agent: CliAgentRecord): boolean {
  return agent.endedAt !== null && agent.exitCode !== null && agent.exitCode !== 0
}

function repoLabelFor(repoPath: string, repoAliases: Record<string, string>, repoCommonDirs: Record<string, string>): string {
  const fallbackName = baseName(repoPath) || repoPath
  const commonDir = repoCommonDirs[repoPath.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()]
  return resolveRepoDisplayName(repoAliases, { repoPath, commonDir, fallbackName })
}

function checkoutLabelFor(agent: CliAgentRecord, repoLabel: string): string {
  if (agent.worktreePath) {
    const wtName = baseName(agent.worktreePath) || agent.worktreePath
    return `${repoLabel} / ${wtName}`
  }
  return repoLabel
}

function parseDateBound(value: string, endOfDay: boolean): number | undefined {
  if (!value) return undefined
  const [y, m, d] = value.split('-').map(Number)
  if (!y || !m || !d) return undefined
  const date = endOfDay ? new Date(y, m - 1, d, 23, 59, 59, 999) : new Date(y, m - 1, d, 0, 0, 0, 0)
  const ms = date.getTime()
  return Number.isFinite(ms) ? ms : undefined
}

function dateBoundsFor(
  preset: DatePreset,
  customFrom: string,
  customTo: string,
  now: number,
): { fromAt?: number; toAt?: number } {
  switch (preset) {
    case '24h':
      return { fromAt: now - 24 * 60 * 60 * 1000 }
    case '7d':
      return { fromAt: now - 7 * 24 * 60 * 60 * 1000 }
    case '30d':
      return { fromAt: now - 30 * 24 * 60 * 60 * 1000 }
    case 'custom':
      return {
        fromAt: parseDateBound(customFrom, false),
        toAt: parseDateBound(customTo, true),
      }
    default:
      return {}
  }
}

export interface CliSessionListRowProps {
  agent: CliAgentRecord
  selected: boolean
  repoLabel: string
  now: number
  onSelect: (id: string) => void
}

/** Memoized session summary row in the left list pane. */
export const CliSessionListRow = memo(function CliSessionListRow({
  agent,
  selected,
  repoLabel,
  now,
  onSelect,
}: CliSessionListRowProps) {
  const lifecycle = cliAgentLifecycleState(agent)
  const failed = isFailedExit(agent)
  const title = cliAgentSessionTitle(agent)
  const agentName = cliAgentDisplayName(agent)
  const lastActivity = cliAgentActivityTimestamp(agent)
  const preview = agent.activity?.trim() || (agent.sessionName && agent.task ? agent.task.split(/\r?\n/)[0]?.trim() : '')
  const checkoutContext = checkoutLabelFor(agent, repoLabel)

  return (
    <button
      type="button"
      className={cx('og-cli-sessions__row', selected && 'og-cli-sessions__row--selected')}
      data-testid="cli-session-row"
      data-agent-id={agent.id}
      data-harness-id={agent.harnessId}
      data-status={lifecycle}
      aria-pressed={selected}
      onClick={() => onSelect(agent.id)}
    >
      <div className="og-cli-sessions__row-top">
        <AgentIcon agentId={agent.harnessId} agentName={agentName} className="og-cli-sessions__row-icon" />
        <span className="og-cli-sessions__row-title" data-testid="cli-session-row-title" title={title}>
          {title}
        </span>
        <span
          className={cx(
            'og-cli-sessions__badge',
            failed ? 'og-cli-sessions__badge--failed' : `og-cli-sessions__badge--${lifecycle}`,
          )}
          data-testid="cli-session-status-badge"
        >
          {lifecycleBadgeLabel(agent)}
        </span>
      </div>

      <div className="og-cli-sessions__row-meta">
        <span>{agentName}</span>
        <span>·</span>
        <span className="og-truncate" title={agent.worktreePath ?? agent.repoPath}>
          {checkoutContext}
        </span>
        {agent.branch && (
          <>
            <span>·</span>
            <span className="og-cli-sessions__row-branch" title={agent.branch}>
              <GitBranch aria-hidden />
              <span className="og-truncate">{agent.branch}</span>
            </span>
          </>
        )}
      </div>

      {preview && (
        <div className="og-cli-sessions__row-preview" data-testid="cli-session-row-preview" title={preview}>
          {preview}
        </div>
      )}

      <div className="og-cli-sessions__row-foot">
        <span className="mono" data-testid="cli-session-row-count">
          {agent.messageCount === 0
            ? 'No transcript'
            : agent.messageCount === 1
              ? '1 message'
              : `${agent.messageCount} messages`}
        </span>
        <span data-testid="cli-session-row-time" title={fullDateTime(lastActivity)}>
          {relativeTime(lastActivity, now)}
        </span>
      </div>
    </button>
  )
})

export interface CliSessionConfigSectionProps {
  agent: CliAgentRecord
  onCopyConfig?: (text: string) => void
}

/** Historical launch configuration card (frozen snapshot at creation time; never substitutes Preferences). */
export const CliSessionConfigSection = memo(function CliSessionConfigSection({
  agent,
  onCopyConfig,
}: CliSessionConfigSectionProps) {
  const [expanded, setExpanded] = useState(true)
  const cfg = agent.config
  const effectiveDisplay = cfg
    ? resolveDisplayModelAndEffort(cfg.harnessId, cfg.model, cfg.reasoningEffort)
    : null

  const handleCopy = () => {
    const text = formatLaunchConfigText(agent)
    if (onCopyConfig) onCopyConfig(text)
    else void copyText(text, 'Configuration')
  }

  const handleCopyCommand = () => {
    if (!cfg?.launchCommand) return
    if (onCopyConfig) onCopyConfig(cfg.launchCommand)
    else void copyText(cfg.launchCommand, 'Launch command')
  }

  return (
    <section className="og-cli-sessions__config-card" data-testid="cli-session-config">
      <div className="og-cli-sessions__section-head">
        <button
          type="button"
          className="og-cli-sessions__section-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          data-testid="cli-session-config-toggle"
        >
          {expanded ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
          <span>Launch configuration</span>
        </button>
        <button
          type="button"
          className="og-cli-sessions__copy-btn"
          onClick={handleCopy}
          data-testid="cli-session-copy-config"
        >
          <Copy aria-hidden />
          <span>Copy config</span>
        </button>
      </div>

      {expanded && (
        <>
          {!cfg ? (
            <div className="og-cli-sessions__config-missing" data-testid="cli-session-config-missing">
              <strong>{MISSING_CONFIG_NOTICE}.</strong> This session was created before launch configuration snapshots
              were captured (or discovered from a plain terminal). Basic recorded session fields are shown below; current
              Preferences values are not substituted.
              <div className="og-cli-sessions__meta-grid" style={{ marginTop: 10 }}>
                <div className="og-cli-sessions__meta-item">
                  <span className="og-cli-sessions__meta-label">Harness</span>
                  <span className="og-cli-sessions__meta-value mono">
                    {cliAgentDisplayName(agent)} ({agent.harnessId})
                  </span>
                </div>
                {agent.harnessSessionId && (
                  <div className="og-cli-sessions__meta-item">
                    <span className="og-cli-sessions__meta-label">Harness session ID</span>
                    <span className="og-cli-sessions__meta-value mono selectable">{agent.harnessSessionId}</span>
                  </div>
                )}
                <div className="og-cli-sessions__meta-item">
                  <span className="og-cli-sessions__meta-label">Working directory</span>
                  <span className="og-cli-sessions__meta-value mono selectable">{agent.cwd}</span>
                </div>
              </div>
            </div>
          ) : (
            <>
              <div className="og-cli-sessions__meta-grid">
                <div className="og-cli-sessions__meta-item">
                  <span className="og-cli-sessions__meta-label">Agent / Harness</span>
                  <span className="og-cli-sessions__meta-value" data-testid="cli-session-config-agent">
                    {cfg.agentName} <span className="mono og-faint">({cfg.harnessId})</span>
                  </span>
                </div>
                {cfg.sessionName && (
                  <div className="og-cli-sessions__meta-item">
                    <span className="og-cli-sessions__meta-label">Session name</span>
                    <span className="og-cli-sessions__meta-value selectable" data-testid="cli-session-config-session-name">
                      {cfg.sessionName}
                    </span>
                  </div>
                )}
                <div className="og-cli-sessions__meta-item">
                  <span className="og-cli-sessions__meta-label">Model</span>
                  <span className="og-cli-sessions__meta-value mono" data-testid="cli-session-config-model">
                    {effectiveDisplay?.model ? effectiveDisplay.model : 'Agent default'}
                  </span>
                </div>
                {effectiveDisplay?.reasoningEffort && (
                  <div className="og-cli-sessions__meta-item">
                    <span className="og-cli-sessions__meta-label">Reasoning effort</span>
                    <span className="og-cli-sessions__meta-value mono" data-testid="cli-session-config-effort">
                      {effectiveDisplay.reasoningEffort}
                    </span>
                  </div>
                )}
                {cfg.template && (
                  <div className="og-cli-sessions__meta-item">
                    <span className="og-cli-sessions__meta-label">CLI Agent Template</span>
                    <span className="og-cli-sessions__meta-value" data-testid="cli-session-config-template">
                      {cfg.template.templateName}{' '}
                      <span className="mono og-faint">(rev {cfg.template.revision})</span>
                      {cfg.template.systemPromptBytes > 0 ? ' · prompt' : ''}
                      {cfg.template.skills.length > 0
                        ? ` · skills: ${cfg.template.skills.map((s) => s.name).join(', ')}`
                        : ''}
                      {cfg.template.mcpServerNames.length > 0
                        ? ` · MCP: ${cfg.template.mcpServerNames.join(', ')}`
                        : ''}
                    </span>
                  </div>
                )}
                <div className="og-cli-sessions__meta-item">
                  <span className="og-cli-sessions__meta-label">Allow all tools</span>
                  <span className="og-cli-sessions__meta-value" data-testid="cli-session-config-allow-all">
                    {cfg.allowAllTools ? 'Enabled' : 'Disabled'}
                  </span>
                </div>
                <div className="og-cli-sessions__meta-item">
                  <span className="og-cli-sessions__meta-label">Hook / plugin integration</span>
                  <span className="og-cli-sessions__meta-value" data-testid="cli-session-config-hooks">
                    {cfg.hooksKind
                      ? `${cfg.hooksKind} (${cfg.hookSettingsCreated ? 'settings created' : 'settings not created'})`
                      : 'None'}
                  </span>
                </div>
                {cfg.resumed && (
                  <div className="og-cli-sessions__meta-item">
                    <span className="og-cli-sessions__meta-label">Launch mode</span>
                    <span className="og-cli-sessions__meta-value">Resumed session</span>
                  </div>
                )}
                {(cfg.harnessSessionId || agent.harnessSessionId) && (
                  <div className="og-cli-sessions__meta-item">
                    <span className="og-cli-sessions__meta-label">Harness session ID</span>
                    <span className="og-cli-sessions__meta-value mono selectable">
                      {agent.harnessSessionId ?? cfg.harnessSessionId}
                    </span>
                  </div>
                )}
                {cfg.customCommand && (
                  <div className="og-cli-sessions__meta-item">
                    <span className="og-cli-sessions__meta-label">Custom command</span>
                    <span className="og-cli-sessions__meta-value mono selectable" data-testid="cli-session-config-custom-cmd">
                      {cfg.customCommand}
                    </span>
                  </div>
                )}
                {cfg.customArgs.length > 0 && (
                  <div className="og-cli-sessions__meta-item">
                    <span className="og-cli-sessions__meta-label">Custom arguments</span>
                    <span className="og-cli-sessions__meta-value mono selectable" data-testid="cli-session-config-custom-args">
                      {cfg.customArgs.join(' ')}
                    </span>
                  </div>
                )}
              </div>

              {cfg.setupCommands.length > 0 && (
                <div className="og-cli-sessions__meta-item" data-testid="cli-session-config-setup">
                  <span className="og-cli-sessions__meta-label">Setup commands</span>
                  <pre className="og-cli-sessions__code-block selectable">{cfg.setupCommands.join('\n')}</pre>
                </div>
              )}

              {cfg.trustPaths.length > 0 && (
                <div className="og-cli-sessions__meta-item" data-testid="cli-session-config-trust-paths">
                  <span className="og-cli-sessions__meta-label">Trusted workspace paths</span>
                  <div className="og-cli-sessions__chip-list">
                    {cfg.trustPaths.map((p) => (
                      <span key={p} className="og-cli-sessions__tag mono selectable">
                        {p}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {cfg.attachments.length > 0 && (
                <div className="og-cli-sessions__meta-item" data-testid="cli-session-config-attachments">
                  <span className="og-cli-sessions__meta-label">Initial attachments</span>
                  <div className="og-cli-sessions__chip-list">
                    {cfg.attachments.map((att) => (
                      <span key={`${att.name}:${att.path}`} className="og-cli-sessions__tag selectable" title={att.path}>
                        <strong>{att.name}</strong>
                        {att.path !== att.name && <span className="mono og-faint">{att.path}</span>}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {cfg.launchCommand && (
                <div className="og-cli-sessions__meta-item">
                  <div className="og-cli-sessions__tool-part-head">
                    <span>Launch command (redacted)</span>
                    <button
                      type="button"
                      className="og-cli-sessions__copy-btn"
                      onClick={handleCopyCommand}
                      data-testid="cli-session-copy-launch-command"
                    >
                      <Copy aria-hidden />
                      <span>Copy command</span>
                    </button>
                  </div>
                  <pre className="og-cli-sessions__code-block selectable" data-testid="cli-session-launch-command">
                    {cfg.launchCommand}
                  </pre>
                </div>
              )}
            </>
          )}
        </>
      )}
    </section>
  )
})

function BlockCopyButton({
  text,
  label,
  testId,
  onCopy,
}: {
  text: string
  label: string
  testId: string
  onCopy?: (text: string, what: string) => void
}) {
  return (
    <button
      type="button"
      className="og-cli-sessions__copy-btn"
      data-testid={testId}
      onClick={(event) => {
        event.stopPropagation()
        if (onCopy) onCopy(text, label)
        else void copyText(text, label)
      }}
    >
      <Copy aria-hidden />
      <span>Copy</span>
    </button>
  )
}

const TranscriptBlockView = memo(function TranscriptBlockView({
  block,
  repoPath,
  onCopy,
}: {
  block: CliTranscriptBlock
  repoPath: string
  onCopy?: (text: string, what: string) => void
}) {
  if (block.kind === 'user') {
    return (
      <div className="og-cli-sessions__msg og-cli-sessions__msg--user" data-testid="cli-session-msg-user">
        <div className="og-cli-sessions__msg-head">
          <span className="og-cli-sessions__msg-role">User</span>
          <div className="og-cli-sessions__msg-actions">
            <span className="mono" title={fullDateTime(block.message.at)}>
              {fullDateTime(block.message.at)}
            </span>
            <BlockCopyButton text={block.message.text} label="User prompt" testId="cli-session-msg-copy" onCopy={onCopy} />
          </div>
        </div>
        <div className="og-cli-sessions__msg-text selectable">{block.message.text}</div>
      </div>
    )
  }

  if (block.kind === 'thinking') {
    return (
      <details className="og-cli-sessions__thinking" data-testid="cli-session-thinking">
        <summary className="og-cli-sessions__thinking-summary">
          <ChevronRight className="og-cli-sessions__thinking-chevron" aria-hidden />
          <Brain className="og-btn__icon" aria-hidden />
          <span>Thinking</span>
          <span className="og-faint mono">
            ({block.lineCount} {block.lineCount === 1 ? 'line' : 'lines'}, {block.charCount} chars)
          </span>
          {block.preview && <span className="og-truncate og-faint">— {block.preview}</span>}
          <span className="og-cli-sessions__spacer" />
          <BlockCopyButton text={block.message.text} label="Thinking" testId="cli-session-thinking-copy" onCopy={onCopy} />
        </summary>
        <div className="og-cli-sessions__thinking-body selectable" data-testid="cli-session-thinking-body">
          {block.message.text}
        </div>
      </details>
    )
  }

  if (block.kind === 'assistant') {
    return (
      <div
        className={cx(
          'og-cli-sessions__msg og-cli-sessions__msg--assistant',
          block.intermediate && 'og-cli-sessions__msg--intermediate',
        )}
        data-testid="cli-session-msg-assistant"
        data-intermediate={block.intermediate ? 'true' : 'false'}
      >
        <div className="og-cli-sessions__msg-head">
          <span className="og-cli-sessions__msg-role">
            <span>Assistant</span>
            {block.intermediate && <span className="og-cli-sessions__tag">Intermediate</span>}
          </span>
          <div className="og-cli-sessions__msg-actions">
            <span className="mono" title={fullDateTime(block.message.at)}>
              {fullDateTime(block.message.at)}
            </span>
            <BlockCopyButton
              text={block.message.text}
              label="Assistant message"
              testId="cli-session-msg-copy"
              onCopy={onCopy}
            />
          </div>
        </div>
        <div className="og-cli-sessions__msg-markdown selectable">
          <MarkdownView source={block.message.text} repoPath={repoPath} path="" onOpenFile={() => undefined} copyCodeBlocks />
        </div>
      </div>
    )
  }

  // Paired or unpaired tool call / tool result block
  const formattedInput = block.input !== null ? formatToolPayloadText(block.input) : null
  const isError = block.status === 'error'
  return (
    <div
      className={cx('og-cli-sessions__tool', isError && 'og-cli-sessions__tool--error')}
      data-testid="cli-session-tool"
      data-tool-name={block.toolName}
      data-tool-call-id={block.toolCallId ?? undefined}
      data-tool-status={block.status}
    >
      <div className="og-cli-sessions__tool-head">
        <span className="og-cli-sessions__tool-id">
          <Wrench aria-hidden />
          <span>{block.toolName}</span>
          {block.toolCallId && <span className="mono og-faint">#{block.toolCallId}</span>}
          <span
            className={cx(
              'og-cli-sessions__badge',
              isError
                ? 'og-cli-sessions__badge--failed'
                : block.status === 'running'
                  ? 'og-cli-sessions__badge--working'
                  : 'og-cli-sessions__badge--idle',
            )}
          >
            {block.status}
          </span>
        </span>
        <span className="mono og-faint" title={fullDateTime(block.at)}>
          {fullDateTime(block.at)}
        </span>
      </div>
      <div className="og-cli-sessions__tool-body">
        {formattedInput !== null && (
          <div className="og-cli-sessions__tool-part">
            <div className="og-cli-sessions__tool-part-head">
              <span>Input</span>
              <BlockCopyButton
                text={block.input ?? ''}
                label={`${block.toolName} input`}
                testId="cli-session-tool-input-copy"
                onCopy={onCopy}
              />
            </div>
            <pre className="og-cli-sessions__tool-pre selectable" data-testid="cli-session-tool-input">
              {formattedInput}
            </pre>
          </div>
        )}
        {block.output !== null && (
          <div className="og-cli-sessions__tool-part">
            <div className="og-cli-sessions__tool-part-head">
              <span>{isError ? 'Output (error)' : 'Output'}</span>
              <BlockCopyButton
                text={block.output}
                label={`${block.toolName} output`}
                testId="cli-session-tool-output-copy"
                onCopy={onCopy}
              />
            </div>
            <pre
              className={cx('og-cli-sessions__tool-pre selectable', isError && 'og-cli-sessions__tool-pre--error')}
              data-testid="cli-session-tool-output"
            >
              {block.output}
            </pre>
          </div>
        )}
        {block.error && block.error !== block.output && (
          <div className="og-cli-sessions__tool-part">
            <div className="og-cli-sessions__tool-part-head">
              <span>Error</span>
            </div>
            <pre
              className="og-cli-sessions__tool-pre og-cli-sessions__tool-pre--error selectable"
              data-testid="cli-session-tool-error"
            >
              {block.error}
            </pre>
          </div>
        )}
      </div>
    </div>
  )
})

/** Memoized turn container so live appends do not re-render earlier turns. */
export const CliSessionTranscriptTurn = memo(function CliSessionTranscriptTurn({
  turn,
  repoPath,
  onCopy,
}: {
  turn: CliTranscriptTurn
  repoPath: string
  onCopy?: (text: string, what: string) => void
}) {
  return (
    <article className="og-cli-sessions__turn" data-testid="cli-session-turn" data-turn-index={turn.index}>
      <header className="og-cli-sessions__turn-head">
        <span className="og-cli-sessions__turn-label">
          Turn {turn.index}
          {turn.turnId ? <span className="mono og-faint"> · {turn.turnId}</span> : null}
        </span>
        <span className="mono" title={fullDateTime(turn.startedAt)}>
          {fullDateTime(turn.startedAt)}
        </span>
      </header>
      {turn.blocks.map((block) => (
        <TranscriptBlockView key={block.key} block={block} repoPath={repoPath} onCopy={onCopy} />
      ))}
      {turn.completion && (
        <div
          className={cx('og-cli-sessions__turn-marker', `og-cli-sessions__turn-marker--${turn.completion.status}`)}
          data-testid="cli-session-turn-marker"
          data-turn-status={turn.completion.status}
        >
          <span className="og-cli-sessions__msg-role">
            {turn.completion.status === 'done' ? (
              <CheckCircle2 className="og-btn__icon" aria-hidden />
            ) : turn.completion.status === 'failed' ? (
              <XCircle className="og-btn__icon" aria-hidden />
            ) : (
              <AlertCircle className="og-btn__icon" aria-hidden />
            )}
            <span>
              Turn {turn.completion.status}
              {turn.completion.error ? `: ${turn.completion.error}` : ''}
            </span>
          </span>
          <span className="mono">{fullDateTime(turn.completion.at)}</span>
        </div>
      )}
    </article>
  )
})

export interface CliSessionDetailPaneProps {
  agent: CliAgentRecord | null
  messages: readonly CliAgentMessageRecord[]
  turnCompletions: readonly CliAgentTurnCompletionRecord[]
  loading: boolean
  loadingOlder: boolean
  hasOlder: boolean
  error: string | null
  degraded: OpengitDatabaseDegradedInfo | null
  now: number
  onLoadOlder: () => void
  onOpenRepo?: (repoPath: string) => void
  onCopy?: (text: string, what: string) => void
}

/** Detail pane for a selected CLI session: lifecycle summary, frozen config snapshot, and transcript timeline. */
export function CliSessionDetailPane({
  agent,
  messages,
  turnCompletions,
  loading,
  loadingOlder,
  hasOlder,
  error,
  degraded,
  now,
  onLoadOlder,
  onOpenRepo,
  onCopy,
}: CliSessionDetailPaneProps) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const prevScrollHeightRef = useRef<number | null>(null)

  const turns = useMemo(() => groupCliAgentTranscript(messages, turnCompletions), [messages, turnCompletions])

  // Preserve scroll offset when prepending older transcript pages.
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el || prevScrollHeightRef.current === null) return
    const delta = el.scrollHeight - prevScrollHeightRef.current
    if (delta > 0) el.scrollTop += delta
    prevScrollHeightRef.current = null
  }, [messages.length])

  const handleLoadOlder = () => {
    if (scrollRef.current) {
      prevScrollHeightRef.current = scrollRef.current.scrollHeight
    }
    onLoadOlder()
  }

  if (!agent) {
    return (
      <div className="og-cli-sessions__detail-pane" data-testid="cli-session-detail">
        <EmptyState icon={SquareTerminal} title={degraded ? 'Database unavailable' : 'No session selected'}>
          {degraded
            ? 'Session details cannot be inspected while opengit.sqlite is in degraded mode.'
            : 'Select a CLI agent session from the list to inspect its launch configuration and full transcript.'}
        </EmptyState>
      </div>
    )
  }

  const lifecycle = cliAgentLifecycleState(agent)
  const failed = isFailedExit(agent)
  const title = cliAgentSessionTitle(agent)
  const agentName = cliAgentDisplayName(agent)
  const durationMs = Math.max(0, (agent.endedAt ?? now) - agent.createdAt)

  const handleCopyFullTranscript = () => {
    const text = formatTranscriptText(agent, turns)
    if (onCopy) onCopy(text, 'Transcript')
    else void copyText(text, 'Transcript')
  }

  return (
    <div className="og-cli-sessions__detail-pane" data-testid="cli-session-detail" data-agent-id={agent.id}>
      <div ref={scrollRef} className="og-cli-sessions__detail-scroll">
        {/* 1. Header / lifecycle summary */}
        <section className="og-cli-sessions__header-card" data-testid="cli-session-header">
          <div className="og-cli-sessions__header-top">
            <div className="og-cli-sessions__header-identity">
              <AgentIcon agentId={agent.harnessId} agentName={agentName} className="og-cli-sessions__header-icon" />
              <div className="og-cli-sessions__header-titles">
                <div className="og-cli-sessions__header-title-row">
                  <h2 className="og-cli-sessions__detail-title" data-testid="cli-session-detail-title">
                    {title}
                  </h2>
                  <span
                    className={cx(
                      'og-cli-sessions__badge',
                      failed ? 'og-cli-sessions__badge--failed' : `og-cli-sessions__badge--${lifecycle}`,
                    )}
                    data-testid="cli-session-detail-status"
                  >
                    {lifecycleBadgeLabel(agent)}
                  </span>
                  <span className="og-cli-sessions__tag">{agentName}</span>
                </div>
                {agent.activity && (
                  <span className="og-faint" data-testid="cli-session-detail-activity">
                    {agent.activity}
                  </span>
                )}
              </div>
            </div>

            <div className="og-cli-sessions__header-actions">
              {onOpenRepo && (
                <Button
                  size="sm"
                  icon={FolderOpen}
                  onClick={() => onOpenRepo(agent.worktreePath ?? agent.repoPath)}
                  data-testid="cli-session-open-repo"
                >
                  {agent.worktreePath ? 'Open worktree' : 'Open repository'}
                </Button>
              )}
              <Button
                size="sm"
                icon={Copy}
                disabled={turns.length === 0}
                onClick={handleCopyFullTranscript}
                data-testid="cli-session-copy-transcript"
              >
                Copy transcript
              </Button>
            </div>
          </div>

          {agent.task && agent.task.trim() !== title && (
            <div className="og-cli-sessions__task-box selectable" data-testid="cli-session-detail-task">
              {agent.task}
            </div>
          )}

          <div className="og-cli-sessions__meta-grid">
            <div className="og-cli-sessions__meta-item">
              <span className="og-cli-sessions__meta-label">Repository</span>
              <span className="og-cli-sessions__meta-value mono selectable" data-testid="cli-session-detail-repo">
                {agent.repoPath}
              </span>
            </div>
            {agent.worktreePath && (
              <div className="og-cli-sessions__meta-item">
                <span className="og-cli-sessions__meta-label">Worktree</span>
                <span className="og-cli-sessions__meta-value mono selectable" data-testid="cli-session-detail-worktree">
                  {agent.worktreePath}
                </span>
              </div>
            )}
            {agent.branch && (
              <div className="og-cli-sessions__meta-item">
                <span className="og-cli-sessions__meta-label">Branch</span>
                <span className="og-cli-sessions__meta-value mono selectable" data-testid="cli-session-detail-branch">
                  {agent.branch}
                </span>
              </div>
            )}
            <div className="og-cli-sessions__meta-item">
              <span className="og-cli-sessions__meta-label">Working directory</span>
              <span className="og-cli-sessions__meta-value mono selectable" data-testid="cli-session-detail-cwd">
                {agent.cwd}
              </span>
            </div>
            <div className="og-cli-sessions__meta-item">
              <span className="og-cli-sessions__meta-label">Created</span>
              <span className="og-cli-sessions__meta-value mono">{fullDateTime(agent.createdAt)}</span>
            </div>
            <div className="og-cli-sessions__meta-item">
              <span className="og-cli-sessions__meta-label">Updated</span>
              <span className="og-cli-sessions__meta-value mono">{fullDateTime(agent.updatedAt)}</span>
            </div>
            <div className="og-cli-sessions__meta-item">
              <span className="og-cli-sessions__meta-label">Duration</span>
              <span className="og-cli-sessions__meta-value mono">{formatDuration(durationMs)}</span>
            </div>
            <div className="og-cli-sessions__meta-item">
              <span className="og-cli-sessions__meta-label">Messages</span>
              <span className="og-cli-sessions__meta-value mono" data-testid="cli-session-detail-msg-count">
                {agent.messageCount}
                {agent.lastMessageAt ? ` · last ${relativeTime(agent.lastMessageAt, now)}` : ''}
              </span>
            </div>
            {agent.endedAt !== null && (
              <div className="og-cli-sessions__meta-item" data-testid="cli-session-detail-ended">
                <span className="og-cli-sessions__meta-label">Ended</span>
                <span className="og-cli-sessions__meta-value mono">{fullDateTime(agent.endedAt)}</span>
              </div>
            )}
            {agent.endedAt !== null && (agent.exitCode !== null || agent.exitReason) && (
              <div className="og-cli-sessions__meta-item" data-testid="cli-session-detail-exit">
                <span className="og-cli-sessions__meta-label">Exit</span>
                <span className="og-cli-sessions__meta-value mono">
                  {[
                    agent.exitCode !== null ? `code ${agent.exitCode}` : null,
                    agent.exitReason ? agent.exitReason : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
              </div>
            )}
          </div>
        </section>

        {/* 2. Frozen launch configuration snapshot */}
        <CliSessionConfigSection
          agent={agent}
          onCopyConfig={onCopy ? (text) => onCopy(text, 'Configuration') : undefined}
        />

        {/* 3. Transcript timeline */}
        <section className="og-cli-sessions__transcript-section" data-testid="cli-session-transcript">
          <div className="og-cli-sessions__transcript-head">
            <span className="og-cli-sessions__transcript-title">
              Transcript
              {messages.length > 0 && (
                <span className="mono og-faint" style={{ marginLeft: 8 }}>
                  ({messages.length}
                  {hasOlder ? '+' : ''} loaded)
                </span>
              )}
            </span>
          </div>

          {error && (
            <Banner tone="danger" testId="cli-session-transcript-error">
              Could not load transcript: {error}
            </Banner>
          )}

          {hasOlder && (
            <Button
              size="sm"
              className="og-cli-sessions__load-older"
              disabled={loadingOlder}
              onClick={handleLoadOlder}
              data-testid="cli-session-load-older"
            >
              {loadingOlder ? 'Loading older messages…' : 'Load older messages'}
            </Button>
          )}

          {loading && messages.length === 0 ? (
            <EmptyState icon={MessageSquare} title="Loading transcript…">
              Fetching recorded messages for this session.
            </EmptyState>
          ) : turns.length === 0 ? (
            <div data-testid="cli-session-transcript-empty">
              <EmptyState icon={MessageSquare} title="No transcript recorded">
                No conversation messages were recorded for this session. This happens when conversation recording is
                disabled in Preferences, when no turns have occurred yet, or for older sessions recorded before
                conversation capture was enabled.
              </EmptyState>
            </div>
          ) : (
            turns.map((turn) => (
              <CliSessionTranscriptTurn key={turn.key} turn={turn} repoPath={agent.repoPath} onCopy={onCopy} />
            ))
          )}
        </section>
      </div>
    </div>
  )
}

export interface CliSessionsWorkspaceProps {
  agentsMap: Record<string, CliAgentRecord>
  hydrated: boolean
  degraded: OpengitDatabaseDegradedInfo | null
  detail: {
    agentId: string | null
    agent: CliAgentRecord | null
    loading: boolean
    loadingOlder: boolean
    error: string | null
    messages: CliAgentMessageRecord[]
    turnCompletions: CliAgentTurnCompletionRecord[]
    hasOlder: boolean
  }
  repoAliases: Record<string, string>
  repoCommonDirs: Record<string, string>
  initialQuery?: string
  initialStatus?: StatusFilter
  onRefresh: () => void
  onSelectAgent: (id: string) => void
  onLoadOlder: () => void
  onOpenRepo: (targetPath: string) => void
}

/** Presentational CLI Sessions workspace used by `CliSessionsView` and component tests. */
export function CliSessionsWorkspace({
  agentsMap,
  hydrated,
  degraded,
  detail,
  repoAliases,
  repoCommonDirs,
  initialQuery = '',
  initialStatus = 'all',
  onRefresh,
  onSelectAgent,
  onLoadOlder,
  onOpenRepo,
}: CliSessionsWorkspaceProps) {
  const [query, setQuery] = useState(initialQuery)
  const [statusFilter, setStatusFilter] = useState<StatusFilter>(initialStatus)
  const [repoFilter, setRepoFilter] = useState('')
  const [worktreeFilter, setWorktreeFilter] = useState('')
  const [harnessFilter, setHarnessFilter] = useState('')
  const [datePreset, setDatePreset] = useState<DatePreset>('any')
  const [dateField, setDateField] = useState<DateField>('activity')
  const [customFrom, setCustomFrom] = useState('')
  const [customTo, setCustomTo] = useState('')
  const [now, setNow] = useState(() => Date.now())

  const allAgents = useMemo(() => Object.values(agentsMap), [agentsMap])
  const hasLive = useMemo(() => allAgents.some((a) => a.endedAt === null), [allAgents])
  useEffect(() => {
    if (!hasLive) return
    const timer = window.setInterval(() => setNow(Date.now()), 10_000)
    return () => window.clearInterval(timer)
  }, [hasLive])

  // Dropdown options derived from recorded sessions.
  const repoOptions = useMemo(() => {
    const map = new Map<string, string>()
    for (const agent of allAgents) {
      if (!map.has(agent.repoPath)) {
        map.set(agent.repoPath, repoLabelFor(agent.repoPath, repoAliases, repoCommonDirs))
      }
    }
    return [...map.entries()].sort((a, b) => a[1].localeCompare(b[1]))
  }, [allAgents, repoAliases, repoCommonDirs])

  const worktreeOptions = useMemo(() => {
    const map = new Map<string, string>()
    for (const agent of allAgents) {
      if (repoFilter && agent.repoPath !== repoFilter) continue
      const key = agent.worktreePath ?? agent.cwd
      if (!map.has(key)) {
        const repoName = repoLabelFor(agent.repoPath, repoAliases, repoCommonDirs)
        map.set(key, agent.worktreePath ? `${repoName} / ${baseName(agent.worktreePath) || agent.worktreePath}` : `${repoName} (main)`)
      }
    }
    return [...map.entries()].sort((a, b) => a[1].localeCompare(b[1]))
  }, [allAgents, repoFilter, repoAliases, repoCommonDirs])

  const harnessOptions = useMemo(() => {
    const map = new Map<string, string>()
    for (const agent of allAgents) {
      if (!map.has(agent.harnessId)) {
        map.set(agent.harnessId, cliAgentDisplayName(agent))
      }
    }
    return [...map.entries()].sort((a, b) => a[1].localeCompare(b[1]))
  }, [allAgents])

  useEffect(() => {
    if (worktreeFilter && !worktreeOptions.some(([key]) => key === worktreeFilter)) {
      setWorktreeFilter('')
    }
  }, [worktreeFilter, worktreeOptions])

  const baseFilter = useMemo<CliAgentListFilter>(() => {
    const bounds = dateBoundsFor(datePreset, customFrom, customTo, now)
    return {
      ...(repoFilter ? { repoPath: repoFilter } : {}),
      ...(worktreeFilter ? { worktreePath: worktreeFilter } : {}),
      ...(harnessFilter ? { harnessId: harnessFilter } : {}),
      ...(bounds.fromAt !== undefined ? { fromAt: bounds.fromAt } : {}),
      ...(bounds.toAt !== undefined ? { toAt: bounds.toAt } : {}),
      dateField,
      ...(query.trim() ? { query } : {}),
    }
  }, [repoFilter, worktreeFilter, harnessFilter, datePreset, customFrom, customTo, dateField, query, now])

  const matchingWithoutStatus = useMemo(() => filterCliAgents(allAgents, baseFilter), [allAgents, baseFilter])

  const statusCounts = useMemo(() => {
    const counts: Record<StatusFilter, number> = {
      all: matchingWithoutStatus.length,
      working: 0,
      idle: 0,
      ended: 0,
    }
    for (const agent of matchingWithoutStatus) {
      counts[cliAgentLifecycleState(agent)]++
    }
    return counts
  }, [matchingWithoutStatus])

  const visibleAgents = useMemo(
    () =>
      statusFilter === 'all'
        ? matchingWithoutStatus
        : matchingWithoutStatus.filter((agent) => cliAgentLifecycleState(agent) === statusFilter),
    [matchingWithoutStatus, statusFilter],
  )

  // Auto-select the most recent visible session when nothing is selected yet.
  useEffect(() => {
    if (!detail.agentId && visibleAgents.length > 0 && !degraded) {
      onSelectAgent(visibleAgents[0].id)
    }
  }, [detail.agentId, visibleAgents, degraded, onSelectAgent])

  const hasActiveFilters = Boolean(
    query.trim() || statusFilter !== 'all' || repoFilter || worktreeFilter || harnessFilter || datePreset !== 'any',
  )

  const clearFilters = () => {
    setQuery('')
    setStatusFilter('all')
    setRepoFilter('')
    setWorktreeFilter('')
    setHarnessFilter('')
    setDatePreset('any')
    setCustomFrom('')
    setCustomTo('')
  }

  const handleSelectRow = useCallback(
    (id: string) => {
      onSelectAgent(id)
    },
    [onSelectAgent],
  )

  const selectedAgent = detail.agentId ? agentsMap[detail.agentId] ?? detail.agent : null

  return (
    <div className="og-cli-sessions" data-testid="cli-sessions-view">
      <div className="og-cli-sessions__bar">
        <div className="og-cli-sessions__search-wrap">
          <Search className="og-cli-sessions__search-icon" aria-hidden />
          <input
            type="text"
            className="og-cli-sessions__search"
            placeholder="Search sessions, tasks, branches, repos…"
            aria-label="Search CLI sessions"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            data-testid="cli-sessions-search"
          />
          {query && (
            <button
              type="button"
              className="og-cli-sessions__search-clear"
              aria-label="Clear search"
              onClick={() => setQuery('')}
            >
              <X className="og-btn__icon" aria-hidden />
            </button>
          )}
        </div>

        <div className="og-cli-sessions__chips" role="tablist" aria-label="Filter by status">
          {STATUS_CHIPS.map((chip) => {
            const active = statusFilter === chip.id
            return (
              <button
                key={chip.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={cx('og-cli-sessions__chip', active && 'og-cli-sessions__chip--active')}
                data-testid={`cli-sessions-status-${chip.id}`}
                onClick={() => setStatusFilter(chip.id)}
              >
                <span>{chip.label}</span>
                <span className="og-cli-sessions__chip-count mono">{statusCounts[chip.id]}</span>
              </button>
            )
          })}
        </div>

        <div className="og-cli-sessions__filters">
          <select
            className="og-cli-sessions__select"
            aria-label="Filter by repository"
            value={repoFilter}
            onChange={(event) => {
              setRepoFilter(event.target.value)
              setWorktreeFilter('')
            }}
            data-testid="cli-sessions-repo-filter"
          >
            <option value="">All repositories</option>
            {repoOptions.map(([repoPath, label]) => (
              <option key={repoPath} value={repoPath}>
                {label}
              </option>
            ))}
          </select>

          <select
            className="og-cli-sessions__select"
            aria-label="Filter by worktree"
            value={worktreeFilter}
            onChange={(event) => setWorktreeFilter(event.target.value)}
            data-testid="cli-sessions-worktree-filter"
          >
            <option value="">All worktrees</option>
            {worktreeOptions.map(([wtPath, label]) => (
              <option key={wtPath} value={wtPath}>
                {label}
              </option>
            ))}
          </select>

          <select
            className="og-cli-sessions__select"
            aria-label="Filter by agent"
            value={harnessFilter}
            onChange={(event) => setHarnessFilter(event.target.value)}
            data-testid="cli-sessions-harness-filter"
          >
            <option value="">All agents</option>
            {harnessOptions.map(([id, label]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>

          <select
            className="og-cli-sessions__select"
            aria-label="Filter by date range"
            value={datePreset}
            onChange={(event) => setDatePreset(event.target.value as DatePreset)}
            data-testid="cli-sessions-date-filter"
          >
            <option value="any">Any time</option>
            <option value="24h">Last 24 hours</option>
            <option value="7d">Last 7 days</option>
            <option value="30d">Last 30 days</option>
            <option value="custom">Custom range…</option>
          </select>

          {datePreset !== 'any' && (
            <select
              className="og-cli-sessions__select"
              aria-label="Date field"
              value={dateField}
              onChange={(event) => setDateField(event.target.value as DateField)}
              data-testid="cli-sessions-date-field"
            >
              <option value="activity">Last activity</option>
              <option value="createdAt">Created</option>
            </select>
          )}

          {datePreset === 'custom' && (
            <>
              <input
                type="date"
                className="og-cli-sessions__date-input"
                aria-label="From date"
                value={customFrom}
                onChange={(event) => setCustomFrom(event.target.value)}
                data-testid="cli-sessions-date-from"
              />
              <input
                type="date"
                className="og-cli-sessions__date-input"
                aria-label="To date"
                value={customTo}
                onChange={(event) => setCustomTo(event.target.value)}
                data-testid="cli-sessions-date-to"
              />
            </>
          )}

          {hasActiveFilters && (
            <Button size="sm" variant="ghost" onClick={clearFilters} data-testid="cli-sessions-clear-filters">
              Clear
            </Button>
          )}
        </div>

        <span className="og-cli-sessions__spacer" />

        <IconButton
          icon={RefreshCw}
          label="Refresh CLI sessions"
          tip="Refresh CLI sessions"
          size="sm"
          onClick={onRefresh}
          data-testid="cli-sessions-refresh"
        />
      </div>

      {degraded && (
        <Banner tone="danger" testId="cli-sessions-degraded-banner">
          opengit database is in degraded mode ({degraded.reason}): {degraded.message}. Recorded CLI sessions cannot be
          read or saved until the database issue is resolved.
        </Banner>
      )}

      <div className="og-cli-sessions__body">
        <aside className="og-cli-sessions__list-pane">
          <div className="og-cli-sessions__list-header">
            <span>
              {visibleAgents.length} {visibleAgents.length === 1 ? 'session' : 'sessions'}
              {visibleAgents.length !== allAgents.length ? ` of ${allAgents.length}` : ''}
            </span>
            <span className="og-faint">Sorted by recent activity</span>
          </div>

          <div className="og-cli-sessions__list" data-testid="cli-sessions-list">
            {degraded && visibleAgents.length === 0 ? (
              <EmptyState icon={History} title="CLI sessions unavailable">
                opengit.sqlite is running in degraded mode. Check the Activity log for database recovery details.
              </EmptyState>
            ) : hydrated && allAgents.length === 0 ? (
              <EmptyState icon={SquareTerminal} title="No CLI sessions recorded yet">
                Launch a coding agent in a repository terminal to see its configuration and conversation transcript here.
              </EmptyState>
            ) : hydrated && visibleAgents.length === 0 ? (
              <EmptyState icon={Search} title="No sessions match filters">
                Try adjusting your search query or filters.
              </EmptyState>
            ) : (
              visibleAgents.map((agent) => (
                <CliSessionListRow
                  key={agent.id}
                  agent={agent}
                  selected={detail.agentId === agent.id}
                  repoLabel={repoLabelFor(agent.repoPath, repoAliases, repoCommonDirs)}
                  now={now}
                  onSelect={handleSelectRow}
                />
              ))
            )}
          </div>
        </aside>

        <CliSessionDetailPane
          agent={selectedAgent}
          messages={detail.messages}
          turnCompletions={detail.turnCompletions}
          loading={detail.loading}
          loadingOlder={detail.loadingOlder}
          hasOlder={detail.hasOlder}
          error={detail.error}
          degraded={degraded}
          now={now}
          onLoadOlder={onLoadOlder}
          onOpenRepo={onOpenRepo}
        />
      </div>
    </div>
  )
}

export function CliSessionsView() {
  const agentsMap = useCliAgents((s) => s.agents)
  const hydrated = useCliAgents((s) => s.hydrated)
  const degraded = useCliAgents((s) => s.degraded)
  const detail = useCliAgents((s) => s.detail)
  const refresh = useCliAgents((s) => s.refresh)
  const selectAgent = useCliAgents((s) => s.selectAgent)
  const loadOlderMessages = useCliAgents((s) => s.loadOlderMessages)

  const repoAliases = useApp((s) => s.settings.repoAliases)
  const repoCommonDirs = useApp((s) => s.repoCommonDirs)

  useEffect(() => {
    void refresh()
  }, [refresh])

  return (
    <CliSessionsWorkspace
      agentsMap={agentsMap}
      hydrated={hydrated}
      degraded={degraded}
      detail={detail}
      repoAliases={repoAliases}
      repoCommonDirs={repoCommonDirs}
      onRefresh={() => void refresh()}
      onSelectAgent={(id) => void selectAgent(id)}
      onLoadOlder={() => void loadOlderMessages()}
      onOpenRepo={(targetPath) => void useApp.getState().openRepo(targetPath)}
    />
  )
}
