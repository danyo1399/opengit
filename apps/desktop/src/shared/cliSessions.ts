/**
 * Pure presentation, filtering, config-formatting, and transcript-grouping helpers
 * for the global CLI Sessions view.
 *
 * Must stay free of Node and DOM APIs.
 */
import { findAgentById } from './agents'
import { resolveDisplayModelAndEffort } from './opencodeConfig'
import {
  cliAgentLifecycleState,
  normalizeCliAgentStatus,
  redactCliConfigText,
  type CliAgentListFilter,
  type CliAgentMessageRecord,
  type CliAgentMessageStatus,
  type CliAgentRecord,
  type CliAgentTurnCompletionRecord,
} from './cliAgents'

export const MISSING_CONFIG_NOTICE = 'Configuration not recorded'

/** Primary sort/filter activity timestamp for a CLI agent session. */
export function cliAgentActivityTimestamp(
  agent: Pick<CliAgentRecord, 'lastMessageAt' | 'updatedAt' | 'createdAt'>,
): number {
  return agent.lastMessageAt ?? agent.updatedAt ?? agent.createdAt
}

/** Human-readable harness/agent display name for a session. */
export function cliAgentDisplayName(agent: Pick<CliAgentRecord, 'harnessId' | 'config'>): string {
  if (agent.config?.agentName) return agent.config.agentName
  return findAgentById(agent.harnessId)?.name ?? (agent.harnessId === 'custom' ? 'Custom agent' : agent.harnessId)
}

/** Concise primary display title for a CLI session row or detail header. */
export function cliAgentSessionTitle(
  agent: Pick<CliAgentRecord, 'sessionName' | 'task' | 'harnessId' | 'config'>,
  maxLength = 120,
): string {
  const sessionName = agent.sessionName?.trim()
  if (sessionName) return sessionName
  const firstTaskLine = agent.task
    ?.split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean)
  if (firstTaskLine) {
    return firstTaskLine.length > maxLength ? `${firstTaskLine.slice(0, maxLength - 1)}…` : firstTaskLine
  }
  return cliAgentDisplayName(agent)
}

/** Sort CLI sessions by most recent activity (`lastMessageAt` / `updatedAt` / `createdAt`) descending. */
export function sortCliAgentsByActivity(agents: readonly CliAgentRecord[]): CliAgentRecord[] {
  return [...agents].sort((a, b) => {
    const activityDiff = cliAgentActivityTimestamp(b) - cliAgentActivityTimestamp(a)
    if (activityDiff !== 0) return activityDiff
    const updatedDiff = b.updatedAt - a.updatedAt
    if (updatedDiff !== 0) return updatedDiff
    const createdDiff = b.createdAt - a.createdAt
    if (createdDiff !== 0) return createdDiff
    return b.id.localeCompare(a.id)
  })
}

function repoBaseName(repoPath: string): string {
  const cleaned = repoPath.replace(/[\\/]+$/, '')
  const idx = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'))
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned
}

/**
 * Filter a list of CLI agent sessions using the same semantics as `OpengitDb.listCliAgents`.
 * Returns matching sessions sorted by most recent activity descending.
 */
export function filterCliAgents(
  agents: readonly CliAgentRecord[],
  filter: CliAgentListFilter = {},
): CliAgentRecord[] {
  const query = filter.query?.trim().toLowerCase() ?? ''
  const dateField = filter.dateField ?? 'activity'

  const filtered = agents.filter((agent) => {
    if (filter.repoPath !== undefined && agent.repoPath !== filter.repoPath) return false
    if (filter.worktreePath !== undefined) {
      const effectiveCheckout = agent.worktreePath ?? agent.cwd
      if (agent.worktreePath !== filter.worktreePath && effectiveCheckout !== filter.worktreePath) {
        return false
      }
    }
    if (filter.harnessId !== undefined && agent.harnessId !== filter.harnessId) return false
    if (filter.status !== undefined && normalizeCliAgentStatus(agent) !== filter.status) return false
    if (filter.liveOnly && agent.endedAt !== null) return false
    if (filter.lifecycle !== undefined && filter.lifecycle !== 'all') {
      if (cliAgentLifecycleState(agent) !== filter.lifecycle) return false
    }
    const ts = dateField === 'createdAt' ? agent.createdAt : cliAgentActivityTimestamp(agent)
    if (filter.fromAt !== undefined && Number.isFinite(filter.fromAt) && ts < filter.fromAt) return false
    if (filter.toAt !== undefined && Number.isFinite(filter.toAt) && ts > filter.toAt) return false
    if (query) {
      const haystack = [
        agent.sessionName ?? '',
        agent.task ?? '',
        agent.branch ?? '',
        agent.repoPath,
        repoBaseName(agent.repoPath),
        agent.worktreePath ?? '',
        agent.cwd,
        agent.harnessId,
        cliAgentDisplayName(agent),
        agent.harnessSessionId ?? '',
      ]
        .join('\n')
        .toLowerCase()
      if (!haystack.includes(query)) return false
    }
    return true
  })

  return sortCliAgentsByActivity(filtered)
}

/**
 * Format a session's frozen launch configuration as readable plain text (e.g. for Copy Configuration).
 * Legacy sessions without a recorded snapshot explicitly display `"Configuration not recorded"`
 * instead of substituting current Preferences values.
 */
export function formatLaunchConfigText(agent: CliAgentRecord): string {
  const lines: string[] = [
    `Session ID: ${agent.id}`,
    `Agent: ${cliAgentDisplayName(agent)} (${agent.harnessId})`,
    `Repository: ${agent.repoPath}`,
  ]
  if (agent.worktreePath) lines.push(`Worktree: ${agent.worktreePath}`)
  if (agent.branch) lines.push(`Branch: ${agent.branch}`)
  lines.push(`Working directory: ${agent.cwd}`)
  if (agent.harnessSessionId) lines.push(`Harness session ID: ${agent.harnessSessionId}`)
  if (agent.sessionName) lines.push(`Session name: ${agent.sessionName}`)

  if (!agent.config) {
    lines.push('')
    lines.push(`${MISSING_CONFIG_NOTICE}: launch configuration snapshot was not captured for this session.`)
    if (agent.task) lines.push(`Recorded task: ${redactCliConfigText(agent.task)}`)
    return lines.join('\n')
  }

  const cfg = agent.config
  const effectiveDisplay = resolveDisplayModelAndEffort(cfg.harnessId, cfg.model, cfg.reasoningEffort)
  lines.push('')
  lines.push('Launch configuration (frozen at creation):')
  lines.push(`  Model: ${effectiveDisplay.model ? redactCliConfigText(effectiveDisplay.model) : 'Agent default'}`)
  if (effectiveDisplay.reasoningEffort) {
    lines.push(`  Reasoning effort: ${redactCliConfigText(effectiveDisplay.reasoningEffort)}`)
  }
  lines.push(`  Allow all tools: ${cfg.allowAllTools ? 'Yes' : 'No'}`)
  if (cfg.resumed) lines.push('  Launch mode: Resumed session')
  if (cfg.hooksKind) {
    lines.push(`  Hook integration: ${cfg.hooksKind} (settings ${cfg.hookSettingsCreated ? 'created' : 'not created'})`)
  } else {
    lines.push('  Hook integration: None')
  }
  if (cfg.customCommand) {
    lines.push(`  Custom command: ${redactCliConfigText(cfg.customCommand)}`)
    if (cfg.customArgs.length > 0) {
      lines.push(`  Custom args: ${cfg.customArgs.map(redactCliConfigText).join(' ')}`)
    }
  }
  if (cfg.setupCommands.length > 0) {
    lines.push('  Setup commands:')
    for (const cmd of cfg.setupCommands) {
      lines.push(`    - ${redactCliConfigText(cmd)}`)
    }
  }
  if (cfg.trustPaths.length > 0) {
    lines.push('  Trusted workspace paths:')
    for (const p of cfg.trustPaths) {
      lines.push(`    - ${p}`)
    }
  }
  if (cfg.attachments.length > 0) {
    lines.push('  Initial attachments:')
    for (const att of cfg.attachments) {
      lines.push(`    - ${att.name} (${att.path})`)
    }
  }
  if (cfg.task) {
    lines.push(`  Initial task: ${redactCliConfigText(cfg.task)}`)
  }
  if (cfg.launchCommand) {
    lines.push(`  Launch command: ${redactCliConfigText(cfg.launchCommand)}`)
  }
  return lines.join('\n')
}

/** Pretty-print JSON tool input when valid JSON, otherwise return the untruncated raw string. */
export function formatToolPayloadText(raw: string | null): string {
  if (!raw) return ''
  const trimmed = raw.trim()
  if (!trimmed) return raw
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      return JSON.stringify(JSON.parse(trimmed), null, 2)
    } catch {
      return raw
    }
  }
  return raw
}

export interface CliTranscriptToolEntry {
  kind: 'tool'
  key: string
  toolName: string
  toolCallId: string | null
  call: CliAgentMessageRecord | null
  result: CliAgentMessageRecord | null
  input: string | null
  output: string | null
  status: CliAgentMessageStatus
  error: string | null
  at: number
}

export interface CliTranscriptThinkingEntry {
  kind: 'thinking'
  key: string
  message: CliAgentMessageRecord
  preview: string
  charCount: number
  lineCount: number
}

export type CliTranscriptBlock =
  | { kind: 'user'; key: string; message: CliAgentMessageRecord }
  | CliTranscriptThinkingEntry
  | { kind: 'assistant'; key: string; message: CliAgentMessageRecord; intermediate: boolean }
  | CliTranscriptToolEntry

export interface CliTranscriptTurn {
  key: string
  index: number
  turnId: string | null
  startedAt: number
  minEventSeq: number
  maxEventSeq: number
  blocks: CliTranscriptBlock[]
  completion: CliAgentTurnCompletionRecord | null
}

function thinkingPreview(text: string, max = 100): string {
  const firstLine =
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ?? ''
  if (firstLine.length <= max) return firstLine
  return `${firstLine.slice(0, max - 1)}…`
}

function messageBlockKey(msg: CliAgentMessageRecord): string {
  return `seq:${msg.eventSeq}:id:${msg.id}`
}

/**
 * Group chronological `CliAgentMessageRecord` rows and `CliAgentTurnCompletionRecord` markers
 * into structured turns, pairing `tool_call` and `tool_result` records via `toolCallId` and
 * computing thinking-block collapse metadata.
 */
export function groupCliAgentTranscript(
  messages: readonly CliAgentMessageRecord[],
  turnCompletions: readonly CliAgentTurnCompletionRecord[] = [],
): CliTranscriptTurn[] {
  if (messages.length === 0) return []

  // Index tool results by toolCallId (first unmatched result wins per toolCallId).
  const resultsByCallId = new Map<string, CliAgentMessageRecord[]>()
  for (const msg of messages) {
    if (msg.kind === 'tool_result' && msg.toolCallId) {
      const list = resultsByCallId.get(msg.toolCallId) ?? []
      list.push(msg)
      resultsByCallId.set(msg.toolCallId, list)
    }
  }
  const consumedResultSeqs = new Set<number>()

  const turns: CliTranscriptTurn[] = []

  const startTurn = (msg: CliAgentMessageRecord): CliTranscriptTurn => {
    const turn: CliTranscriptTurn = {
      key: `turn:${turns.length + 1}:${msg.turnId ?? msg.eventSeq}`,
      index: turns.length + 1,
      turnId: msg.turnId,
      startedAt: msg.at,
      minEventSeq: msg.eventSeq,
      maxEventSeq: msg.eventSeq,
      blocks: [],
      completion: null,
    }
    turns.push(turn)
    return turn
  }

  for (const msg of messages) {
    if (msg.kind === 'tool_result' && consumedResultSeqs.has(msg.eventSeq)) {
      continue
    }

    const current: CliTranscriptTurn | undefined = turns[turns.length - 1]
    const isInitialTaskOnlyTurn =
      current !== undefined &&
      current.turnId === 'initial-task' &&
      current.blocks.length === 1 &&
      current.blocks[0].kind === 'user'

    const shouldStartNewTurn =
      current === undefined ||
      (msg.role === 'user' && current.blocks.length > 0) ||
      (!isInitialTaskOnlyTurn && msg.turnId !== null && current.turnId !== null && msg.turnId !== current.turnId)

    const turn = shouldStartNewTurn ? startTurn(msg) : current
    if (isInitialTaskOnlyTurn && msg.turnId && msg.turnId !== 'initial-task') {
      turn.turnId = msg.turnId
    } else if (turn.turnId === null && msg.turnId !== null) {
      turn.turnId = msg.turnId
    }
    if (msg.eventSeq < turn.minEventSeq) turn.minEventSeq = msg.eventSeq
    if (msg.eventSeq > turn.maxEventSeq) turn.maxEventSeq = msg.eventSeq

    if (msg.role === 'user' && msg.kind === 'text') {
      turn.blocks.push({ kind: 'user', key: messageBlockKey(msg), message: msg })
      continue
    }

    if (msg.kind === 'thinking') {
      const lines = msg.text ? msg.text.split(/\r?\n/).length : 0
      turn.blocks.push({
        kind: 'thinking',
        key: messageBlockKey(msg),
        message: msg,
        preview: thinkingPreview(msg.text),
        charCount: msg.text.length,
        lineCount: lines,
      })
      continue
    }

    if (msg.role === 'assistant' && msg.kind === 'text') {
      turn.blocks.push({
        kind: 'assistant',
        key: messageBlockKey(msg),
        message: msg,
        intermediate: msg.status === 'running',
      })
      continue
    }

    if (msg.kind === 'tool_call') {
      let matchedResult: CliAgentMessageRecord | null = null
      if (msg.toolCallId) {
        const candidates = resultsByCallId.get(msg.toolCallId)
        if (candidates && candidates.length > 0) {
          matchedResult = candidates.shift()!
          consumedResultSeqs.add(matchedResult.eventSeq)
          if (matchedResult.eventSeq > turn.maxEventSeq) turn.maxEventSeq = matchedResult.eventSeq
        }
      }
      turn.blocks.push({
        kind: 'tool',
        key: messageBlockKey(msg),
        toolName: msg.toolName || matchedResult?.toolName || 'tool',
        toolCallId: msg.toolCallId,
        call: msg,
        result: matchedResult,
        input: msg.toolInput,
        output: matchedResult ? matchedResult.toolOutput : null,
        status: matchedResult?.status ?? msg.status ?? 'running',
        error: matchedResult?.error ?? msg.error ?? null,
        at: msg.at,
      })
      continue
    }

    if (msg.kind === 'tool_result') {
      turn.blocks.push({
        kind: 'tool',
        key: messageBlockKey(msg),
        toolName: msg.toolName || 'tool',
        toolCallId: msg.toolCallId,
        call: null,
        result: msg,
        input: null,
        output: msg.toolOutput,
        status: msg.status ?? 'done',
        error: msg.error,
        at: msg.at,
      })
    }
  }

  // Attach turn completion markers by turnId first, falling back to sequence position.
  const sortedCompletions = [...turnCompletions].sort((a, b) => a.eventSeq - b.eventSeq)
  for (const completion of sortedCompletions) {
    let target: CliTranscriptTurn | undefined
    if (completion.turnId) {
      target = turns.find((t) => t.turnId === completion.turnId && t.completion === null)
        ?? turns.find((t) => t.turnId === completion.turnId)
    }
    if (!target) {
      // Find the last turn whose messages started at or before completion.eventSeq.
      for (let i = turns.length - 1; i >= 0; i--) {
        if (turns[i].minEventSeq <= completion.eventSeq) {
          target = turns[i]
          break
        }
      }
    }
    if (target) {
      target.completion = completion
    }
  }

  return turns
}

/** Format a full untruncated session transcript as plain text for Copy Full Transcript. */
export function formatTranscriptText(agent: CliAgentRecord, turns: readonly CliTranscriptTurn[]): string {
  const parts: string[] = [
    `# ${cliAgentSessionTitle(agent)}`,
    `Agent: ${cliAgentDisplayName(agent)} (${agent.harnessId})`,
    `Repository: ${agent.repoPath}${agent.branch ? ` (${agent.branch})` : ''}`,
    '',
  ]

  for (const turn of turns) {
    parts.push(`--- Turn ${turn.index}${turn.turnId ? ` (${turn.turnId})` : ''} ---`)
    for (const block of turn.blocks) {
      switch (block.kind) {
        case 'user':
          parts.push('[User]')
          parts.push(block.message.text)
          parts.push('')
          break
        case 'thinking':
          parts.push('[Thinking]')
          parts.push(block.message.text)
          parts.push('')
          break
        case 'assistant':
          parts.push(block.intermediate ? '[Assistant (intermediate)]' : '[Assistant]')
          parts.push(block.message.text)
          parts.push('')
          break
        case 'tool':
          parts.push(
            `[Tool: ${block.toolName}${block.toolCallId ? ` #${block.toolCallId}` : ''} (${block.status})]`,
          )
          if (block.input !== null) {
            parts.push('Input:')
            parts.push(block.input)
          }
          if (block.output !== null) {
            parts.push('Output:')
            parts.push(block.output)
          }
          if (block.error) {
            parts.push(`Error: ${block.error}`)
          }
          parts.push('')
          break
      }
    }
    if (turn.completion) {
      parts.push(
        `[Turn ${turn.completion.status}${turn.completion.error ? `: ${turn.completion.error}` : ''}]`,
      )
      parts.push('')
    }
  }

  return parts.join('\n').trimEnd()
}
