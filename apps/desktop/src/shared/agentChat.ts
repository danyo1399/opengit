/**
 * Built-in agent chat types and transcript reducer, shared between the main
 * process and the renderer. Independent of any specific agent harness.
 */
import { normalizeSessionName } from './agents'
import { formatCanonicalAntigravityToolSummary, resolveAntigravityNativeToolAlias } from './antigravityTools'
import type { AiReasoningEffort } from './types'
import { getTranscriptItemsChange, recordTranscriptItemsChange } from './transcriptProjection'

/** A quoted earlier message attached to a user or bot-to-bot reply. */
export interface MessageQuote {
  messageId: string
  author: 'user' | 'bot'
  excerpt: string
  /**
   * When present, identifies the bot whose transcript owns `messageId` (sender-local scope
   * for cross-bot `message_bot` quotes). Omitted for legacy/same-transcript user quotes.
   */
  sourceBotId?: string
  /** Snapshot of the `sourceBotId` bot's display name at send time (fallback if renamed/deleted). */
  sourceBotName?: string
  /**
   * When `author === 'bot'`, identifies which bot authored the quoted message (sender, recipient,
   * or a third bot). Omitted for legacy/same-transcript quotes authored by the current bot.
   */
  authorBotId?: string
  /** Snapshot of the `authorBotId` bot's display name at send time (fallback if renamed/deleted). */
  authorBotName?: string
}

/**
 * Semantic kind of a direct bot-to-bot message (omitted for team messages and legacy payloads).
 * - `'request'`: initiated via `message_bot` (or legacy direct messages without `directKind`), carrying a required response obligation and sender `direct_wait` task.
 * - `'reply'`: delivered via `respond_to_message`, carrying an optional response context with no pre-settle enforcement/reminders and no reciprocal `direct_wait` task.
 */
export type DirectBotMessageKind = 'request' | 'reply'

/**
 * Structured reply correlation metadata attached to a direct `respond_to_message` delivery.
 * Independent of optional `quotedMessageId` display/context quotes and never exposes internal `waitTaskId` or filesystem paths.
 */
export interface DirectBotMessageReplyTo {
  /**
   * Local persisted `bot_messages.id` of the correlated earlier message on this bot's own transcript
   * (for inbound replies: the recipient's earlier outgoing message; for sender-local outgoing reply
   * rows: the inbound direct message being answered), when known.
   */
  messageId?: string
  /** Exchange/chain identifier linking the reply to its direct exchange, when known. */
  chainId?: string
}

/** Attribution metadata recording who sent an inbound message to a bot. */
export type MessageOrigin =
  | { kind: 'user' }
  | {
      kind: 'bot'
      botId: string
      botName?: string
      teamId?: string
      teamSeq?: number
      /** Referenced `replyToSeq` of the triggering team event, when applicable. */
      replyToSeq?: number
      /** Direct bot-to-bot message semantic kind (`'request'` vs `'reply'`; omitted for team and legacy messages). */
      directKind?: DirectBotMessageKind
      /** Structured reply correlation metadata for direct `respond_to_message` replies (independent of `quotedMessageId`). */
      replyTo?: DirectBotMessageReplyTo
    }
  | {
      kind: 'system'
      /** Well-known sources include `'routine'`, `'background-job'`, `'cli-agent-watch'`, `'team-card-watch'`, `'team-card-mention'`, `'team-card-reminder'`, `'team-settle'`, and `'sub-bot-settle'`. */
      source?: string
      label?: string
      teamId?: string
      teamSeq?: number
      routineId?: string
      routineName?: string
      runId?: string
      attempt?: number
      maxAttempts?: number
      scheduleLabel?: string
      scheduledFor?: number
      triggeredAt?: number
      nextScheduledFor?: number | null
      cronExpression?: string
      timezone?: string
      triggerKind?: 'scheduled' | 'retry' | 'catch-up' | 'manual'
    }

/** Structured team-response evidence persisted for `respond_to_team_message` tool calls (startup reconciliation). */
export interface BotTeamResponseMeta {
  responded: true
  mode: 'replied' | 'no_response'
  teamId: string
  teamSeq: number
  responseTeamSeq?: number
  turnId?: string
}

/**
 * Dual-read parser for persisted tool-call team-response metadata.
 * Accepts canonical `teamResponse` (`teamId`, `teamSeq`, `responseTeamSeq`) as well as
 * pre-v33 legacy `channelResponse` (`channelId`, `channelSeq`, `responseChannelSeq`).
 */
export function parseTeamResponseMeta(raw: unknown): BotTeamResponseMeta | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  if (obj.responded !== true) return undefined
  const teamId =
    typeof obj.teamId === 'string' && obj.teamId.trim()
      ? obj.teamId.trim()
      : typeof obj.channelId === 'string' && obj.channelId.trim()
        ? obj.channelId.trim()
        : ''
  const rawSeq = typeof obj.teamSeq === 'number' ? obj.teamSeq : obj.channelSeq
  const teamSeq =
    typeof rawSeq === 'number' && Number.isSafeInteger(rawSeq) && rawSeq > 0 ? rawSeq : undefined
  if (!teamId || teamSeq === undefined) return undefined
  const mode: 'replied' | 'no_response' = obj.mode === 'no_response' ? 'no_response' : 'replied'
  const rawRespSeq =
    typeof obj.responseTeamSeq === 'number' ? obj.responseTeamSeq : obj.responseChannelSeq
  const responseTeamSeq =
    typeof rawRespSeq === 'number' && Number.isSafeInteger(rawRespSeq) && rawRespSeq > 0
      ? rawRespSeq
      : undefined
  const turnId = typeof obj.turnId === 'string' && obj.turnId.trim() ? obj.turnId.trim() : undefined
  return {
    responded: true,
    mode,
    teamId,
    teamSeq,
    ...(responseTeamSeq !== undefined ? { responseTeamSeq } : {}),
    ...(turnId ? { turnId } : {}),
  }
}

/** Whether a transcript item is a routine trigger prompt persisted as a system-origin message. */
export function isRoutineTriggerItem(item: AgentTranscriptItem): boolean {
  return item.kind === 'user' && item.origin?.kind === 'system' && item.origin.source === 'routine'
}

/** Chain metadata stamped on bot-to-bot messages for depth capping and cycle detection. */
export interface MessageChainMeta {
  chainId: string
  hops: number
  path: string[]
  /** Optional additional paths preserved when multiple wakes coalesce so loop guards cannot weaken. */
  coalescedPaths?: string[][]
}

/** Sanitized Web Push dispatch summary attached to a `notify_user` notification (never contains endpoints or keys). */
export interface BotNotificationPushSummary {
  attempted: number
  delivered: number
  failed: number
  removed: number
  skippedReason?: 'opt_out' | 'no_devices' | 'unconfigured' | 'category_disabled'
}

/** Durable metadata attached to a user-visible bot chat notification (`notify_user`). */
export interface BotNotificationMeta {
  source: 'notify_user'
  /** Whether Web Push delivery was requested for this notification (defaults to true). */
  pushRequested?: boolean
  /** Sanitized summary of Web Push delivery outcome (when evaluated). */
  pushSummary?: BotNotificationPushSummary
}

/** Delivery outcome for an outgoing direct bot-to-bot message (`message_bot` or `respond_to_message`). */
export type OutgoingBotMessageDeliveryStatus = 'delivered' | 'queued'

/** Originating communication tool that produced an outgoing direct bot-to-bot message. */
export type OutgoingBotMessageToolName = 'message_bot' | 'respond_to_message'

/** Relationship/role context of the direct message recipient relative to the sender bot. */
export type OutgoingBotMessageTargetRole = 'parent' | 'sub-bot' | 'peer'

/** Delivery action for an outgoing bot-to-CLI-agent prompt (`send_cli_agent_message`, `start_cli_agent`, `resume_cli_agent`). */
export type OutgoingCliAgentMessageDeliveryKind = 'sent' | 'started' | 'resumed'

/** Originating CLI-agent tool that produced an outgoing bot-to-CLI-agent prompt. */
export type OutgoingCliAgentMessageToolName =
  | 'send_cli_agent_message'
  | 'start_cli_agent'
  | 'resume_cli_agent'

/** What the main process tells the chat view about a session as it works. */
export type AgentChatEvent =
  | {
      type: 'user'
      text: string
      attachments?: AgentAttachmentInfo[]
      at?: number
      messageId?: string
      inboxMessageId?: string
      quote?: MessageQuote
      origin?: MessageOrigin
      chain?: MessageChainMeta
      timestamp?: number
    }
  | {
      type: 'queued'
      id: string
      text: string
      attachments?: AgentAttachmentInfo[]
      origin?: MessageOrigin
      createdAt?: number
      steering?: boolean
      blockedReason?: string | null
      waitingRetry?: boolean
      availableAt?: number
      lastError?: string | null
      at?: number
    }
  | { type: 'queued_steering'; id: string; at?: number }
  | { type: 'queued_removed'; id: string; at?: number }
  | { type: 'text'; delta: string; at?: number }
  | { type: 'thinking_start'; at?: number }
  | { type: 'thinking'; delta: string; at?: number }
  | { type: 'thinking_end'; at?: number }
  | { type: 'toolcall_start'; at?: number }
  /** The assistant's message ended; with `error` when it ended because the model failed. */
  | {
      type: 'message_end'
      error?: string
      attachments?: AgentAttachmentInfo[]
      at?: number
      messageId?: string
      timestamp?: number
    }
  | {
      type: 'tool_start'
      id: string
      messageId?: string
      name: string
      /** Original raw provider tool name when it differs from canonical `name` (e.g. `read_file` -> `read`). */
      rawToolName?: string
      summary: string
      input?: string
      inputTruncated?: boolean
      inputTotalChars?: number
      rawArgs?: string
      hasRawArgs?: boolean
      rawArgsTruncated?: boolean
      rawArgsTotalChars?: number
      at?: number
      timestamp?: number
    }
  | {
      type: 'tool_end'
      id: string
      messageId?: string
      isError: boolean
      output: string
      outputTruncated?: boolean
      outputTotalChars?: number
      outputStorageTruncated?: boolean
      durationMs?: number
      linkedOutgoingMessageId?: string
      /** Structured team-response evidence persisted for `respond_to_team_message` tool calls (startup reconciliation). */
      teamResponse?: BotTeamResponseMeta
      at?: number
    }
  /** A tool call waits for the user to allow it. */
  | {
      type: 'approval'
      requestId: string
      toolCallId: string
      tool: string
      summary: string
      input?: string
      /** When false, hides "Always allow" because this tool requires approval on every call (`once`). */
      allowAlways?: boolean
      at?: number
      timestamp?: number
    }
  /** The user answered, or the run ended before they did. */
  | { type: 'approval_done'; requestId: string; allowed: boolean; at?: number }
  | { type: 'notice'; text: string; tone: 'info' | 'error'; transient?: boolean; messageId?: string; at?: number; timestamp?: number }
  | {
      type: 'notification'
      notificationId: string
      botId: string
      botName?: string
      title?: string
      message: string
      messageId?: string
      meta?: BotNotificationMeta
      at?: number
      timestamp?: number
    }
  | {
      type: 'outgoing_bot_message'
      text: string
      targetBotId: string
      targetBotName?: string
      targetRole?: OutgoingBotMessageTargetRole
      deliveryStatus: OutgoingBotMessageDeliveryStatus
      toolName: OutgoingBotMessageToolName
      toolCallId?: string
      directKind?: DirectBotMessageKind
      replyTo?: DirectBotMessageReplyTo
      attachments?: AgentAttachmentInfo[]
      quote?: MessageQuote
      chain?: MessageChainMeta
      recipientMessageId?: string
      messageId?: string
      at?: number
      timestamp?: number
    }
  | {
      type: 'outgoing_cli_agent_message'
      text: string
      cliAgentId: string
      cliAgentName?: string
      harnessId?: string
      harnessName?: string
      templateName?: string
      branch?: string
      repoLabel?: string
      worktreeLabel?: string
      deliveryKind: OutgoingCliAgentMessageDeliveryKind
      toolName: OutgoingCliAgentMessageToolName
      toolCallId?: string
      messageId?: string
      at?: number
      timestamp?: number
    }
  /** The run is over and nothing more will happen until the user writes again. */
  | { type: 'settled'; aborted: boolean; at?: number }

export type AgentApprovalState = 'pending' | 'allowed' | 'denied'

export type AgentTranscriptItem =
  | {
      kind: 'user'
      text: string
      attachments?: AgentAttachmentInfo[]
      id?: string
      inboxMessageId?: string
      at?: number
      quote?: MessageQuote
      origin?: MessageOrigin
      chain?: MessageChainMeta
    }
  | {
      kind: 'assistant'
      text: string
      thinking: string
      attachments?: AgentAttachmentInfo[]
      error?: string
      streaming: boolean
      /** Optional stable message identifier (e.g. SQLite row id for bot messages). */
      id?: string
      /** Optional epoch ms timestamp for when this message was created/finished. */
      at?: number
      /** True while the model is actively streaming a thinking block. */
      thinkingActive?: boolean
      /** Epoch ms when the active thinking block started. */
      thinkingStartedAt?: number
      /** Accumulated ms spent thinking in this message. */
      thinkingDurationMs?: number
      /** True while the model is streaming tool-call arguments before execution starts. */
      preparingTool?: boolean
    }
  /** A tool call, with the user's answer when it had to wait for one. */
  | {
      kind: 'tool'
      id: string
      /** Optional persisted SQLite row id for on-demand full tool detail/output retrieval. */
      messageId?: string
      name: string
      /** Original raw provider tool name when it differs from canonical `name` (e.g. `read_file` -> `read`). */
      rawToolName?: string
      summary: string
      input?: string
      /** True when `input` / raw arguments in this payload are a transport preview and can be expanded on demand. */
      inputTruncated?: boolean
      /** Full character count of persisted raw arguments (or display `input` for legacy rows). */
      inputTotalChars?: number
      /** Canonical raw JSON tool arguments up to `MAX_BOT_TOOL_DETAIL_CHARS`; persisted in SQLite and omitted from preview payloads. */
      rawArgs?: string
      /** True when canonical raw arguments were persisted for this tool call (omitted/false on legacy rows). */
      hasRawArgs?: boolean
      /** True when `rawArgs` exceeded the 262,144-character persistence safety cap. */
      rawArgsTruncated?: boolean
      /** Exact total character count of original raw arguments before any safety-cap truncation. */
      rawArgsTotalChars?: number
      status: 'running' | 'done' | 'error'
      output: string
      /** True when `output` in this payload was truncated for transport and can be expanded on demand. */
      outputTruncated?: boolean
      /** Full character count of original tool output before any transport or safety-cap truncation. */
      outputTotalChars?: number
      /** True when persisted `output` exceeded the 262,144-character persistence safety cap. */
      outputStorageTruncated?: boolean
      /** Optional epoch ms timestamp for when this tool call started. */
      at?: number
      /** Epoch ms when the tool started running (reset once approved). */
      startedAt?: number
      /** Total ms spent executing, once finished. */
      durationMs?: number
      /** When set, this successful direct-message tool call is represented by the linked outgoing message row. */
      linkedOutgoingMessageId?: string
      /** Structured team-response evidence persisted for `respond_to_team_message` tool calls (startup reconciliation). */
      teamResponse?: BotTeamResponseMeta
      approval?: { requestId: string; answer: AgentApprovalState; allowAlways?: boolean }
    }
  /** A tool call that waits for the user before the harness has reported it as started. */
  | { kind: 'approval'; requestId: string; tool: string; summary: string; input?: string; answer: AgentApprovalState; allowAlways?: boolean; at?: number }
  | { kind: 'notice'; text: string; tone: 'info' | 'error'; transient?: boolean; id?: string; at?: number }
  | {
      kind: 'notification'
      notificationId: string
      id?: string
      botId: string
      botName?: string
      title?: string
      message: string
      at?: number
      meta?: BotNotificationMeta
    }
  | {
      kind: 'outgoing_bot_message'
      /** Optional stable message identifier (SQLite row id in the sender's `bot_messages`). */
      id?: string
      /** Full sender-local Markdown message text (never truncated tool input). */
      text: string
      /** Recipient bot ID. */
      targetBotId: string
      /** Snapshot of recipient bot display name at send time (fallback if renamed/deleted). */
      targetBotName?: string
      /** Optional relationship/role context of the target relative to the sender. */
      targetRole?: OutgoingBotMessageTargetRole
      /** Delivery status at acceptance (`delivered` = woke target, `queued` = queued behind active run). */
      deliveryStatus: OutgoingBotMessageDeliveryStatus
      /** Originating tool name (`message_bot` or `respond_to_message`). */
      toolName: OutgoingBotMessageToolName
      /** Originating tool call ID used to suppress the duplicate generic tool chip in display projections. */
      toolCallId?: string
      /** Direct message semantic kind (`'request'` for `message_bot`, `'reply'` for `respond_to_message`). */
      directKind?: DirectBotMessageKind
      /** Structured reply correlation metadata pointing to the sender-local inbound message/exchange being answered. */
      replyTo?: DirectBotMessageReplyTo
      /** Optional sender-local attachment metadata chips. */
      attachments?: AgentAttachmentInfo[]
      /** Optional server-built quote metadata when `quotedMessageId` was used. */
      quote?: MessageQuote
      /** Optional chain metadata (chainId, hops, path) recorded at delivery time. */
      chain?: MessageChainMeta
      /** Optional recipient-side persisted message ID when immediately dispatched. */
      recipientMessageId?: string
      /** Epoch ms timestamp when the outgoing message was accepted for delivery. */
      at?: number
    }
  | {
      kind: 'outgoing_cli_agent_message'
      /** Optional stable message identifier (SQLite row id in the sender's `bot_messages`). */
      id?: string
      /** Full sender-local Markdown prompt text (never truncated tool input). */
      text: string
      /** Target managed CLI agent session ID. */
      cliAgentId: string
      /** Snapshot of target agent/session display name at send time. */
      cliAgentName?: string
      /** Target harness ID (e.g. `claude`, `codex`, `antigravity`). */
      harnessId?: string
      /** Snapshot of human-friendly harness display name (e.g. `Claude Code`). */
      harnessName?: string
      /** Optional CLI Agent Template display name snapshot. */
      templateName?: string
      /** Optional git branch name (display-safe). */
      branch?: string
      /** Optional display-safe repository label (basename; never raw local path over Remote Web). */
      repoLabel?: string
      /** Optional display-safe worktree label (basename; never raw local path over Remote Web). */
      worktreeLabel?: string
      /** Delivery action (`sent`, `started`, or `resumed`). */
      deliveryKind: OutgoingCliAgentMessageDeliveryKind
      /** Originating tool name (`send_cli_agent_message`, `start_cli_agent`, or `resume_cli_agent`). */
      toolName: OutgoingCliAgentMessageToolName
      /** Originating tool call ID used to suppress the duplicate generic tool chip in display projections. */
      toolCallId?: string
      /** Epoch ms timestamp when the outgoing prompt was accepted/written. */
      at?: number
    }

export interface AgentQueuedMessage {
  id: string
  text: string
  attachments?: AgentAttachmentInfo[]
  /** True once promoted via Steer and awaiting delivery after the current step. */
  steering?: boolean
  /** Attribution metadata for who/what enqueued this prompt (user, bot, routine, background job, system). */
  origin?: MessageOrigin
  /** Epoch ms when the prompt was durably queued. */
  createdAt?: number
  /** Visible explanation when dispatch is currently blocked (e.g. no AI model configured). */
  blockedReason?: string | null
  /** True when the message is delayed awaiting a retry attempt. */
  waitingRetry?: boolean
  /** Next eligible dispatch timestamp (epoch ms) when delayed/retrying. */
  availableAt?: number
  /** Redacted last delivery error when waiting for retry. */
  lastError?: string | null
}

export interface AgentTranscript {
  items: AgentTranscriptItem[]
  /** Messages queued to run after the current turn, or promoted to steer the active step. */
  queued?: AgentQueuedMessage[]
  /** A run is in progress. */
  busy: boolean
  /** Epoch ms when the current working step began, for the live timer while waiting on the model. */
  activityStartedAt?: number
}

export const EMPTY_TRANSCRIPT: AgentTranscript = { items: [], busy: false }

/** A model the app can use for AI tasks or agent chat. */
export interface AgentModelInfo {
  provider: string
  /** Display name of the provider (e.g. "Anthropic", "Ollama"). */
  providerName?: string
  id: string
  name: string
  /** It can be given images. */
  images: boolean
  /** It supports extended thinking / reasoning. */
  reasoning?: boolean
  /** Supported reasoning effort levels for this model when `reasoning` is true. */
  reasoningLevels?: AiReasoningEffort[]
  /** True when the model is globally disabled (populated by management-list APIs such as Preferences › AI). */
  disabled?: boolean
  /** True when this entry originates from a built-in Pi provider catalog rather than a custom or user-added model. */
  isBuiltinCatalog?: boolean
}

/** Where a diff snippet attached to chat came from. */
export type AgentDiffSource =
  | { kind: 'unstaged' }
  | { kind: 'staged' }
  | { kind: 'worktree' }
  | { kind: 'commit'; sha: string; summary?: string; parent?: number }
  | { kind: 'range'; from: string; to: string; title?: string }
  | { kind: 'againstWorktree'; sha: string }
  | { kind: 'stash'; index: number; sha?: string; baseSha?: string; branch?: string; message?: string }
  | {
      kind: 'conflict'
      operation: 'merge' | 'rebase' | 'cherry-pick' | 'revert' | 'stash'
      pane: 'ours' | 'theirs' | 'base' | 'output'
      oursLabel?: string
      theirsLabel?: string
      theirsSha?: string
      ontoSha?: string
      origHeadSha?: string
      rebasedBranch?: string
      step?: number
      total?: number
      lastAction?: string
    }

/** Highlighted lines and surrounding context from any diff or conflict view. */
export interface AgentDiffContext {
  kind: 'diff'
  path: string
  originalPath?: string
  status?: string
  source: AgentDiffSource
  side?: 'old' | 'new' | 'both' | 'ours' | 'theirs' | 'base' | 'output'
  oldStartLine?: number
  oldEndLine?: number
  newStartLine?: number
  newEndLine?: number
  /** 1-based inclusive start column within the first selected line when only part of a line is selected. */
  startColumn?: number
  /** 1-based inclusive end column within the last selected line when only part of a line is selected. */
  endColumn?: number
  selectedText: string
  surroundingDiff?: string
  section?: string
  workspace?: {
    name: string
    path: string
    isLinkedWorktree?: boolean
    mainWorktreePath?: string
    workspaceGroup?: string
  }
  branch?: string
  headSha?: string
}

/** Highlighted output snippet selected from the built-in terminal panel. */
export interface AgentTerminalContext {
  kind: 'terminal'
  /** Display title of the terminal tab (e.g. `zsh`, `zsh 2`). */
  title: string
  /** Working directory of the terminal when known. */
  cwd?: string
  /** Selected terminal text (line endings normalized, trailing whitespace trimmed). */
  selectedText: string
  /** 1-based line count of the selected snippet, for concise labels. */
  lineCount?: number
}

/** A GitHub issue explicitly attached by the user as context for an agent chat message. */
export interface AgentIssueContext {
  kind: 'issue'
  /** Issue number on GitHub (positive integer). */
  number: number
  /** Issue title. */
  title: string
  /** Hosting repository slug (e.g. `owner/repo`), when known. */
  repoSlug?: string
  /** Current state (`open` or `closed`), when known. */
  state?: 'open' | 'closed'
  /** Reason a closed issue was closed (`completed` or `not planned`), when known. */
  stateReason?: 'completed' | 'not planned' | null
  /** Author login, when known. */
  author?: string
  /** Issue labels, when known. */
  labels?: string[]
  /** Assignee logins, when known. */
  assignees?: string[]
  /** Web URL of the issue, when known. */
  url?: string
}

/**
 * A git item explicitly attached by the user as context for an agent chat message:
 * a commit, a branch (local or remote), a tag, a worktree checkout, a file, a folder, a diff snippet, a terminal selection, or a GitHub issue.
 */
export type AgentGitContext =
  | { kind: 'commit'; sha: string; summary?: string }
  | { kind: 'branch'; name: string; sha?: string; isRemote?: boolean }
  | { kind: 'tag'; name: string; sha?: string; annotated?: boolean; message?: string }
  | { kind: 'worktree'; path: string; name: string; branch?: string; sha?: string; isMain?: boolean }
  | { kind: 'file'; path: string; originalPath?: string }
  | { kind: 'folder'; path: string }
  | AgentDiffContext
  | AgentTerminalContext
  | AgentIssueContext

export type AgentGitContextKind = AgentGitContext['kind']

/**
 * Something the user sends with a message: a file by its path, an image that
 * has no file of its own (one pasted, or dragged from a web page), as base64,
 * or a git context item (commit, branch, tag, worktree, file, folder, diff snippet, terminal selection, or GitHub issue).
 */
export type AgentAttachment = { path: string } | { name: string; mimeType: string; data: string } | AgentGitContext

/** Type guard for git context attachments (commit, branch, tag, worktree, file, folder, diff snippet, terminal selection, or GitHub issue). */
export function isGitContextAttachment(attachment: AgentAttachment): attachment is AgentGitContext {
  return 'kind' in attachment
}

/** Normalize a repository-relative folder path to forward slashes without leading/trailing slashes. */
export function normalizeFolderPath(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
}

/** Format a 1-based inclusive line range as `124` or `124-138`. */
export function formatLineRange(start?: number, end?: number): string | undefined {
  if (start === undefined) return undefined
  return end !== undefined && end !== start ? `${start}-${end}` : `${start}`
}

/** Format a 1-based inclusive line and column range as `11:51-61`, `11:51`, or `11:5-14:20`. */
export function formatLineColumnRange(
  startLine?: number,
  endLine?: number,
  startColumn?: number,
  endColumn?: number,
): string | undefined {
  if (startLine === undefined) return undefined
  if (startColumn === undefined || endColumn === undefined) return formatLineRange(startLine, endLine)
  const end = endLine ?? startLine
  if (startLine === end) {
    if (endColumn < startColumn) return formatLineRange(startLine, endLine)
    return startColumn === endColumn ? `${startLine}:${startColumn}` : `${startLine}:${startColumn}-${endColumn}`
  }
  return `${startLine}:${startColumn}-${end}:${endColumn}`
}

/** Deterministic FNV-1a 32-bit hex digest used for deduplicating diff snippet keys. */
function hashText(text: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

function diffSourceKey(source: AgentDiffSource): string {
  switch (source.kind) {
    case 'unstaged':
    case 'staged':
    case 'worktree':
      return source.kind
    case 'commit':
      return source.parent !== undefined ? `commit:${source.sha}:p${source.parent}` : `commit:${source.sha}`
    case 'range':
      return `range:${source.from}..${source.to}`
    case 'againstWorktree':
      return `againstWorktree:${source.sha}`
    case 'stash':
      return `stash:${source.index}`
    case 'conflict':
      return `conflict:${source.operation}:${source.pane}`
  }
}

/** Human-readable description of where a diff snippet originated. */
export function describeDiffSource(source: AgentDiffSource): string {
  switch (source.kind) {
    case 'unstaged':
      return 'Unstaged working tree changes'
    case 'staged':
      return 'Staged changes (index)'
    case 'worktree':
      return 'All uncommitted working tree changes'
    case 'commit':
      return source.summary ? `Commit ${source.sha} (${source.summary})` : `Commit ${source.sha}`
    case 'range':
      return source.title ? `${source.title} (${source.from}..${source.to})` : `Commit range ${source.from}..${source.to}`
    case 'againstWorktree':
      return `Commit ${source.sha} compared with working tree`
    case 'stash': {
      const details = [source.branch ? `on ${source.branch}` : '', source.message ?? ''].filter(Boolean).join(': ')
      return details ? `stash@{${source.index}} (${details})` : `stash@{${source.index}}`
    }
    case 'conflict': {
      const op = source.operation === 'stash' ? 'stash conflict' : `${source.operation} conflict`
      const sides = [source.oursLabel ? `ours: ${source.oursLabel}` : '', source.theirsLabel ? `theirs: ${source.theirsLabel}` : '']
        .filter(Boolean)
        .join(', ')
      return sides ? `${op} (${source.pane} pane; ${sides})` : `${op} (${source.pane} pane)`
    }
  }
}

function diffPrimaryRange(context: AgentDiffContext): string | undefined {
  return (
    formatLineColumnRange(context.newStartLine, context.newEndLine, context.startColumn, context.endColumn) ??
    formatLineColumnRange(context.oldStartLine, context.oldEndLine, context.startColumn, context.endColumn)
  )
}

/** Stable key identifying a git context item, used for deduplication and React keys. */
export function gitContextKey(context: AgentGitContext): string {
  switch (context.kind) {
    case 'commit':
      return `commit:${context.sha}`
    case 'branch':
      return `branch:${context.name}`
    case 'tag':
      return `tag:${context.name}`
    case 'worktree':
      return `worktree:${context.path}`
    case 'file':
      return `file:${context.path}`
    case 'folder':
      return `folder:${normalizeFolderPath(context.path)}`
    case 'diff': {
      const oldRange = formatLineRange(context.oldStartLine, context.oldEndLine) ?? ''
      const newRange = formatLineRange(context.newStartLine, context.newEndLine) ?? ''
      const colRange =
        context.startColumn !== undefined && context.endColumn !== undefined ? `:${context.startColumn}-${context.endColumn}` : ''
      return `diff:${diffSourceKey(context.source)}:${context.path}:${context.side ?? ''}:${oldRange}:${newRange}${colRange}:${hashText(context.selectedText)}`
    }
    case 'terminal':
      return `terminal:${context.title}:${context.cwd ?? ''}:${hashText(context.selectedText)}`
    case 'issue': {
      const slug = context.repoSlug?.trim().toLowerCase()
      return slug ? `issue:${slug}#${context.number}` : `issue:#${context.number}`
    }
  }
}

/** Concise label shown on a git context chip. */
export function gitContextLabel(context: AgentGitContext): string {
  switch (context.kind) {
    case 'commit': {
      const short = context.sha.slice(0, 7)
      return context.summary ? `${short} ${context.summary}` : short
    }
    case 'branch':
      return context.name
    case 'tag':
      return context.name
    case 'worktree':
      return context.branch && context.branch !== context.name ? `${context.name} (${context.branch})` : context.name
    case 'file': {
      const slash = Math.max(context.path.lastIndexOf('/'), context.path.lastIndexOf('\\'))
      return slash >= 0 ? context.path.slice(slash + 1) : context.path
    }
    case 'folder': {
      const normalized = normalizeFolderPath(context.path)
      const slash = normalized.lastIndexOf('/')
      const name = slash >= 0 ? normalized.slice(slash + 1) : normalized
      return name ? `${name}/` : '/'
    }
    case 'diff': {
      const slash = Math.max(context.path.lastIndexOf('/'), context.path.lastIndexOf('\\'))
      const name = slash >= 0 ? context.path.slice(slash + 1) : context.path
      const range = diffPrimaryRange(context)
      const head = range ? `${name}:${range}` : name
      const { source } = context
      switch (source.kind) {
        case 'commit':
          return `${head} @${source.sha.slice(0, 7)}`
        case 'stash':
          return `${head} (stash@{${source.index}})`
        case 'conflict':
          return `${head} (${source.operation} ${source.pane})`
        case 'staged':
          return `${head} (staged)`
        case 'unstaged':
          return `${head} (unstaged)`
        case 'worktree':
          return range ? head : `${head} (working tree)`
        case 'range':
          return `${head} (${source.title || `${source.from.slice(0, 7)}..${source.to.slice(0, 7)}`})`
        case 'againstWorktree':
          return `${head} (@${source.sha.slice(0, 7)}..wt)`
      }
    }
    case 'terminal': {
      const lines = context.lineCount ?? (context.selectedText ? context.selectedText.split(/\r?\n/).length : 0)
      const count = lines > 1 ? ` (${lines} lines)` : lines === 1 ? ' (1 line)' : ''
      return `${context.title || 'Terminal'}${count}`
    }
    case 'issue': {
      const title = context.title.trim()
      return title ? `#${context.number} ${title}` : `#${context.number}`
    }
  }
}

/** Detailed tooltip text for a git context chip. */
export function gitContextDetail(context: AgentGitContext): string {
  switch (context.kind) {
    case 'commit':
      return context.summary ? `Commit ${context.sha}\n${context.summary}` : `Commit ${context.sha}`
    case 'branch': {
      const prefix = context.isRemote ? 'Remote branch' : 'Branch'
      return context.sha ? `${prefix} ${context.name} (${context.sha.slice(0, 7)})` : `${prefix} ${context.name}`
    }
    case 'tag': {
      const prefix = context.annotated ? 'Annotated tag' : 'Tag'
      const head = context.sha ? `${prefix} ${context.name} (${context.sha.slice(0, 7)})` : `${prefix} ${context.name}`
      return context.message ? `${head}\n${context.message}` : head
    }
    case 'worktree': {
      const lines = [`Worktree ${context.name}`, context.path]
      if (context.branch) lines.push(`Branch: ${context.branch}`)
      return lines.join('\n')
    }
    case 'file':
      return context.originalPath ? `Changed file ${context.path}\nRenamed from: ${context.originalPath}` : `Changed file ${context.path}`
    case 'folder':
      return `Folder ${normalizeFolderPath(context.path)}/`
    case 'diff': {
      const hasColumns = context.startColumn !== undefined && context.endColumn !== undefined
      const oldRange = formatLineRange(context.oldStartLine, context.oldEndLine)
      const newRange = formatLineRange(context.newStartLine, context.newEndLine)
      const lineParts: string[] = []
      if (newRange && oldRange) {
        if (hasColumns) {
          const newSingle = context.newStartLine === (context.newEndLine ?? context.newStartLine)
          const oldSingle = context.oldStartLine === (context.oldEndLine ?? context.oldStartLine)
          if (newSingle && oldSingle) {
            lineParts.push(
              `new ${formatLineColumnRange(context.newStartLine, context.newEndLine, context.startColumn, context.endColumn)}`,
              `old ${formatLineColumnRange(context.oldStartLine, context.oldEndLine, context.startColumn, context.endColumn)}`,
            )
          } else {
            const colLabel =
              context.startColumn === context.endColumn
                ? `col ${context.startColumn}`
                : `cols ${context.startColumn}-${context.endColumn}`
            lineParts.push(`new ${newRange}`, `old ${oldRange}`, colLabel)
          }
        } else {
          lineParts.push(`new ${newRange}`, `old ${oldRange}`)
        }
      } else if (newRange) {
        lineParts.push(`L${formatLineColumnRange(context.newStartLine, context.newEndLine, context.startColumn, context.endColumn)}`)
      } else if (oldRange) {
        lineParts.push(`L${formatLineColumnRange(context.oldStartLine, context.oldEndLine, context.startColumn, context.endColumn)} (old)`)
      }
      const header = lineParts.length > 0 ? `Diff snippet: ${context.path} (${lineParts.join(', ')})` : `Diff snippet: ${context.path}`
      const lines = [header]
      if (context.originalPath) lines.push(`Renamed from: ${context.originalPath}`)
      lines.push(`Source: ${describeDiffSource(context.source)}`)
      if (context.branch) lines.push(`Branch: ${context.branch}`)
      if (context.workspace) lines.push(`Workspace: ${context.workspace.name} (${context.workspace.path})`)
      const preview = context.selectedText.trim()
      if (preview) {
        const snippet = preview.length > 240 ? `${preview.slice(0, 240)}…` : preview
        lines.push('', snippet.includes('\n') ? `Selected:\n${snippet}` : `Selected: ${snippet}`)
      }
      return lines.join('\n')
    }
    case 'terminal': {
      const lines = [`Terminal: ${context.title || 'Terminal'}`]
      if (context.cwd) lines.push(`Directory: ${context.cwd}`)
      const preview = context.selectedText.trim()
      if (preview) {
        const snippet = preview.length > 240 ? `${preview.slice(0, 240)}…` : preview
        lines.push('', snippet)
      }
      return lines.join('\n')
    }
    case 'issue': {
      const slug = context.repoSlug?.trim()
      const ref = slug ? `${slug}#${context.number}` : `#${context.number}`
      const title = context.title.trim()
      const lines = [title ? `GitHub Issue ${ref}: ${title}` : `GitHub Issue ${ref}`]
      if (context.state) {
        const stateLabel = context.state === 'closed' && context.stateReason ? `closed (${context.stateReason})` : context.state
        lines.push(`State: ${stateLabel}`)
      }
      if (context.author) lines.push(`Author: ${context.author}`)
      if (context.labels && context.labels.length > 0) lines.push(`Labels: ${context.labels.join(', ')}`)
      if (context.assignees && context.assignees.length > 0) lines.push(`Assignees: ${context.assignees.join(', ')}`)
      if (context.url) lines.push(context.url)
      return lines.join('\n')
    }
  }
}

/** Media/file classification for durable bot attachments. */
export type AgentAttachmentKind = 'image' | 'video' | 'audio' | 'document' | 'text' | 'file'

/** An attachment as the message it was sent with shows it. */
export interface AgentAttachmentInfo {
  name: string
  path?: string
  /** For an image, the image as a data URL. */
  image?: string
  /** For a git context attachment, its kind so the transcript renders a matching colored label. */
  kind?: AgentGitContextKind
  /** Extra detail shown in the tooltip (e.g. full SHA, worktree path, or commit summary). */
  detail?: string
  /** Durable attachment store ID (set for bot attachments so chips can resolve live vs deleted state). */
  attachmentId?: string
  /** Detected MIME type of the stored attachment. */
  mimeType?: string
  /** Size in bytes of the stored attachment. */
  sizeBytes?: number
  /** Broad media category for durable bot attachments. */
  attachmentKind?: AgentAttachmentKind
  /** Opaque local or remote thumbnail URL (preferred over inline base64 data URLs for bot attachments). */
  thumbnailUrl?: string
  /** Optional media duration in milliseconds (for video/audio attachments). */
  mediaDurationMs?: number
  /** Optional natural pixel width (for image/video attachments). */
  mediaWidth?: number
  /** Optional natural pixel height (for image/video attachments). */
  mediaHeight?: number
  /** Explicitly `false` for path-only (`store: false`) references not written to `bot_attachments`. */
  stored?: boolean
}

/** The longest text file put into a message whole. A longer one is named, for the agent to read itself. */
export const MAX_INLINE_FILE_BYTES = 200_000

/** A file put into a message in a `<file>` element, by its name. */
export function fileBlock(name: string, body: string): string {
  const quoted = name.replace(/"/g, '&quot;')
  return body ? `<file name="${quoted}">\n${body}\n</file>\n` : `<file name="${quoted}"></file>\n`
}

/** A git context item put into a message in a `<git-context>` element. */
export function gitContextBlock(kind: AgentGitContextKind, attrs: Record<string, string | undefined>, body: string): string {
  const entries: Array<[string, string | undefined]> = [['kind', kind], ...Object.entries(attrs)]
  const rendered = entries
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].length > 0)
    .map(([key, value]) => `${key}="${value.replace(/"/g, '&quot;')}"`)
    .join(' ')
  return body ? `<git-context ${rendered}>\n${body}\n</git-context>\n` : `<git-context ${rendered}></git-context>\n`
}

/** The bytes are not text: there is a NUL among the first few thousand, as git judges it. */
export function looksBinary(bytes: Uint8Array): boolean {
  return bytes.subarray(0, 8_000).includes(0)
}

/** The image types models take as they are; any other image is made a PNG first. */
export const MODEL_IMAGE_TYPES: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

/** Origin recorded when a session is relocated from a removed worktree to the main checkout. */
export interface DetachedSessionOrigin {
  /** Original execution directory of the removed worktree (or subfolder inside it). */
  cwd: string
  /** Original owning checkout path of the removed worktree when the session ran in a subfolder. */
  checkoutPath?: string
  /** Original repository-relative folder inside the removed worktree when the session was folder-scoped. */
  folder?: string
  /** Branch checked out in the removed worktree when it was removed, if known. */
  branch?: string
  /** Folder/display name of the removed worktree, if known. */
  worktreeName?: string
  /** Epoch ms when the session was detached. */
  detachedAt: number
}

/** Present when a folder-based session's directory is missing or no longer valid, rendering it read-only. */
export interface UnavailableFolderInfo {
  /** Recorded execution directory path that is missing or invalid. */
  cwd: string
  /** Repository-relative folder path, when derivable from checkout ownership. */
  folder?: string
  /** Human-readable explanation of why the folder cannot be used. */
  reason: string
}

function normalizePosixPath(raw: string): string {
  const cleaned = raw.replace(/\\/g, '/').replace(/\/+$/, '')
  return cleaned || '/'
}

function comparePathForPrefix(raw: string): string {
  const norm = normalizePosixPath(raw)
  return /^[a-zA-Z]:/.test(norm) ? norm.toLowerCase() : norm
}

/** Owning checkout root for a chat session (defaults to `cwd` for legacy records). */
export function sessionCheckoutPath(session: { cwd: string; checkoutPath?: string }): string {
  return session.checkoutPath?.trim() || session.cwd
}

/**
 * Repository-relative POSIX folder path for a folder-scoped session, or `null`
 * when the session runs at its owning checkout root.
 */
export function sessionRelativeFolder(session: { cwd: string; checkoutPath?: string }): string | null {
  const rawCheckout = sessionCheckoutPath(session)
  const normCwd = normalizePosixPath(session.cwd)
  const normCheckout = normalizePosixPath(rawCheckout)
  const cmpCwd = comparePathForPrefix(session.cwd)
  const cmpCheckout = comparePathForPrefix(rawCheckout)
  if (cmpCwd === cmpCheckout) return null
  if (cmpCheckout === '/') {
    return normCwd.startsWith('/') ? normCwd.slice(1) || null : null
  }
  if (!cmpCwd.startsWith(`${cmpCheckout}/`)) return null
  const rel = normCwd.slice(normCheckout.length + 1)
  return rel || null
}

/** True when a session's execution `cwd` differs from its owning `checkoutPath`. */
export function isFolderSession(session: { cwd: string; checkoutPath?: string }): boolean {
  return comparePathForPrefix(session.cwd) !== comparePathForPrefix(sessionCheckoutPath(session))
}

/** Lexically validate a repository-relative folder path for starting a folder-scoped Agent Chat. */
export function validateChatFolderRelativePath(
  folderPath: string,
): { ok: true; relative: string } | { ok: false; error: string } {
  if (!folderPath || folderPath.includes('\0')) {
    return { ok: false, error: 'Invalid folder path.' }
  }
  const trimmed = folderPath.trim()
  if (!trimmed) {
    return { ok: false, error: 'Choose a folder inside the repository.' }
  }
  if (trimmed.startsWith('/') || trimmed.startsWith('\\') || /^[a-zA-Z]:/.test(trimmed)) {
    return { ok: false, error: `Folder "${folderPath}" is outside the repository.` }
  }
  const normalized = trimmed.replace(/\\/g, '/').replace(/\/+$/, '')
  if (!normalized) {
    return { ok: false, error: 'Choose a folder inside the repository.' }
  }
  const segments = normalized.split('/')
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) {
    return { ok: false, error: `Invalid folder path "${folderPath}".` }
  }
  if (segments.some((seg) => seg.toLowerCase() === '.git')) {
    return { ok: false, error: 'Cannot start an agent chat in the .git directory.' }
  }
  return { ok: true, relative: normalized }
}

/** Checkout context shown in the Agent Chat header chip. */
export interface ChatCheckoutContext {
  /** Active branch name, or detached HEAD description. */
  branchLabel: string
  /** Whether the active checkout is the main checkout or a linked worktree. */
  kind: 'main' | 'worktree'
  /** Human-readable checkout kind shown in the header chip. */
  kindLabel: 'main checkout' | 'worktree'
  /** Full filesystem path of the checkout. */
  path: string
  /** Repository-relative folder when the active draft/session runs in a subfolder. */
  folder?: string
  /** Full filesystem path of the active execution directory when folder-scoped. */
  cwd?: string
  /** Tooltip detailing the checkout kind, branch, optional folder, and full path. */
  tooltip: string
}

/** Describe the active checkout (and optional subfolder) for the Agent Chat header context chip. */
export function describeChatCheckout(params: {
  path: string
  isLinkedWorktree: boolean
  head?: { type: 'branch'; name: string } | { type: 'unborn'; name: string } | { type: 'detached'; sha: string } | null
  worktreeBranch?: string
  worktreeSha?: string
  folder?: string | null
  folderPath?: string | null
}): ChatCheckoutContext {
  const kind: 'main' | 'worktree' = params.isLinkedWorktree ? 'worktree' : 'main'
  const kindLabel: 'main checkout' | 'worktree' = params.isLinkedWorktree ? 'worktree' : 'main checkout'
  let branchLabel: string
  if (params.head?.type === 'branch' || params.head?.type === 'unborn') {
    branchLabel = params.head.name
  } else if (params.head?.type === 'detached') {
    branchLabel = `HEAD (${params.head.sha.slice(0, 7)})`
  } else if (params.worktreeBranch) {
    branchLabel = params.worktreeBranch
  } else if (params.worktreeSha) {
    branchLabel = `HEAD (${params.worktreeSha.slice(0, 7)})`
  } else {
    branchLabel = params.path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || params.path
  }
  const kindTitle = params.isLinkedWorktree ? 'Linked worktree' : 'Main checkout'
  const cleanFolder = params.folder ? normalizeFolderPath(params.folder) : ''
  if (cleanFolder) {
    const absFolder = params.folderPath?.trim() || `${params.path.replace(/[\\/]+$/, '')}/${cleanFolder}`
    return {
      branchLabel,
      kind,
      kindLabel,
      path: params.path,
      folder: cleanFolder,
      cwd: absFolder,
      tooltip: `${kindTitle} · ${branchLabel} · ${cleanFolder}\n${absFolder}\nCheckout: ${params.path}`,
    }
  }
  return {
    branchLabel,
    kind,
    kindLabel,
    path: params.path,
    tooltip: `${kindTitle} · ${branchLabel}\n${params.path}`,
  }
}

/** Summary metadata for an agent chat session shown in the sessions list and quick-switcher. */
export interface AgentSessionSummary {
  id: string
  cwd: string
  /** Owning repository/worktree root (defaults to `cwd` for legacy records). */
  checkoutPath?: string
  title: string
  titleManual: boolean
  createdAt: number
  updatedAt: number
  archived: boolean
  unread: boolean
  busy: boolean
  waitingApproval: boolean
  model: AgentModelInfo | null
  messageCount: number
  /** Present when this session was preserved from a removed worktree and is read-only. */
  detached?: DetachedSessionOrigin
}

/** Listed sessions and available models for a checkout. */
export interface AgentSessionListInfo {
  cwd: string
  /** Owning repository/worktree root for this session list (defaults to `cwd`). */
  checkoutPath?: string
  sessions: AgentSessionSummary[]
  defaultModel: AgentModelInfo | null
  models: AgentModelInfo[]
}

/** A checkout's session as the chat view opens it. */
export interface AgentSessionInfo {
  id: string
  cwd: string
  /** Owning repository/worktree root (defaults to `cwd` for legacy records). */
  checkoutPath?: string
  title: string
  titleManual: boolean
  createdAt: number
  updatedAt: number
  archived: boolean
  unread: boolean
  transcript: AgentTranscript
  /** The model in use, or null when no model is configured. */
  model: AgentModelInfo | null
  models: AgentModelInfo[]
  /** Present when this session was preserved from a removed worktree and is read-only. */
  detached?: DetachedSessionOrigin
  /** Present when a folder-based session's directory is missing or no longer valid, rendering it read-only. */
  unavailableFolder?: UnavailableFolderInfo
}

/** True when any transcript item is waiting for the user to approve a tool call. */
export function hasPendingApproval(transcript: AgentTranscript): boolean {
  return transcript.items.some(
    (item) => (item.kind === 'approval' && item.answer === 'pending') || (item.kind === 'tool' && item.approval?.answer === 'pending'),
  )
}

/** The name a fork of a session starts with, so that it is told apart from the session it came from. */
export function forkedSessionTitle(title: string): string {
  const base = title.trim() || 'Session'
  const suffixed = `${base} (fork)`
  return suffixed.length <= 80 ? suffixed : `${base.slice(0, 72).trimEnd()} (fork)`
}

export const COMPACTION_START_NOTICE_TEXT = 'Compacting the conversation…'
export const COMPACTION_INTERRUPTED_NOTICE_TEXT = 'Compaction interrupted.'

/** True when a notice represents an in-progress compaction start banner. */
export function isCompactionStartNotice(notice: { text: string; tone?: 'info' | 'error' }): boolean {
  return notice.tone !== 'error' && notice.text.trim() === COMPACTION_START_NOTICE_TEXT
}

/** True when a notice represents a terminal compaction outcome (success, cancellation, or failure). */
export function isTerminalCompactionNotice(notice: { text: string; tone?: 'info' | 'error' }): boolean {
  if (notice.tone === 'error') return true
  const trimmed = notice.text.trim()
  return (
    trimmed.startsWith('Compacted conversation') ||
    trimmed === 'Conversation compacted.' ||
    trimmed === 'Compaction cancelled.' ||
    trimmed === 'Compaction completed.' ||
    trimmed.startsWith('Compaction failed')
  )
}

/** True when a notice is transient/ephemeral and must not be persisted as a durable transcript row. */
export function isTransientNotice(notice: { text: string; tone?: 'info' | 'error'; transient?: boolean }): boolean {
  return Boolean(notice.transient) || isCompactionStartNotice(notice)
}

/**
 * True when the compaction-start notice at `startIndex` is followed by a terminal
 * compaction notice before another compaction start, a non-notice conversation item,
 * a stop/interrupted notice, or the end of the transcript.
 */
export function hasMatchingTerminalCompactionNotice(
  items: readonly AgentTranscriptItem[],
  startIndex: number,
): boolean {
  for (let j = startIndex + 1; j < items.length; j++) {
    const next = items[j]
    if (next.kind !== 'notice') return false
    if (isCompactionStartNotice(next)) return false
    if (isTerminalCompactionNotice(next)) return true
    const trimmed = next.text.trim()
    if (trimmed === 'Stopped.' || trimmed === COMPACTION_INTERRUPTED_NOTICE_TEXT) return false
  }
  return false
}

/** Normalize a transcript loaded from disk after an app restart so nothing remains stuck streaming or running. */
export function sanitizePersistedTranscript(transcript: AgentTranscript): AgentTranscript {
  const items = transcript.items.map((item, index, all): AgentTranscriptItem => {
    if (item.kind === 'assistant') {
      const { thinkingActive: _ta, thinkingStartedAt: _ts, preparingTool: _pt, ...rest } = item
      return { ...rest, streaming: false }
    }
    if (item.kind === 'tool') {
      const { startedAt: _s, ...rest } = item
      const approval = item.approval?.answer === 'pending' ? { ...item.approval, answer: 'denied' as const } : item.approval
      if (item.status === 'running') {
        return {
          ...rest,
          ...(approval ? { approval } : {}),
          status: 'error',
          output: item.output || 'Interrupted.',
        }
      }
      return approval ? { ...rest, approval } : rest
    }
    if (item.kind === 'approval' && item.answer === 'pending') {
      return { ...item, answer: 'denied' }
    }
    if (item.kind === 'notice') {
      const { transient: _transient, ...rest } = item
      if (isCompactionStartNotice(rest) && !hasMatchingTerminalCompactionNotice(all, index)) {
        return { ...rest, tone: 'info', text: COMPACTION_INTERRUPTED_NOTICE_TEXT }
      }
      return item.transient !== undefined ? rest : item
    }
    return item
  })
  return { items, busy: false }
}

const SESSION_MINUTE = 60_000
const SESSION_HOUR = 60 * SESSION_MINUTE
const SESSION_DAY = 24 * SESSION_HOUR

/** Compact relative timestamp for session rows: "now", "1 min ago", "2 mins ago", "Yesterday", etc. */
export function formatSessionRelativeTime(timestamp: number, now: number = Date.now()): string {
  const elapsed = Math.max(0, now - timestamp)
  if (elapsed < SESSION_MINUTE) return 'now'
  if (elapsed < SESSION_HOUR) {
    const mins = Math.max(1, Math.round(elapsed / SESSION_MINUTE))
    return `${mins} ${mins === 1 ? 'min' : 'mins'} ago`
  }
  if (elapsed < SESSION_DAY) {
    const hrs = Math.max(1, Math.round(elapsed / SESSION_HOUR))
    return `${hrs} ${hrs === 1 ? 'hr' : 'hrs'} ago`
  }
  const days = Math.max(1, Math.round(elapsed / SESSION_DAY))
  if (days === 1) return 'Yesterday'
  if (days < 30) return `${days} days ago`
  if (days < 365) {
    const mos = Math.max(1, Math.round(days / 30))
    return `${mos} ${mos === 1 ? 'mo' : 'mos'} ago`
  }
  const yrs = Math.max(1, Math.round(days / 365))
  return `${yrs} ${yrs === 1 ? 'yr' : 'yrs'} ago`
}

/** Calendar bucket label for the right side of the session quick-switcher: "Today", "Yesterday", or short date. */
export function formatSessionDateBucket(timestamp: number, now: number = Date.now()): string {
  const startOfDay = (ms: number) => {
    const d = new Date(ms)
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  }
  const dayDiff = Math.round((startOfDay(now) - startOfDay(timestamp)) / SESSION_DAY)
  if (dayDiff <= 0) return 'Today'
  if (dayDiff === 1) return 'Yesterday'
  return new Date(timestamp).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

export type ChatSessionFilter = 'active' | 'all' | 'archived'

/** Filter session summaries by archive state and optional search query. */
export function filterChatSessions(
  sessions: readonly AgentSessionSummary[],
  options: { query?: string; filter?: ChatSessionFilter } = {},
): AgentSessionSummary[] {
  const filter = options.filter ?? 'active'
  const q = options.query?.trim().toLowerCase() ?? ''
  return sessions.filter((session) => {
    if (filter === 'active' && session.archived) return false
    if (filter === 'archived' && !session.archived) return false
    if (!q) return true
    const folder = sessionRelativeFolder(session)
    return (
      session.title.toLowerCase().includes(q) ||
      (session.model?.name.toLowerCase().includes(q) ?? false) ||
      (folder?.toLowerCase().includes(q) ?? false) ||
      (session.detached?.folder?.toLowerCase().includes(q) ?? false) ||
      (session.detached?.branch?.toLowerCase().includes(q) ?? false) ||
      (session.detached?.worktreeName?.toLowerCase().includes(q) ?? false)
    )
  })
}

/** How the user answers a tool call that waits: once, for every call of that tool this session, or not. */
export type AgentApproval = 'once' | 'always' | 'deny'

/** Whether agent chat is read-only, asks before commands and edits, or runs everything without asking. */
export type AgentAccessMode = 'readonly' | 'ask' | 'full'

export function validAgentAccess(value: unknown): AgentAccessMode {
  if (value === 'full' || value === 'readonly') return value
  return 'ask'
}

/** Tools that only look, and run without asking. Anything else is blocked in read-only mode and waits for the user in ask mode. */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set(['read', 'grep', 'find', 'ls', 'git'])

export function isReadOnlyTool(tool: string): boolean {
  return READ_ONLY_TOOLS.has(tool)
}

export function needsApproval(tool: string): boolean {
  return !READ_ONLY_TOOLS.has(tool)
}

/** Whether a tool call is blocked outright under the chosen access mode. */
export function isToolBlocked(tool: string, access: AgentAccessMode): boolean {
  return access === 'readonly' && !READ_ONLY_TOOLS.has(tool)
}

/** Whether a tool call must wait for the user under the chosen access mode. */
export function requiresApproval(tool: string, access: AgentAccessMode): boolean {
  return access === 'ask' && needsApproval(tool)
}

const MAX_OUTPUT_CHARS = 4_000
export const MAX_TOOL_INPUT_CHARS = 4_000
/** Documented per-field safety cap (256 KiB / 262,144 characters) for persisted bot tool raw arguments and full output. */
export const MAX_BOT_TOOL_DETAIL_CHARS = 262_144
/** Shared loading label used when fetching full persisted tool details (arguments and/or output) on demand. */
export const TOOL_DETAIL_LOADING_LABEL = 'Loading full tool details…'
/** Explicit note displayed and copied when inspecting legacy tool rows that did not capture canonical raw arguments. */
export const LEGACY_TOOL_ARGS_UNAVAILABLE_NOTE =
  'Raw tool arguments were not captured for this earlier tool call; showing the recorded summary/display input.'

export interface BoundedToolField {
  text: string
  totalChars: number
  truncated: boolean
}

/** Bound a persisted bot tool detail field (raw arguments or output) at the 262,144-character safety cap without silent loss. */
export function capToolDetailAtSafetyLimit(
  text: string,
  maxChars: number = MAX_BOT_TOOL_DETAIL_CHARS,
): BoundedToolField {
  const limit = Math.max(1, Math.floor(maxChars))
  if (text.length > limit) {
    return { text: text.slice(0, limit), totalChars: text.length, truncated: true }
  }
  return { text, totalChars: text.length, truncated: false }
}

/** Format an explicit safety-cap truncation notice showing displayed and total character counts. */
export function formatToolSafetyCapNotice(shownChars: number, totalChars: number): string {
  const shown = Math.max(0, Math.floor(shownChars)).toLocaleString('en-US')
  const total = Math.max(0, Math.floor(totalChars)).toLocaleString('en-US')
  return `Showing first ${shown} of ${total} characters — truncated at safety limit`
}

const ADMIN_SAFE_SECRET_PLACEHOLDER_RE =
  /^(?:[A-Za-z][A-Za-z0-9_-]{0,23}\s+)?\$\{secret:[A-Za-z][A-Za-z0-9_]*\}$/

const ADMIN_NON_SECRET_CONFIG_KEYS: ReadonlySet<string> = new Set([
  'command',
  'args',
  'cwd',
  'url',
  'enabled',
  'description',
  'timeout',
  'exposure',
  'toolExposure',
  'defaultForNewBots',
  'transport',
  'name',
  'clientId',
  'callbackPort',
  'callbackUrl',
  'clientName',
  'clientRegistration',
  'scopes',
  'maxTokens',
  'tokenLimit',
  'contextTokens',
  'authMode',
  'authType',
  'oauthEnabled',
  'usesOAuth',
  'hasOAuthCredentials',
])

const ADMIN_SENSITIVE_KEY_RE =
  /(?:^|[_-])(?:secret|token|password|passwd|passphrase|authorization|cookie|credential|credentials|bearer)$|(?:secret|token|password|passwd|passphrase|api[_-]?key|private[_-]?key|access[_-]?key|signing[_-]?key|encryption[_-]?key|auth[_-]?header|x-api-key|x-auth-token|set-cookie)/i

const ADMIN_OAUTH_SECRET_KEY_RE =
  /(?:secret|token|password|passwd|passphrase|private[_-]?key|credential|auth|cookie|key)/i

export const ADMIN_URL_KEY_RE = /^(?:url|callbackUrl|endpoint|baseUrl)$/i

/** True when a config/argument key name represents a sensitive credential/secret field. */
export function isSensitiveAdminKey(key: string, insideOAuth = false): boolean {
  if (!key || ADMIN_NON_SECRET_CONFIG_KEYS.has(key)) return false
  if (insideOAuth) return ADMIN_OAUTH_SECRET_KEY_RE.test(key)
  return ADMIN_SENSITIVE_KEY_RE.test(key)
}

const INLINE_SECRET_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  // PEM private key blocks
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED]'],
  // Authorization headers / Bearer / Basic tokens (excluding ${secret:...} placeholders)
  [/(\b(?:Authorization\s*:\s*)?(?:Bearer|Basic|Token)\s+)(?!\$\{secret:[A-Za-z][A-Za-z0-9_]*\})([A-Za-z0-9._~+/=-]{8,})/gi, '$1[REDACTED]'],
  // Common provider secret token prefixes
  [/\b(?:sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|ogk_[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{12,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|npm_[A-Za-z0-9]{16,}|pypi-[A-Za-z0-9_-]{20,})\b/g, '[REDACTED]'],
]

const SENSITIVE_QUERY_PARAM_RE = /(?:token|secret|key|password|passwd|auth|credential|sig|signature)/i

/** True when a tool name belongs to the privileged `admin_*` namespace. */
export function isAdminToolName(toolName: string): boolean {
  return typeof toolName === 'string' && toolName.trim().startsWith('admin_')
}

/**
 * True when a string in a sensitive MCP field (`env`, `headers`, `oauth.clientSecret`)
 * contains strictly a valid `${secret:NAME}` placeholder (optionally preceded by a single
 * auth scheme token like `Bearer ${secret:NAME}`). Rejects `!command` and raw literals.
 */
export function isSafeSecretPlaceholderValue(value: string): boolean {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (!trimmed || trimmed.startsWith('!')) return false
  return ADMIN_SAFE_SECRET_PLACEHOLDER_RE.test(trimmed)
}

/** Redact embedded URL credentials and sensitive query parameters while preserving `${secret:NAME}` placeholders. */
export function redactUrlSecrets(raw: string): string {
  // Always strip embedded userinfo in http(s)://user:pass@host
  let out = raw.replace(/\b(https?:\/\/)([^/\s@]+)@/gi, '$1[REDACTED]@')
  try {
    const parsed = new URL(out)
    let changed = false
    for (const [k, v] of parsed.searchParams.entries()) {
      if (SENSITIVE_QUERY_PARAM_RE.test(k) && !isSafeSecretPlaceholderValue(v)) {
        parsed.searchParams.set(k, '[REDACTED]')
        changed = true
      }
    }
    if (changed) {
      out = parsed.toString()
    }
  } catch {
    // Fallback regex redaction for partial/non-standard URL strings.
    out = out.replace(
      /([?&](?:[^=&\s]*(?:token|secret|key|password|passwd|auth|credential)[^=&\s]*)=)(?!\$\{secret:[A-Za-z][A-Za-z0-9_]*\})([^&\s#]+)/gi,
      '$1[REDACTED]',
    )
  }
  return out
}

/** Redact embedded credentials and secret query params in any HTTP(S) URLs embedded in free-form text. */
export function redactUrlsInFreeText(text: string): string {
  if (!text || !/https?:\/\//i.test(text)) return text
  return text.replace(/https?:\/\/[^\s"'`<>]+/gi, (match) => redactUrlSecrets(match))
}

/** Redact obvious raw secret literals and embedded URL credentials in free-form strings. */
export function redactInlineSecretLiterals(text: string): string {
  if (!text) return text
  let out = text.replace(/\b(https?:\/\/)([^/\s@]+)@/gi, '$1[REDACTED]@')
  for (const [pattern, replacement] of INLINE_SECRET_PATTERNS) {
    out = out.replace(pattern, replacement)
  }
  return out
}

function redactMapBlocksInRawJson(raw: string): string {
  const headerRe = /"(?:env|headers)"\s*:\s*\{/g
  let out = ''
  let cursor = 0
  let match: RegExpExecArray | null
  while ((match = headerRe.exec(raw)) !== null) {
    const blockStart = match.index + match[0].length
    if (blockStart < cursor) continue
    let depth = 1
    let inString = false
    let escaped = false
    let i = blockStart
    for (; i < raw.length && depth > 0; i++) {
      const ch = raw[i]
      if (inString) {
        if (escaped) {
          escaped = false
        } else if (ch === '\\') {
          escaped = true
        } else if (ch === '"') {
          inString = false
        }
      } else if (ch === '"') {
        inString = true
      } else if (ch === '{') {
        depth++
      } else if (ch === '}') {
        depth--
        if (depth === 0) break
      }
    }
    const blockEnd = depth === 0 ? i : raw.length
    const body = raw.slice(blockStart, blockEnd)
    const sanitizedBody = body.replace(
      /"((?:\\.|[^"\\])*)"\s*:\s*(?:"((?:\\.|[^"\\])*)"|"((?:\\.|[^"\\])*)$|(?!["{[])([^,\s}\]]+))/g,
      (full, key: string, quotedVal: string | undefined) => {
        if (quotedVal !== undefined && isSafeSecretPlaceholderValue(quotedVal)) {
          return full
        }
        return `"${key}": "[REDACTED]"`
      },
    )
    out += raw.slice(cursor, blockStart) + sanitizedBody
    cursor = blockEnd
    headerRe.lastIndex = blockEnd
  }
  return cursor === 0 ? raw : out + raw.slice(cursor)
}

/**
 * Redact raw secrets inside non-JSON or malformed JSON string arguments for `admin_*` tools
 * before canonical persistence, while preserving valid `${secret:NAME}` placeholders.
 */
function sanitizeRawAdminString(raw: string): string {
  if (!raw) return raw
  let out = redactMapBlocksInRawJson(raw)
  out = out.replace(
    /"((?:\\.|[^"\\])*)"\s*:\s*(?:"((?:\\.|[^"\\])*)"|"((?:\\.|[^"\\])*)$|(?!["{[])([^,\s}\]]+))/g,
    (full, key: string, quotedVal: string | undefined) => {
      if (ADMIN_URL_KEY_RE.test(key) && quotedVal !== undefined) {
        return `"${key}": "${redactUrlSecrets(quotedVal)}"`
      }
      if (!isSensitiveAdminKey(key, false)) return full
      if (quotedVal !== undefined && isSafeSecretPlaceholderValue(quotedVal)) {
        return full
      }
      return `"${key}": "[REDACTED]"`
    },
  )
  out = out.replace(
    /(?<!\$\{)(\b[A-Za-z][A-Za-z0-9_-]{1,40}\s*[:=]\s*)(?!\$\{secret:[A-Za-z][A-Za-z0-9_]*\}|(?:Bearer|Basic|Token)\s+\$\{secret:[A-Za-z][A-Za-z0-9_]*\})([^\s,;}"']+)/gi,
    (full, prefix: string, val: string) => {
      const keyMatch = /^([A-Za-z][A-Za-z0-9_-]*)/.exec(prefix)
      const key = keyMatch?.[1] ?? ''
      if (!key || !isSensitiveAdminKey(key, false)) return full
      if (isSafeSecretPlaceholderValue(val)) return full
      return `${prefix}[REDACTED]`
    },
  )
  out = redactUrlsInFreeText(out)
  out = redactInlineSecretLiterals(out)
  return out
}

function redactSensitiveStringMap(value: unknown, depth = 0): unknown {
  if (depth > 16) return '[REDACTED]'
  if (typeof value === 'string') {
    return isSafeSecretPlaceholderValue(value) ? value : '[REDACTED]'
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveStringMap(item, depth + 1))
  }
  if (!value || typeof value !== 'object') {
    return '[REDACTED]'
  }
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = redactSensitiveStringMap(v, depth + 1)
  }
  return out
}

function sanitizeAdminArgsValue(value: unknown, contextKey?: string, insideOAuth = false, depth = 0): unknown {
  if (depth > 16) return '[REDACTED]'
  if (value === null || value === undefined) return value
  if (typeof value === 'string') {
    if (depth === 0 && !contextKey) {
      return sanitizeRawAdminString(value)
    }
    if (contextKey && ADMIN_URL_KEY_RE.test(contextKey)) {
      return redactUrlSecrets(value)
    }
    if (contextKey && isSensitiveAdminKey(contextKey, insideOAuth)) {
      return isSafeSecretPlaceholderValue(value) ? value : '[REDACTED]'
    }
    return redactInlineSecretLiterals(redactUrlsInFreeText(value))
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeAdminArgsValue(item, undefined, insideOAuth, depth + 1))
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === 'env' || k === 'headers') {
        out[k] = v === undefined || v === null ? v : redactSensitiveStringMap(v)
        continue
      }
      if (k === 'oauth') {
        out[k] = v === undefined || v === null ? v : sanitizeAdminArgsValue(v, k, true, depth + 1)
        continue
      }
      if (isSensitiveAdminKey(k, insideOAuth)) {
        out[k] = v === undefined || v === null ? v : redactSensitiveStringMap(v)
        continue
      }
      out[k] = sanitizeAdminArgsValue(v, k, insideOAuth, depth + 1)
    }
    return out
  }
  return value
}

/** Sanitize tool arguments before canonical persistence (e.g. redact `update_bot.avatarImagePath` and raw secrets in `admin_*` tools). */
export function sanitizeToolArgsForPersistence(toolName: string, args: unknown): unknown {
  if (toolName === 'update_bot' && args && typeof args === 'object' && !Array.isArray(args)) {
    const rec = { ...(args as Record<string, unknown>) }
    if ('avatarImagePath' in rec) {
      rec.avatarImagePath = '(uploaded image)'
    }
    return rec
  }
  if (isAdminToolName(toolName)) {
    return sanitizeAdminArgsValue(args)
  }
  return args
}

function safePrettyJson(value: unknown): string {
  const seen = new WeakSet<object>()
  try {
    const serialized = JSON.stringify(
      value,
      (_key, val: unknown) => {
        if (typeof val === 'bigint') return val.toString()
        if (val && typeof val === 'object') {
          if (seen.has(val as object)) return '[Circular]'
          seen.add(val as object)
        }
        return val
      },
      2,
    )
    return serialized ?? String(value)
  } catch {
    return String(value)
  }
}

/**
 * Serialize canonical raw tool call arguments (pretty-printed JSON where structured)
 * independently of friendly `toolInput()` display strings, capped only by `MAX_BOT_TOOL_DETAIL_CHARS`.
 */
export function serializeToolRawArgs(
  toolName: string,
  args: unknown,
  maxChars: number = MAX_BOT_TOOL_DETAIL_CHARS,
): BoundedToolField | undefined {
  if (args === undefined) return undefined
  let serialized: string
  if (typeof args === 'string') {
    const trimmed = args.trim()
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        const parsed = JSON.parse(trimmed)
        serialized = safePrettyJson(sanitizeToolArgsForPersistence(toolName, parsed))
      } catch {
        const sanitized = sanitizeToolArgsForPersistence(toolName, args)
        serialized = typeof sanitized === 'string' ? sanitized : safePrettyJson(sanitized)
      }
    } else {
      const sanitized = sanitizeToolArgsForPersistence(toolName, args)
      serialized = typeof sanitized === 'string' ? sanitized : safePrettyJson(sanitized)
    }
  } else {
    serialized = safePrettyJson(sanitizeToolArgsForPersistence(toolName, args))
  }
  return capToolDetailAtSafetyLimit(serialized, maxChars)
}

/** Extract the complete text output of a tool result, bounded only by `MAX_BOT_TOOL_DETAIL_CHARS`. */
export function extractFullToolOutput(
  result: unknown,
  maxChars: number = MAX_BOT_TOOL_DETAIL_CHARS,
): BoundedToolField {
  const content = (result as { content?: unknown } | null)?.content
  const text = Array.isArray(content)
    ? content
        .filter((part): part is { type: 'text'; text: string } => (part as { type?: unknown })?.type === 'text')
        .map((part) => part.text)
        .join('\n')
    : typeof result === 'string'
      ? result
      : ''
  return capToolDetailAtSafetyLimit(text, maxChars)
}

function capToolText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n… (${text.length - max} more characters)` : text
}

/** Format a concise summary for `bot_search_history` tool chips and activity logs. */
export function formatBotSearchHistorySummary(args: unknown): string {
  const input = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
  const text = (key: string) => (typeof input[key] === 'string' ? (input[key] as string).trim() : '')
  const query = text('query')
  if (query) return query

  const parts: string[] = []
  const role = text('role')
  if (role) parts.push(`role=${role}`)
  const kind = text('kind')
  if (kind) parts.push(`kind=${kind}`)
  const toolName = text('toolName')
  if (toolName) parts.push(`tool=${toolName}`)

  const from = text('from')
  const to = text('to')
  if (from && to) parts.push(`${from}…${to}`)
  else if (from) parts.push(`from ${from}`)
  else if (to) parts.push(`to ${to}`)

  const parseBound = (val: unknown): number | undefined => {
    if (typeof val === 'number' && Number.isFinite(val)) return Math.floor(val)
    if (typeof val === 'string' && val.trim()) {
      const n = Number(val.trim())
      if (Number.isFinite(n)) return Math.floor(n)
    }
    return undefined
  }
  const afterId = parseBound(input.afterMessageId)
  if (afterId !== undefined) parts.push(`after #${afterId}`)
  const beforeId = parseBound(input.beforeMessageId)
  if (beforeId !== undefined) parts.push(`before #${beforeId}`)

  return parts.join(' ')
}

/** One line saying what a tool call does, from its arguments, e.g. `bash: git status`. */
export function toolSummary(tool: string, args: unknown): string {
  const sanitizedArgs = isAdminToolName(tool) ? sanitizeToolArgsForPersistence(tool, args) : args
  const input = (sanitizedArgs ?? {}) as Record<string, unknown>
  const text = (key: string) => (typeof input[key] === 'string' ? (input[key] as string) : '')
  const targetBotId = text('botId').trim()
  const withTargetBot = (base: string): string => {
    if (!targetBotId) return base
    return base ? `[${targetBotId}] ${base}` : `[${targetBotId}]`
  }
  switch (tool) {
    case 'bash':
    case 'powershell':
    case 'run_in_background':
      return text('command')
    case 'cancel_background':
    case 'get_job':
    case 'cancel_job':
    case 'retry_job':
      return text('jobId')
    case 'list_jobs': {
      const parts: string[] = []
      const search = text('search').trim()
      const createdByKind = text('createdByKind').trim()
      const createdByBotId = text('createdByBotId').trim()
      if (input.mineOnly === true) parts.push('mine')
      if (Array.isArray(input.states) && input.states.length > 0) {
        parts.push(input.states.filter((s): s is string => typeof s === 'string').join(','))
      }
      if (Array.isArray(input.kinds) && input.kinds.length > 0) {
        parts.push(input.kinds.filter((k): k is string => typeof k === 'string').join(','))
      }
      if (createdByKind) parts.push(`by:${createdByKind}`)
      if (createdByBotId) parts.push(`bot:${createdByBotId}`)
      if (input.includeInternal === true) parts.push('+internal')
      if (search) parts.push(`"${search}"`)
      return parts.join(' · ') || 'all'
    }
    case 'list_tasks': {
      const parts: string[] = []
      if (input.activeOnly === true) parts.push('active')
      if (Array.isArray(input.kinds) && input.kinds.length > 0) {
        parts.push(input.kinds.filter((k): k is string => typeof k === 'string').join(','))
      }
      if (Array.isArray(input.statuses) && input.statuses.length > 0) {
        parts.push(input.statuses.filter((s): s is string => typeof s === 'string').join(','))
      }
      return withTargetBot(parts.join(' · ') || 'all')
    }
    case 'get_task':
    case 'cancel_task':
      return withTargetBot(text('taskId'))
    case 'read':
      return formatCanonicalAntigravityToolSummary('read', input)
    case 'write':
    case 'edit':
      return text('path') || text('file_path')
    case 'grep':
      return [text('pattern'), text('path')].filter(Boolean).join(' in ')
    case 'find':
      return [text('pattern'), text('path')].filter(Boolean).join(' in ')
    case 'ls':
      return text('path') || '.'
    case 'git':
      return Array.isArray(input.args)
        ? input.args.filter((item): item is string => typeof item === 'string').join(' ')
        : ''
    case 'bot_search_history':
      return formatBotSearchHistorySummary(args)
    case 'bot_read_message':
      return input.messageId !== undefined ? `#${String(input.messageId)}` : ''
    case 'bot_read_attachment':
      return withTargetBot(text('attachmentId'))
    case 'bot_attachment_add':
      return withTargetBot(text('name') || text('path'))
    case 'bot_attach_files': {
      const list = Array.isArray(input.attachments) ? input.attachments : []
      if (list.length === 0) return withTargetBot('')
      const names = list
        .map((entry) => {
          if (!entry || typeof entry !== 'object') return ''
          const rec = entry as Record<string, unknown>
          const n = typeof rec.name === 'string' ? rec.name.trim() : ''
          if (n) return n
          const p = typeof rec.path === 'string' ? rec.path.trim() : ''
          if (p) return p.split(/[\\/]/).pop() || p
          const id = typeof rec.attachmentId === 'string' ? rec.attachmentId.trim() : ''
          return id ? id.slice(0, 8) : ''
        })
        .filter(Boolean)
      if (list.length === 1) return withTargetBot(names[0] ?? '1 file')
      const preview = names.slice(0, 3).join(', ')
      const suffix = names.length > 3 ? `, +${names.length - 3} more` : ''
      return withTargetBot(preview ? `${list.length} files (${preview}${suffix})` : `${list.length} files`)
    }
    case 'bot_attachment_delete':
      return withTargetBot(text('attachmentId'))
    case 'add_rule': {
      const content = text('content').replace(/\s+/g, ' ').trim()
      const base = content.length > 120 ? `${content.slice(0, 119).trimEnd()}…` : content
      return withTargetBot(base)
    }
    case 'list_rules':
      return withTargetBot(text('query') || 'recent')
    case 'update_rule': {
      const id =
        input.id !== undefined && input.id !== null && String(input.id).trim() !== ''
          ? `#${String(input.id).trim()}`
          : ''
      const content = text('content').replace(/\s+/g, ' ').trim()
      const combined = id && content ? `${id}: ${content}` : id || content
      const base = combined.length > 120 ? `${combined.slice(0, 119).trimEnd()}…` : combined
      return withTargetBot(base)
    }
    case 'remove_rule':
      return withTargetBot(input.id !== undefined ? `#${String(input.id)}` : '')
    case 'list_skills':
      return withTargetBot(text('query') || 'recent')
    case 'get_skill':
      return withTargetBot(text('name') || (input.id !== undefined ? `#${String(input.id)}` : ''))
    case 'add_skill': {
      const name = text('name')
      const description = text('description').replace(/\s+/g, ' ').trim()
      const addCount = Array.isArray(input.attachmentIds) ? input.attachmentIds.length : 0
      const removeCount = Array.isArray(input.removeAttachmentIds) ? input.removeAttachmentIds.length : 0
      const attNotes: string[] = []
      if (addCount > 0) attNotes.push(`+${addCount} ${addCount === 1 ? 'attachment' : 'attachments'}`)
      if (removeCount > 0) attNotes.push(`-${removeCount} ${removeCount === 1 ? 'attachment' : 'attachments'}`)
      const attSuffix = attNotes.length > 0 ? ` (${attNotes.join(', ')})` : ''
      const combined = (name && description ? `${name}: ${description}` : name || description) + attSuffix
      const base = combined.length > 120 ? `${combined.slice(0, 119).trimEnd()}…` : combined
      return withTargetBot(base)
    }
    case 'remove_skill':
      return withTargetBot(text('name') || (input.id !== undefined ? `#${String(input.id)}` : ''))
    case 'amend_skill': {
      const target = text('name') || (input.id !== undefined ? String(input.id) : '')
      const summary = text('summary').replace(/\s+/g, ' ').trim()
      const combined = target && summary ? `${target}: ${summary}` : target || summary
      const base = combined.length > 120 ? `${combined.slice(0, 119).trimEnd()}…` : combined
      return withTargetBot(base)
    }
    case 'remove_skill_amendment':
      return withTargetBot(text('name') || (input.id !== undefined ? String(input.id) : ''))
    case 'list_skill_amendments':
      return withTargetBot('all')
    case 'save_memory': {
      const title = text('name') || text('title') || (input.id !== undefined ? `#${String(input.id)}` : '')
      const summary = text('summary').replace(/\s+/g, ' ').trim()
      const tagCount = Array.isArray(input.tags) ? input.tags.length : 0
      const tagSuffix = tagCount > 0 ? ` (${tagCount} ${tagCount === 1 ? 'tag' : 'tags'})` : ''
      const combined = (title && summary ? `${title}: ${summary}` : title || summary) + tagSuffix
      const base = combined.length > 120 ? `${combined.slice(0, 119).trimEnd()}…` : combined
      return withTargetBot(base)
    }
    case 'list_memories': {
      const query = text('query')
      const singleTag = text('tag')
      const multiTags = Array.isArray(input.tags)
        ? input.tags.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
        : []
      const allTags = [
        ...(singleTag ? [singleTag] : []),
        ...multiTags,
      ].map((t) => (t.startsWith('#') ? t : `#${t}`))
      const parts = [query, allTags.length > 0 ? allTags.join(' ') : ''].filter(Boolean)
      return withTargetBot(parts.join(' · ') || 'recent')
    }
    case 'get_memory':
      return withTargetBot(text('name') || text('title') || (input.id !== undefined ? `#${String(input.id)}` : ''))
    case 'remove_memory':
      return withTargetBot(text('name') || text('title') || (input.id !== undefined ? `#${String(input.id)}` : ''))
    case 'list_memory_tags':
      return withTargetBot('tags')
    case 'manage_memory_tags': {
      const action = text('action')
      const tag = text('tag')
      const newName = text('newName')
      const memRef =
        text('memoryName') ||
        (input.memoryId !== undefined && input.memoryId !== null ? `#${String(input.memoryId)}` : '')
      const tagLabel = tag ? (tag.startsWith('#') ? tag : `#${tag}`) : ''
      const parts: string[] = []
      if (action) parts.push(action)
      if (tagLabel) parts.push(tagLabel)
      if (action === 'rename' && newName) parts.push(`→ ${newName.startsWith('#') ? newName : `#${newName}`}`)
      if ((action === 'add' || action === 'remove') && memRef) parts.push(`(${memRef})`)
      return withTargetBot(parts.join(' '))
    }
    case 'run_skill_script': {
      const skill =
        typeof input.skill === 'number' && Number.isFinite(input.skill)
          ? `#${Math.floor(input.skill)}`
          : text('skill').trim()
      const script = text('script').trim()
      return [skill, script].filter(Boolean).join(' · ')
    }
    case 'message_bot': {
      const target = text('botId')
      const body = text('text').replace(/\s+/g, ' ').trim()
      const atts = Array.isArray(input.attachments) ? input.attachments.length : 0
      const attSuffix = atts > 0 ? ` (+${atts} ${atts === 1 ? 'attachment' : 'attachments'})` : ''
      const quotedId =
        typeof input.quotedMessageId === 'number' &&
        Number.isSafeInteger(input.quotedMessageId) &&
        input.quotedMessageId > 0
          ? input.quotedMessageId
          : null
      const quoteSuffix = quotedId !== null ? ` (quoting #${quotedId})` : ''
      const snippet = body.length > 100 ? `${body.slice(0, 99).trimEnd()}…` : body
      if (target && snippet) return `to ${target}: ${snippet}${attSuffix}${quoteSuffix}`
      if (target && (attSuffix || quoteSuffix)) return `to ${target}${attSuffix}${quoteSuffix}`
      return target ? `to ${target}` : `${snippet}${attSuffix}${quoteSuffix}`.trim()
    }
    case 'respond_to_message': {
      if (input.noResponse === true) return 'no response'
      const body = text('text').replace(/\s+/g, ' ').trim()
      const atts = Array.isArray(input.attachments) ? input.attachments.length : 0
      const attSuffix = atts > 0 ? ` (+${atts} ${atts === 1 ? 'attachment' : 'attachments'})` : ''
      const quotedId =
        typeof input.quotedMessageId === 'number' &&
        Number.isSafeInteger(input.quotedMessageId) &&
        input.quotedMessageId > 0
          ? input.quotedMessageId
          : null
      const quoteSuffix = quotedId !== null ? ` (quoting #${quotedId})` : ''
      const snippet = body.length > 100 ? `${body.slice(0, 99).trimEnd()}…` : body
      return `${snippet}${attSuffix}${quoteSuffix}`.trim() || 'reply'
    }
    case 'post_team_message':
    case 'post_channel_message': {
      const replySeq =
        typeof input.replyToSeq === 'number' && Number.isSafeInteger(input.replyToSeq) && input.replyToSeq > 0
          ? input.replyToSeq
          : null
      const replyPrefix = replySeq !== null ? `reply #${replySeq}: ` : ''
      const body = text('text').replace(/\s+/g, ' ').trim()
      const atts = Array.isArray(input.attachments) ? input.attachments.length : 0
      const attSuffix = atts > 0 ? ` (+${atts} ${atts === 1 ? 'attachment' : 'attachments'})` : ''
      const snippet = body.length > 100 ? `${body.slice(0, 99).trimEnd()}…` : body
      if (snippet) return `${replyPrefix}${snippet}${attSuffix}`.trim()
      if (replySeq !== null && attSuffix) return `reply #${replySeq}${attSuffix}`
      if (replySeq !== null) return `reply #${replySeq}`
      return attSuffix.trim() || 'team post'
    }
    case 'respond_to_team_message':
    case 'respond_to_channel_message': {
      if (input.noResponse === true) return 'no response'
      const body = text('text').replace(/\s+/g, ' ').trim()
      const atts = Array.isArray(input.attachments) ? input.attachments.length : 0
      const attSuffix = atts > 0 ? ` (+${atts} ${atts === 1 ? 'attachment' : 'attachments'})` : ''
      const snippet = body.length > 100 ? `${body.slice(0, 99).trimEnd()}…` : body
      return `${snippet}${attSuffix}`.trim() || 'team reply'
    }
    case 'read_team':
    case 'read_channel': {
      const limit = typeof input.limit === 'number' && Number.isFinite(input.limit) ? Math.floor(input.limit) : null
      return limit ? `limit ${limit}` : 'catch up'
    }
    case 'get_team_event':
    case 'get_channel_event': {
      const seq = typeof input.seq === 'number' && Number.isSafeInteger(input.seq) && input.seq > 0 ? input.seq : null
      const offset = typeof input.offset === 'number' && Number.isFinite(input.offset) && input.offset > 0 ? Math.floor(input.offset) : 0
      if (seq !== null) return offset > 0 ? `#${seq} (offset ${offset})` : `#${seq}`
      return 'event'
    }
    case 'search_team':
    case 'search_channel': {
      const q = text('query').replace(/\s+/g, ' ').trim()
      const parts: string[] = []
      if (q) parts.push(`"${q.length > 60 ? `${q.slice(0, 59).trimEnd()}…` : q}"`)
      const actor = text('actor').trim()
      if (actor) parts.push(`actor:${actor}`)
      const mention = text('mention').trim()
      if (mention) parts.push(`mention:${mention}`)
      if (typeof input.replyToSeq === 'number' && Number.isSafeInteger(input.replyToSeq) && input.replyToSeq > 0) {
        parts.push(`replyTo:#${input.replyToSeq}`)
      }
      return parts.join(' ') || 'search'
    }
    case 'notify_user': {
      const title = text('title').replace(/\s+/g, ' ').trim()
      const message = text('message').replace(/\s+/g, ' ').trim()
      const combined = title && message ? `${title}: ${message}` : title || message
      const base = combined.length > 100 ? `${combined.slice(0, 99).trimEnd()}…` : combined
      return input.push === false && base ? `${base} (quiet)` : base
    }
    case 'list_bot_templates':
      return 'assigned'
    case 'create_bot': {
      const name = text('name').trim()
      const tpl = text('template').trim()
      return tpl ? (name ? `${name} (${tpl})` : tpl) : name
    }
    case 'update_bot': {
      // Never include avatarImagePath, raw bytes, or base64 in summaries (FR-4).
      const fields: string[] = []
      if (input.name !== undefined) {
        const nameVal = text('name').trim()
        fields.push(nameVal ? `name="${nameVal}"` : 'name')
      }
      if (input.about !== undefined) fields.push('about')
      if (input.instructions !== undefined) fields.push('instructions')
      if (input.avatarEmoji !== undefined) {
        const emojiVal = text('avatarEmoji').trim()
        fields.push(emojiVal ? `avatarEmoji=${emojiVal}` : 'avatarEmoji')
      }
      if (input.avatarColor !== undefined) {
        const colorVal = text('avatarColor').trim()
        fields.push(colorVal ? `avatarColor=${colorVal}` : 'avatarColor')
      }
      if (input.avatarKind !== undefined) {
        const kindVal = text('avatarKind').trim()
        fields.push(kindVal ? `avatarKind=${kindVal}` : 'avatarKind')
      }
      if (input.avatarImagePath !== undefined) fields.push('avatarImage')
      if (input.removeAvatarImage === true) fields.push('removeAvatarImage')
      if (input.model !== undefined) {
        if (input.model === null || input.model === '') {
          fields.push('model=default')
        } else if (typeof input.model === 'string') {
          fields.push(`model=${input.model.trim()}`)
        } else if (typeof input.model === 'object') {
          const m = input.model as { provider?: unknown; id?: unknown }
          const label = [typeof m.provider === 'string' ? m.provider.trim() : '', typeof m.id === 'string' ? m.id.trim() : '']
            .filter(Boolean)
            .join('/')
          fields.push(label ? `model=${label}` : 'model')
        }
      }
      if (input.reasoningEffort !== undefined) {
        const eff = typeof input.reasoningEffort === 'string' ? input.reasoningEffort.trim() : ''
        fields.push(`reasoningEffort=${eff || 'default'}`)
      }
      if (input.cliModel !== undefined) {
        const cm = typeof input.cliModel === 'string' ? input.cliModel.trim() : ''
        fields.push(`cliModel=${cm || 'default'}`)
      }
      if (input.cliReasoningEffort !== undefined) {
        const ce = typeof input.cliReasoningEffort === 'string' ? input.cliReasoningEffort.trim() : ''
        fields.push(`cliReasoningEffort=${ce || 'default'}`)
      }
      if (input.mcpServers !== undefined) {
        fields.push(Array.isArray(input.mcpServers) ? `mcpServers(${input.mcpServers.length})` : 'mcpServers')
      }
      const fieldSummary = fields.join(', ')
      return withTargetBot(fieldSummary)
    }
    case 'bot_status':
    case 'get_bot':
    case 'stop_bot':
      return text('botId').trim()
    case 'list_bots': {
      const scope = text('scope')
      const scopeLabel =
        scope === 'team' || scope === 'channel'
          ? 'team'
          : scope === 'peers'
            ? 'peers'
            : scope === 'all'
              ? 'all'
              : scope === 'descendants'
                ? 'all descendants'
                : scope === 'children'
                  ? 'children'
                  : input.includeDescendants
                    ? 'all descendants'
                    : 'team'
      const parts = [scopeLabel]
      const section = text('section').trim()
      const search = text('search').trim().replace(/\s+/g, ' ')
      if (section) parts.push(`section: ${section}`)
      if (search) parts.push(`"${search}"`)
      return parts.join(' · ')
    }
    case 'list_cli_agent_templates':
      return 'assigned'
    case 'list_cli_agents': {
      const parts: string[] = []
      const repo = text('repoPath').trim()
      const status = text('status').trim()
      const search = text('search').trim()
      if (repo) parts.push(repo.split(/[\\/]/).pop() || repo)
      if (status) parts.push(status)
      if (input.liveOnly === true) parts.push('live')
      if (search) parts.push(`"${search}"`)
      return parts.join(' · ') || 'all'
    }
    case 'get_cli_agent':
      return text('cliAgentId').trim()
    case 'stop_cli_agent': {
      const id = text('cliAgentId').trim()
      const flags: string[] = []
      if (input.removeWorktree === true) {
        flags.push('removeWorktree')
        flags.push(input.deleteBranch === false ? 'keepBranch' : 'deleteBranch')
        if (input.force === true) flags.push('force')
      }
      return [id, flags.length > 0 ? `(${flags.join(', ')})` : ''].filter(Boolean).join(' ')
    }
    case 'read_cli_agent_messages': {
      const id = text('cliAgentId').trim()
      const limit = typeof input.limit === 'number' ? `limit ${input.limit}` : ''
      return [id, limit].filter(Boolean).join(' · ')
    }
    case 'wait_cli_agent': {
      const id = text('cliAgentId').trim()
      const until = text('until').trim()
      const timeout = typeof input.timeoutSeconds === 'number' ? `${input.timeoutSeconds}s` : ''
      return [id, until, timeout].filter(Boolean).join(' · ')
    }
    case 'watch_cli_agent': {
      const id = text('cliAgentId').trim()
      const until = text('until').trim() || 'attention'
      const timeout = typeof input.timeoutSeconds === 'number' ? `${input.timeoutSeconds}s` : ''
      return [id, until, timeout].filter(Boolean).join(' · ')
    }
    case 'list_cli_agent_watches': {
      const id = text('cliAgentId').trim()
      const parts: string[] = []
      if (id) parts.push(id)
      if (input.includeExpired === true) parts.push('includeExpired')
      return parts.join(' · ') || 'active'
    }
    case 'cancel_cli_agent_watch':
      return text('watchId').trim()
    case 'start_cli_agent': {
      const targetRef = text('template').trim() || text('agent').trim()
      const repo = text('repoPath').trim()
      const repoLabel = repo ? repo.split(/[\\/]/).pop() || repo : ''
      const target = text('newBranch').trim() || (text('worktreePath').trim() ? text('worktreePath').trim().split(/[\\/]/).pop() || '' : '')
      const sessionName = normalizeSessionName(text('sessionName'))
      const task = (text('task') || text('prompt')).replace(/\s+/g, ' ').trim()
      const snippet = task.length > 80 ? `${task.slice(0, 79).trimEnd()}…` : task
      return [targetRef, repoLabel, target, sessionName, snippet].filter(Boolean).join(' · ')
    }
    case 'send_cli_agent_message': {
      const id = text('cliAgentId').trim()
      const body = text('text').replace(/\s+/g, ' ').trim()
      const snippet = body.length > 100 ? `${body.slice(0, 99).trimEnd()}…` : body
      return id && snippet ? `${id}: ${snippet}` : id || snippet
    }
    case 'resume_cli_agent': {
      const id = text('cliAgentId').trim()
      const msg = text('message').replace(/\s+/g, ' ').trim()
      const snippet = msg.length > 80 ? `${msg.slice(0, 79).trimEnd()}…` : msg
      return id && snippet ? `${id}: ${snippet}` : id
    }
    case 'remove_cli_worktree': {
      const wt = text('worktreePath').trim()
      const label = wt ? wt.split(/[\\/]/).pop() || wt : ''
      const flags: string[] = []
      if (input.deleteBranch === true) flags.push('deleteBranch')
      if (input.force === true) flags.push('force')
      return [label, flags.length > 0 ? `(${flags.join(', ')})` : ''].filter(Boolean).join(' ')
    }
    case 'transition_issue': {
      const rawIssue = input.issue
      const issueStr =
        typeof rawIssue === 'number' && Number.isInteger(rawIssue) && rawIssue > 0
          ? String(rawIssue)
          : typeof rawIssue === 'string'
            ? rawIssue.trim()
            : ''
      const provider = text('provider').trim().toLowerCase()
      const ref = !issueStr
        ? ''
        : /^[A-Z][A-Z0-9_]+-\d+$/i.test(issueStr)
          ? issueStr.toUpperCase()
          : provider === 'jira'
            ? issueStr
            : /^#?\d+$/.test(issueStr)
              ? `#${issueStr.replace(/^#/, '')}`
              : issueStr
      const targetState = text('state').trim()
      return [ref, targetState ? `state=${targetState}` : ''].filter(Boolean).join(' ')
    }
    case 'delete_issue': {
      const rawIssue = input.issue
      const issueStr =
        typeof rawIssue === 'number' && Number.isInteger(rawIssue) && rawIssue > 0
          ? String(rawIssue)
          : typeof rawIssue === 'string'
            ? rawIssue.trim()
            : ''
      const provider = text('provider').trim().toLowerCase()
      const ref =
        !issueStr
          ? ''
          : provider === 'jira'
            ? issueStr
            : /^\d+$/.test(issueStr)
              ? `#${issueStr}`
              : issueStr
      const extras: string[] = []
      if (provider) extras.push(provider)
      if (input.deleteSubtasks === true) extras.push('deleteSubtasks')
      return [ref, extras.length > 0 ? `(${extras.join(', ')})` : ''].filter(Boolean).join(' ')
    }
    case 'create_routine': {
      const name = text('name').trim()
      const sched = input.schedule && typeof input.schedule === 'object' ? (input.schedule as Record<string, unknown>) : null
      const schedDesc =
        sched?.kind === 'once' && typeof sched.at === 'string'
          ? `once @ ${sched.at.trim()}`
          : sched?.kind === 'cron' && typeof sched.expression === 'string'
            ? `cron ${sched.expression.trim()}`
            : sched?.kind === 'manual'
              ? 'manual'
              : ''
      return withTargetBot([name, schedDesc].filter(Boolean).join(' · '))
    }
    case 'list_routines':
      return withTargetBot('')
    case 'get_routine':
    case 'delete_routine':
    case 'run_routine_now':
      return withTargetBot(text('routineId').trim())
    case 'update_routine': {
      const id = text('routineId').trim()
      const parts: string[] = []
      if (id) parts.push(id)
      const name = text('name').trim()
      if (name) parts.push(name)
      const sched = input.schedule && typeof input.schedule === 'object' ? (input.schedule as Record<string, unknown>) : null
      if (sched?.kind === 'once' && typeof sched.at === 'string') parts.push(`once @ ${sched.at.trim()}`)
      else if (sched?.kind === 'cron' && typeof sched.expression === 'string') parts.push(`cron ${sched.expression.trim()}`)
      else if (sched?.kind === 'manual') parts.push('manual')
      return withTargetBot(parts.join(' · '))
    }
    case 'set_routine_enabled': {
      const id = text('routineId').trim()
      const state = typeof input.enabled === 'boolean' ? (input.enabled ? 'enable' : 'disable') : ''
      return withTargetBot([id, state].filter(Boolean).join(' · '))
    }
    case 'complete_routine': {
      const id = text('routineId').trim()
      const outcome = text('outcome').trim()
      const detail = (text('summary') || text('error')).replace(/\s+/g, ' ').trim()
      const snippet = detail.length > 80 ? `${detail.slice(0, 79).trimEnd()}…` : detail
      return [id, outcome, snippet].filter(Boolean).join(' · ')
    }
    case 'list_workflows': {
      const parts: string[] = []
      const q = text('query').trim()
      if (q) parts.push(`"${q}"`)
      if (input.mineOnly === true) parts.push('mine')
      if (typeof input.enabled === 'boolean') parts.push(input.enabled ? 'enabled' : 'draft')
      return withTargetBot(parts.join(' '))
    }
    case 'get_workflow':
    case 'delete_workflow':
      return withTargetBot(text('id').trim())
    case 'create_workflow':
      return withTargetBot(text('name').trim())
    case 'update_workflow':
      return withTargetBot(text('name').trim() || text('id').trim())
    case 'run_workflow':
      return withTargetBot(text('workflowId').trim())
    case 'list_durable_workflow_runs':
      return withTargetBot([text('workflowId').trim(), text('status').trim()].filter(Boolean).join(' '))
    case 'get_workflow_run':
    case 'wait_for_workflow_run':
    case 'cancel_workflow_run':
      return withTargetBot(text('runId').trim())
    case 'list_workflow_actions':
      return withTargetBot([text('placement').trim(), text('workflowId').trim()].filter(Boolean).join(' '))
    case 'create_workflow_action':
      return withTargetBot(text('name').trim())
    default: {
      const json = JSON.stringify(input)
      return json === '{}' ? '' : json.slice(0, 200)
    }
  }
}

/**
 * Full formatted call text for tools whose concise single-line `summary`
 * truncates or omits arguments. Returns `undefined` when `summary` already
 * contains the complete call text.
 */
export function toolInput(tool: string, args: unknown, summary?: string): string | undefined {
  const sanitizedArgs = isAdminToolName(tool) ? sanitizeToolArgsForPersistence(tool, args) : args
  const input = (sanitizedArgs ?? {}) as Record<string, unknown>
  const text = (key: string) => (typeof input[key] === 'string' ? (input[key] as string) : '')
  switch (tool) {
    case 'bash':
    case 'powershell':
    case 'git':
    case 'read':
    case 'write':
    case 'edit':
    case 'grep':
    case 'find':
    case 'ls':
    case 'bot_search_history':
    case 'bot_read_message':
    case 'bot_read_attachment':
    case 'bot_attachment_delete':
    case 'list_rules':
    case 'remove_rule':
    case 'list_skills':
    case 'get_skill':
    case 'remove_skill':
    case 'remove_skill_amendment':
    case 'list_skill_amendments':
    case 'list_memories':
    case 'get_memory':
    case 'remove_memory':
    case 'list_memory_tags':
    case 'manage_memory_tags':
    case 'run_skill_script':
    case 'bot_status':
    case 'get_bot':
    case 'stop_bot':
    case 'list_bots':
      return undefined
    case 'list_cli_agents':
    case 'get_cli_agent':
    case 'read_cli_agent_messages':
    case 'wait_cli_agent':
    case 'watch_cli_agent':
    case 'list_cli_agent_watches':
    case 'cancel_cli_agent_watch':
    case 'stop_cli_agent':
    case 'remove_cli_worktree':
    case 'list_jobs':
    case 'get_job':
    case 'cancel_job':
    case 'retry_job':
    case 'list_tasks':
    case 'get_task':
    case 'cancel_task':
      return undefined
    case 'start_cli_agent': {
      const task = (text('task') || text('prompt')).trim()
      if (!task) return undefined
      const head = [text('agent').trim(), text('repoPath').trim(), text('newBranch').trim() || text('worktreePath').trim()].filter(Boolean).join(' · ')
      const full = head ? `${head}\n\n${task}` : task
      return full !== summary ? capToolText(full, MAX_TOOL_INPUT_CHARS) : undefined
    }
    case 'send_cli_agent_message': {
      const id = text('cliAgentId').trim()
      const body = text('text').trim()
      const full = id && body ? (body.includes('\n') ? `${id}:\n${body}` : `${id}: ${body}`) : body || id
      return full && full !== summary ? capToolText(full, MAX_TOOL_INPUT_CHARS) : undefined
    }
    case 'resume_cli_agent': {
      const id = text('cliAgentId').trim()
      const body = text('message').trim()
      if (!body) return undefined
      const full = id ? `${id}:\n${body}` : body
      return full !== summary ? capToolText(full, MAX_TOOL_INPUT_CHARS) : undefined
    }
    case 'run_in_background': {
      const command = text('command').trim()
      const cwd = text('cwd').trim()
      const timeoutMs = typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) ? Math.floor(input.timeoutMs) : undefined
      const meta: string[] = []
      if (cwd) meta.push(`cwd: ${cwd}`)
      if (timeoutMs !== undefined) meta.push(`timeoutMs: ${timeoutMs}`)
      if (meta.length === 0) return undefined
      const full = command ? `${command}\n\n${meta.join('\n')}` : meta.join('\n')
      return full !== summary ? capToolText(full, MAX_TOOL_INPUT_CHARS) : undefined
    }
    case 'run_in_background': {
      const command = text('command').trim()
      const cwd = text('cwd').trim()
      const timeoutMs = typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) ? Math.floor(input.timeoutMs) : undefined
      const meta: string[] = []
      if (cwd) meta.push(`cwd: ${cwd}`)
      if (timeoutMs !== undefined) meta.push(`timeoutMs: ${timeoutMs}`)
      if (meta.length === 0) return undefined
      const full = command ? `${command}\n\n${meta.join('\n')}` : meta.join('\n')
      return full !== summary ? capToolText(full, MAX_TOOL_INPUT_CHARS) : undefined
    }
    case 'add_rule': {
      const content = text('content').trim()
      return content && content !== summary ? capToolText(content, MAX_TOOL_INPUT_CHARS) : undefined
    }
    case 'update_rule': {
      const id =
        input.id !== undefined && input.id !== null && String(input.id).trim() !== ''
          ? `#${String(input.id).trim()}`
          : ''
      const content = text('content').trim()
      if (!content) return undefined
      const full = id ? (content.includes('\n') ? `${id}:\n${content}` : `${id}: ${content}`) : content
      return full !== summary ? capToolText(full, MAX_TOOL_INPUT_CHARS) : undefined
    }
    case 'add_skill': {
      const name = text('name').trim()
      const description = text('description').trim()
      const content = text('content').trim()
      const parts = [
        ...(name ? [`name: ${name}`] : []),
        ...(description ? [`description: ${description}`] : []),
        ...(content ? [content] : []),
      ]
      const full = parts.join('\n\n')
      return full && full !== summary ? capToolText(full, MAX_TOOL_INPUT_CHARS) : undefined
    }
    case 'amend_skill': {
      const target = (text('name') || (input.id !== undefined ? String(input.id) : '')).trim()
      const summaryText = text('summary').trim()
      const content = text('content').trim()
      const parts = [
        ...(target ? [`skill: ${target}`] : []),
        ...(summaryText ? [`summary: ${summaryText}`] : []),
        ...(content ? [content] : []),
      ]
      const full = parts.join('\n\n')
      return full && full !== summary ? capToolText(full, MAX_TOOL_INPUT_CHARS) : undefined
    }
    case 'save_memory': {
      const title = (text('name') || text('title')).trim()
      const summaryText = text('summary').trim()
      const tags = Array.isArray(input.tags)
        ? input.tags
            .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
            .map((t) => (t.startsWith('#') ? t : `#${t}`))
        : []
      const content = text('content').trim()
      const parts = [
        ...(title ? [`title: ${title}`] : []),
        ...(summaryText ? [`summary: ${summaryText}`] : []),
        ...(tags.length > 0 ? [`tags: ${tags.join(', ')}`] : []),
        ...(content ? [content] : []),
      ]
      const full = parts.join('\n\n')
      return full && full !== summary ? capToolText(full, MAX_TOOL_INPUT_CHARS) : undefined
    }
    case 'message_bot':
    case 'post_team_message':
    case 'post_channel_message': {
      const target = tool === 'message_bot' ? text('botId').trim() : ''
      const replySeq =
        (tool === 'post_team_message' || tool === 'post_channel_message') &&
        typeof input.replyToSeq === 'number' &&
        Number.isSafeInteger(input.replyToSeq) &&
        input.replyToSeq > 0
          ? input.replyToSeq
          : null
      const body = text('text').trim()
      const atts = Array.isArray(input.attachments) ? input.attachments : []
      const attLines = atts
        .map((entry) => {
          if (!entry || typeof entry !== 'object') return ''
          const rec = entry as Record<string, unknown>
          const label =
            (typeof rec.name === 'string' && rec.name.trim()) ||
            (typeof rec.path === 'string' && rec.path.trim()) ||
            (typeof rec.attachmentId === 'string' && rec.attachmentId.trim()) ||
            ''
          if (!label) return ''
          return rec.store === false ? `- ${label} (path-only)` : `- ${label}`
        })
        .filter(Boolean)
      const prefix = target ? `to ${target}` : replySeq !== null ? `reply #${replySeq}` : ''
      const head =
        prefix && body
          ? body.includes('\n')
            ? `${prefix}:\n${body}`
            : `${prefix}: ${body}`
          : prefix || body
      const full = attLines.length > 0 ? [head, `Attachments:\n${attLines.join('\n')}`].filter(Boolean).join('\n\n') : head
      return full && full !== summary ? capToolText(full, MAX_TOOL_INPUT_CHARS) : undefined
    }
    case 'respond_to_message':
    case 'respond_to_team_message':
    case 'respond_to_channel_message': {
      if (input.noResponse === true) return undefined
      const body = text('text').trim()
      const atts = Array.isArray(input.attachments) ? input.attachments : []
      const attLines = atts
        .map((entry) => {
          if (!entry || typeof entry !== 'object') return ''
          const rec = entry as Record<string, unknown>
          const label =
            (typeof rec.name === 'string' && rec.name.trim()) ||
            (typeof rec.path === 'string' && rec.path.trim()) ||
            (typeof rec.attachmentId === 'string' && rec.attachmentId.trim()) ||
            ''
          if (!label) return ''
          return rec.store === false ? `- ${label} (path-only)` : `- ${label}`
        })
        .filter(Boolean)
      const full = attLines.length > 0 ? [body, `Attachments:\n${attLines.join('\n')}`].filter(Boolean).join('\n\n') : body
      return full && full !== summary ? capToolText(full, MAX_TOOL_INPUT_CHARS) : undefined
    }
    case 'notify_user': {
      const title = text('title').trim()
      const message = text('message').trim()
      const full = title && message ? `${title}\n\n${message}` : title || message
      return full && full !== summary ? capToolText(full, MAX_TOOL_INPUT_CHARS) : undefined
    }
    case 'comment_on_issue': {
      const issue = input.issue !== undefined ? String(input.issue) : ''
      const body = text('body').trim()
      const full =
        issue && body
          ? body.includes('\n')
            ? `${issue}:\n${body}`
            : `${issue}: ${body}`
          : body || issue
      return full && full !== summary ? capToolText(full, MAX_TOOL_INPUT_CHARS) : undefined
    }
    case 'create_issue': {
      const title = text('title').trim()
      const body = text('body').trim()
      if (!body) return undefined
      return capToolText(title ? `${title}\n\n${body}` : body, MAX_TOOL_INPUT_CHARS)
    }
    case 'git_commit': {
      const message = text('message').trim()
      return message && message !== summary ? capToolText(message, MAX_TOOL_INPUT_CHARS) : undefined
    }
    case 'bot_attachment_add': {
      const filePath = text('path').trim()
      const name = text('name').trim()
      return name && filePath && name !== filePath ? `${name}\n${filePath}` : undefined
    }
    case 'bot_attach_files': {
      const list = Array.isArray(input.attachments) ? input.attachments : []
      if (list.length === 0) return undefined
      const lines = list
        .map((entry) => {
          if (!entry || typeof entry !== 'object') return ''
          const rec = entry as Record<string, unknown>
          const id = typeof rec.attachmentId === 'string' ? rec.attachmentId.trim() : ''
          const filePath = typeof rec.path === 'string' ? rec.path.trim() : ''
          const name = typeof rec.name === 'string' ? rec.name.trim() : ''
          const storeFlag = rec.store === false ? ' [store: false]' : ''
          if (id) return name ? `${name} (attachmentId: ${id})` : `attachmentId: ${id}`
          if (filePath) return name ? `${name} (${filePath})${storeFlag}` : `${filePath}${storeFlag}`
          return ''
        })
        .filter(Boolean)
      const full = lines.join('\n')
      return full && full !== summary ? capToolText(full, MAX_TOOL_INPUT_CHARS) : undefined
    }
    case 'create_bot': {
      const name = text('name').trim()
      const tpl = text('template').trim()
      const about = (text('about') || text('profile') || text('instructions')).trim()
      const head = [name, tpl ? `Template: ${tpl}` : ''].filter(Boolean).join('\n')
      const full = [head, about].filter(Boolean).join('\n\n')
      if (!full) return undefined
      return capToolText(full, MAX_TOOL_INPUT_CHARS)
    }
    case 'update_bot': {
      // Never include avatarImagePath, raw image bytes, or base64 in persisted tool inputs (FR-4).
      const lines: string[] = []
      const target = text('botId').trim()
      if (target) lines.push(`Target: ${target}`)
      if (input.name !== undefined) lines.push(`Name: ${text('name').trim()}`)
      if (input.instructions !== undefined) {
        const instr = typeof input.instructions === 'string' ? input.instructions.trim() : ''
        lines.push(instr ? `Instructions: (${instr.length} chars)` : 'Instructions: (cleared)')
      }
      if (input.avatarEmoji !== undefined) lines.push(`Avatar emoji: ${text('avatarEmoji').trim()}`)
      if (input.avatarColor !== undefined) lines.push(`Avatar color: ${text('avatarColor').trim()}`)
      if (input.avatarKind !== undefined) lines.push(`Avatar kind: ${text('avatarKind').trim()}`)
      if (input.avatarImagePath !== undefined) lines.push('Avatar image: (uploaded image)')
      if (input.removeAvatarImage === true) lines.push('Remove avatar image: true')
      if (input.model !== undefined) {
        if (input.model === null || input.model === '') {
          lines.push('Model: app default')
        } else if (typeof input.model === 'string') {
          lines.push(`Model: ${input.model.trim()}`)
        } else if (typeof input.model === 'object') {
          const m = input.model as { provider?: unknown; id?: unknown }
          const label = [typeof m.provider === 'string' ? m.provider.trim() : '', typeof m.id === 'string' ? m.id.trim() : '']
            .filter(Boolean)
            .join('/')
          lines.push(`Model: ${label}`)
        }
      }
      if (input.reasoningEffort !== undefined) {
        const eff = typeof input.reasoningEffort === 'string' ? input.reasoningEffort.trim() : ''
        lines.push(`Reasoning effort: ${eff || 'default'}`)
      }
      if (input.cliModel !== undefined) {
        const cm = typeof input.cliModel === 'string' ? input.cliModel.trim() : ''
        lines.push(`CLI model: ${cm || 'default'}`)
      }
      if (input.cliReasoningEffort !== undefined) {
        const ce = typeof input.cliReasoningEffort === 'string' ? input.cliReasoningEffort.trim() : ''
        lines.push(`CLI reasoning effort: ${ce || 'default'}`)
      }
      if (Array.isArray(input.mcpServers)) {
        const servers = input.mcpServers.filter((s): s is string => typeof s === 'string').map((s) => s.trim()).filter(Boolean)
        lines.push(`MCP servers: ${servers.length > 0 ? servers.join(', ') : '(none)'}`)
      }
      const about = text('about').trim()
      if (about) {
        if (lines.length > 0) lines.push('')
        lines.push(about)
      }
      const full = lines.join('\n').trim()
      return full && full !== summary ? capToolText(full, MAX_TOOL_INPUT_CHARS) : undefined
    }
    case 'create_routine':
    case 'update_routine': {
      const lines: string[] = []
      const id = text('routineId').trim()
      if (id) lines.push(`Routine: ${id}`)
      const name = text('name').trim()
      if (name) lines.push(`Name: ${name}`)
      const sched = input.schedule && typeof input.schedule === 'object' ? (input.schedule as Record<string, unknown>) : null
      if (sched?.kind === 'once' && typeof sched.at === 'string') lines.push(`Schedule: once @ ${sched.at.trim()}`)
      else if (sched?.kind === 'cron' && typeof sched.expression === 'string') lines.push(`Schedule: cron ${sched.expression.trim()}`)
      else if (sched?.kind === 'manual') lines.push('Schedule: manual')
      const instructions = text('instructions').trim()
      if (instructions) lines.push('', instructions)
      const full = lines.join('\n').trim()
      return full && full !== summary ? capToolText(full, MAX_TOOL_INPUT_CHARS) : undefined
    }
    case 'complete_routine': {
      const lines: string[] = []
      const id = text('routineId').trim()
      const runId = text('runId').trim()
      const outcome = text('outcome').trim()
      if (id) lines.push(`Routine: ${id}`)
      if (runId) lines.push(`Run: ${runId}`)
      if (outcome) lines.push(`Outcome: ${outcome}`)
      if (typeof input.retryable === 'boolean') lines.push(`Retryable: ${input.retryable}`)
      const sum = text('summary').trim()
      if (sum) lines.push(`Summary: ${sum}`)
      const err = text('error').trim()
      if (err) lines.push(`Error: ${err}`)
      const full = lines.join('\n').trim()
      return full && full !== summary ? capToolText(full, MAX_TOOL_INPUT_CHARS) : undefined
    }
    default: {
      const compact = JSON.stringify(input)
      if (!compact || compact === '{}' || compact.length <= 200) return undefined
      if (summary !== undefined && summary !== compact.slice(0, 200)) return undefined
      return capToolText(JSON.stringify(input, null, 2), MAX_TOOL_INPUT_CHARS)
    }
  }
}

/** The full text of a tool call for expanded or approval display, falling back to `summary`. */
export function toolCallDisplayText(item: { summary: string; input?: string }): string {
  return item.input ?? item.summary
}

/** Collapse multi-line summaries onto a single line for the compact tool-call header. */
export function toolSummaryPreview(summary: string): string {
  return summary.replace(/\s*\r?\n\s*/g, ' ').trim()
}

/** Label for the expanded tool call input section. */
export function toolCallSectionLabel(toolName: string): 'Command' | 'Input' {
  const canonical = resolveAntigravityNativeToolAlias(toolName) ?? toolName
  return canonical === 'bash' || canonical === 'powershell' || canonical === 'git' || canonical === 'run_in_background'
    ? 'Command'
    : 'Input'
}

/** Bounded tooltip preview for truncated tool calls and Activity Log details. */
export function toolTooltipPreview(text: string, maxChars = 600): string {
  const trimmed = text.trim()
  return trimmed.length > maxChars ? `${trimmed.slice(0, maxChars - 1).trimEnd()}…` : trimmed
}

/** Tool detail snapshot returned by on-demand detail fetch (structural subset of `BotToolOutputDetail`). */
export interface ToolDetailSnapshot {
  rawToolName?: string
  input?: string
  rawArgs?: string
  hasRawArgs?: boolean
  inputTotalChars?: number
  inputStorageTruncated?: boolean
  output?: string
  outputTotalChars?: number
  outputStorageTruncated?: boolean
}

export interface ResolvedToolCallDetails {
  /** Text to render/copy for the Input/Command section (canonical rawArgs JSON when available, else display fallback). */
  inputText: string
  /** True when canonical raw arguments were captured for this call. */
  hasRawArgs: boolean
  /** True when this is a legacy persisted bot tool call whose raw arguments were not captured. */
  isLegacyMissingRawArgs: boolean
  /** True when input/raw arguments were truncated at the 262,144-character persistence safety cap. */
  inputStorageTruncated: boolean
  /** Exact total character count of the original input/raw arguments. */
  inputTotalChars: number
  /** Complete available output text. */
  outputText: string
  /** True when output was truncated at the 262,144-character persistence safety cap. */
  outputStorageTruncated: boolean
  /** Exact total character count of the original output. */
  outputTotalChars: number
}

/** True when a tool card only has transport previews (or stripped rawArgs) and must fetch full details via `getToolOutput`. */
export function toolItemNeedsDetailFetch(
  item: Pick<
    Extract<AgentTranscriptItem, { kind: 'tool' }>,
    'messageId' | 'inputTruncated' | 'outputTruncated' | 'hasRawArgs' | 'rawArgs'
  >,
  cachedDetail?: ToolDetailSnapshot,
): boolean {
  if (cachedDetail !== undefined) return false
  if (!item.messageId) return false
  const num = Number(item.messageId)
  if (!Number.isInteger(num) || num <= 0) return false
  return Boolean(
    item.inputTruncated ||
      item.outputTruncated ||
      (item.hasRawArgs === true && item.rawArgs === undefined),
  )
}

/** Resolve display/copy details for a tool call by combining transcript item metadata with any fetched `BotToolOutputDetail`. */
export function resolveToolCallDetails(
  item: Extract<AgentTranscriptItem, { kind: 'tool' }>,
  cachedDetail?: ToolDetailSnapshot,
  options?: { treatMissingAsLegacy?: boolean },
): ResolvedToolCallDetails {
  const hasPersistedMessageId = Boolean(item.messageId && Number.isInteger(Number(item.messageId)) && Number(item.messageId) > 0)
  const rawArgs = cachedDetail?.rawArgs ?? item.rawArgs
  const hasRawArgs = Boolean(
    rawArgs !== undefined ||
      cachedDetail?.hasRawArgs === true ||
      (cachedDetail === undefined && item.hasRawArgs === true),
  )
  const isLegacyMissingRawArgs = Boolean(
    !hasRawArgs &&
      (options?.treatMissingAsLegacy ?? hasPersistedMessageId) &&
      (cachedDetail !== undefined
        ? cachedDetail.hasRawArgs !== true && cachedDetail.rawArgs === undefined
        : hasPersistedMessageId && item.hasRawArgs !== true && item.rawArgs === undefined),
  )
  const displayFallback = cachedDetail?.input ?? item.input ?? item.summary
  const inputText = rawArgs !== undefined ? rawArgs : displayFallback
  const inputStorageTruncated = Boolean(
    cachedDetail?.inputStorageTruncated ?? item.rawArgsTruncated,
  )
  const inputTotalChars =
    cachedDetail?.inputTotalChars ??
    item.rawArgsTotalChars ??
    item.inputTotalChars ??
    inputText.length
  const outputText = cachedDetail?.output !== undefined ? cachedDetail.output : item.output
  const outputStorageTruncated = Boolean(
    cachedDetail?.outputStorageTruncated ?? item.outputStorageTruncated,
  )
  const outputTotalChars =
    cachedDetail?.outputTotalChars ??
    item.outputTotalChars ??
    outputText.length

  return {
    inputText,
    hasRawArgs,
    isLegacyMissingRawArgs,
    inputStorageTruncated,
    inputTotalChars,
    outputText,
    outputStorageTruncated,
    outputTotalChars,
  }
}

/** Build the plain-text payload copied by the Input/Command section copy button. */
export function formatToolInputCopyText(resolved: ResolvedToolCallDetails): string {
  const parts: string[] = []
  if (resolved.inputText) parts.push(resolved.inputText)
  if (resolved.inputStorageTruncated) {
    parts.push(`[${formatToolSafetyCapNotice(resolved.inputText.length, resolved.inputTotalChars)}]`)
  } else if (resolved.isLegacyMissingRawArgs) {
    parts.push(`[Note: ${LEGACY_TOOL_ARGS_UNAVAILABLE_NOTE}]`)
  }
  return parts.join('\n\n')
}

/** Build the plain-text payload copied by the Output section copy button. */
export function formatToolOutputCopyText(resolved: ResolvedToolCallDetails): string {
  const parts: string[] = []
  if (resolved.outputText) parts.push(resolved.outputText)
  if (resolved.outputStorageTruncated) {
    parts.push(`[${formatToolSafetyCapNotice(resolved.outputText.length, resolved.outputTotalChars)}]`)
  }
  return parts.join('\n\n')
}

/** Build a complete plain-text diagnostic block for the header Copy tool call action. */
export function formatToolDiagnosticCopyText(
  item: Extract<AgentTranscriptItem, { kind: 'tool' }>,
  resolved: ResolvedToolCallDetails,
): string {
  const statusBase = item.status === 'done' ? 'completed' : item.status
  let statusLine = statusBase
  if (item.approval?.answer === 'pending') {
    statusLine = 'awaiting approval'
  } else if (item.approval?.answer === 'denied') {
    statusLine = `${statusBase} (denied)`
  } else if (item.approval?.answer === 'allowed') {
    statusLine = `${statusBase} (allowed)`
  }

  const lines: string[] = [`Tool: ${item.name}`, `Status: ${statusLine}`]
  if (item.rawToolName && item.rawToolName !== item.name) {
    lines.push(`Provider tool: ${item.rawToolName}`)
  }
  if (item.durationMs !== undefined) {
    lines.push(`Duration: ${formatElapsed(item.durationMs)}`)
  }
  if (item.summary.trim()) {
    lines.push(`Summary: ${item.summary}`)
  }

  const inputHeading = resolved.hasRawArgs ? 'Arguments (JSON):' : `${toolCallSectionLabel(item.name)}:`
  const inputBody = formatToolInputCopyText(resolved)
  lines.push('', inputHeading, inputBody || '(none)')

  const outputBody = formatToolOutputCopyText(resolved)
  const fallbackOutput = item.status === 'running' ? '(running)' : '(no output)'
  lines.push('', 'Output:', outputBody || fallbackOutput)

  return lines.join('\n')
}

/** The text of a tool's result, cut to a length the view can show. */
export function toolOutput(result: unknown): string {
  const content = (result as { content?: unknown } | null)?.content
  const text = Array.isArray(content)
    ? content
        .filter((part): part is { type: 'text'; text: string } => (part as { type?: unknown })?.type === 'text')
        .map((part) => part.text)
        .join('\n')
    : typeof result === 'string'
      ? result
      : ''
  return capToolText(text, MAX_OUTPUT_CHARS)
}

/** Format an elapsed duration for action timers: `0.0s`..`59.9s`, then `1m 05s`, then `1h 02m 03s`. */
export function formatElapsed(ms: number): string {
  const clamped = Number.isFinite(ms) ? Math.max(0, ms) : 0
  const tenths = Math.floor(clamped / 100)
  if (tenths < 600) return `${(tenths / 10).toFixed(1)}s`
  const totalSeconds = Math.floor(tenths / 10)
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, '0')}m ${String(seconds).padStart(2, '0')}s`
  return `${minutes}m ${String(seconds).padStart(2, '0')}s`
}

type AssistantItem = Extract<AgentTranscriptItem, { kind: 'assistant' }>
type ToolItem = Extract<AgentTranscriptItem, { kind: 'tool' }>

/** Mark an assistant message's active thinking block as finished and fold its elapsed time in. */
function closeThinking(item: AssistantItem, at?: number): AssistantItem {
  if (!item.thinkingActive) return item
  const { thinkingActive: _a, thinkingStartedAt, ...rest } = item
  const segment = thinkingStartedAt !== undefined && at !== undefined ? Math.max(0, at - thinkingStartedAt) : undefined
  if (segment === undefined) return rest
  return { ...rest, thinkingDurationMs: (rest.thinkingDurationMs ?? 0) + segment }
}

/** Clear the `preparingTool` flag from an assistant item without leaving an explicit `undefined` key. */
function clearPreparingTool(item: AssistantItem): AssistantItem {
  if (!item.preparingTool) return item
  const { preparingTool: _p, ...rest } = item
  return rest
}

/** Close a running tool item and record how long it executed, if known. */
function closeTool(item: ToolItem, status: 'done' | 'error', output: string, at?: number, reportedDurationMs?: number): ToolItem {
  const { startedAt, ...rest } = item
  const waiting = item.approval?.answer === 'pending'
  const durationMs =
    reportedDurationMs !== undefined
      ? Math.max(0, Math.round(reportedDurationMs))
      : !waiting && startedAt !== undefined && at !== undefined
        ? Math.max(0, at - startedAt)
        : undefined
  return { ...rest, status, output, ...(durationMs !== undefined ? { durationMs } : {}) }
}

/** The transcript with one more event folded in. It is never changed in place. */
export function applyAgentChatEvent(transcript: AgentTranscript, event: AgentChatEvent): AgentTranscript {
  const items = transcript.items
  const last = items.at(-1)
  // The assistant's message that is being written, if the last item is one.
  const streaming = last?.kind === 'assistant' && last.streaming ? last : null
  const withChange = (nextItems: AgentTranscriptItem[], fromIndex: number): AgentTranscriptItem[] => {
    recordTranscriptItemsChange(nextItems, { kind: 'update-from', prev: items, fromIndex })
    return nextItems
  }
  const replaceLast = (item: AgentTranscriptItem): AgentTranscriptItem[] =>
    withChange([...items.slice(0, -1), item], Math.max(0, items.length - 1))
  const appendItem = (item: AgentTranscriptItem): AgentTranscriptItem[] =>
    withChange([...items, item], items.length)
  const appendClosingStreaming = (item: AgentTranscriptItem, at?: number): AgentTranscriptItem[] =>
    streaming
      ? withChange(
          [...items.slice(0, -1), { ...clearPreparingTool(closeThinking(streaming, at)), streaming: false }, item],
          Math.max(0, items.length - 1),
        )
      : appendItem(item)
  const update = (match: (item: AgentTranscriptItem) => boolean, change: (item: AgentTranscriptItem) => AgentTranscriptItem) => {
    let firstChanged = -1
    const nextItems = items.map((item, i) => {
      if (!match(item)) return item
      const next = change(item)
      if (next !== item && firstChanged === -1) firstChanged = i
      return next
    })
    if (firstChanged === -1) return items
    return withChange(nextItems, firstChanged)
  }
  const withActivity = (base: AgentTranscript, activityStartedAt: number | undefined): AgentTranscript => {
    if (activityStartedAt !== undefined) return { ...base, activityStartedAt }
    const { activityStartedAt: _prev, ...rest } = base
    return rest
  }

  switch (event.type) {
    case 'user': {
      const userItem: AgentTranscriptItem = {
        kind: 'user',
        text: event.text,
        ...(event.attachments?.length ? { attachments: event.attachments } : {}),
        ...(event.messageId ? { id: event.messageId } : {}),
        ...(event.inboxMessageId ? { inboxMessageId: event.inboxMessageId } : {}),
        ...(event.timestamp !== undefined ? { at: event.timestamp } : {}),
        ...(event.quote ? { quote: event.quote } : {}),
        ...(event.origin ? { origin: event.origin } : {}),
        ...(event.chain ? { chain: event.chain } : {}),
      }
      const nextItems = appendClosingStreaming(userItem, event.at)
      const activityStartedAt = event.at ?? (transcript.busy ? transcript.activityStartedAt : undefined)
      return withActivity({ ...transcript, items: nextItems, busy: true }, activityStartedAt)
    }
    case 'queued': {
      const nextQueued: AgentQueuedMessage = {
        id: event.id,
        text: event.text,
        ...(event.attachments?.length ? { attachments: event.attachments } : {}),
        ...(event.steering ? { steering: true } : {}),
        ...(event.origin ? { origin: event.origin } : {}),
        ...(event.createdAt !== undefined ? { createdAt: event.createdAt } : {}),
        ...(event.blockedReason ? { blockedReason: event.blockedReason } : {}),
        ...(event.waitingRetry ? { waitingRetry: true } : {}),
        ...(event.availableAt !== undefined ? { availableAt: event.availableAt } : {}),
        ...(event.lastError ? { lastError: event.lastError } : {}),
      }
      const prev = transcript.queued ?? []
      const existingIdx = prev.findIndex((item) => item.id === event.id)
      if (existingIdx >= 0) {
        return { ...transcript, queued: prev.map((item, i) => (i === existingIdx ? nextQueued : item)) }
      }
      return { ...transcript, queued: [...prev, nextQueued] }
    }
    case 'queued_steering': {
      if (!transcript.queued?.length) return transcript
      return {
        ...transcript,
        queued: transcript.queued.map((item) => (item.id === event.id ? { ...item, steering: true } : item)),
      }
    }
    case 'queued_removed': {
      if (!transcript.queued?.length) return transcript
      const remaining = transcript.queued.filter((item) => item.id !== event.id)
      if (remaining.length > 0) return { ...transcript, queued: remaining }
      const { queued: _q, ...rest } = transcript
      return rest
    }
    case 'thinking_start':
    case 'thinking': {
      const base: AssistantItem = streaming ?? { kind: 'assistant', text: '', thinking: '', streaming: true }
      let next = clearPreparingTool(base)
      if (!next.thinkingActive) {
        // Carry the pre-token wait time seamlessly into the turn's first thinking block.
        const startedAt = !next.thinking && !next.text && transcript.activityStartedAt !== undefined ? transcript.activityStartedAt : event.at
        next = { ...next, thinkingActive: true, ...(startedAt !== undefined ? { thinkingStartedAt: startedAt } : {}) }
      }
      if (event.type === 'thinking') next = { ...next, thinking: next.thinking + event.delta }
      return { ...transcript, items: streaming ? replaceLast(next) : appendItem(next) }
    }
    case 'thinking_end': {
      if (!streaming || !streaming.thinkingActive) return transcript
      const next = closeThinking(streaming, event.at)
      return withActivity({ ...transcript, items: replaceLast(next) }, event.at ?? transcript.activityStartedAt)
    }
    case 'toolcall_start': {
      const base: AssistantItem = streaming ?? { kind: 'assistant', text: '', thinking: '', streaming: true }
      const wasThinking = !!base.thinkingActive
      const alreadyPreparing = !!base.preparingTool
      const closed = closeThinking(base, event.at)
      const next: AssistantItem = { ...closed, preparingTool: true }
      const activityStartedAt = alreadyPreparing ? transcript.activityStartedAt : (event.at ?? (wasThinking ? undefined : transcript.activityStartedAt))
      return withActivity({ ...transcript, items: streaming ? replaceLast(next) : appendItem(next) }, activityStartedAt)
    }
    case 'text': {
      const base: AssistantItem = streaming ?? { kind: 'assistant', text: '', thinking: '', streaming: true }
      const wasThinking = !!base.thinkingActive
      const next: AssistantItem = { ...clearPreparingTool(closeThinking(base, event.at)), text: base.text + event.delta }
      const updated = { ...transcript, items: streaming ? replaceLast(next) : appendItem(next) }
      return wasThinking ? withActivity(updated, event.at ?? transcript.activityStartedAt) : updated
    }
    case 'message_end': {
      if (streaming) {
        const wasThinking = !!streaming.thinkingActive
        const closed = clearPreparingTool(closeThinking(streaming, event.at))
        const next: AssistantItem = {
          ...closed,
          streaming: false,
          error: event.error,
          ...(event.attachments?.length ? { attachments: event.attachments } : {}),
          ...(event.messageId ? { id: event.messageId } : {}),
          ...(event.timestamp !== undefined ? { at: event.timestamp } : {}),
        }
        const updated = { ...transcript, items: replaceLast(next) }
        return wasThinking ? withActivity(updated, event.at ?? transcript.activityStartedAt) : updated
      }
      // Updating an already-finalized assistant message with its committed attachments.
      if (event.attachments?.length && event.messageId) {
        const existingIdx = items.findIndex((item) => item.kind === 'assistant' && item.id === event.messageId)
        if (existingIdx >= 0) {
          const target = items[existingIdx] as AssistantItem
          const next: AssistantItem = {
            ...target,
            attachments: event.attachments,
            ...(event.timestamp !== undefined ? { at: event.timestamp } : {}),
          }
          return {
            ...transcript,
            items: withChange(
              items.map((entry, i) => (i === existingIdx ? next : entry)),
              existingIdx,
            ),
          }
        }
      }
      // A message that failed before it said anything, or an attachment-only reply, still appears in the transcript.
      if (event.error || event.attachments?.length) {
        return {
          ...transcript,
          items: appendItem({
            kind: 'assistant',
            text: '',
            thinking: '',
            ...(event.error ? { error: event.error } : {}),
            ...(event.attachments?.length ? { attachments: event.attachments } : {}),
            streaming: false,
            ...(event.messageId ? { id: event.messageId } : {}),
            ...(event.timestamp !== undefined ? { at: event.timestamp } : {}),
          }),
        }
      }
      return transcript
    }
    case 'tool_start': {
      const toolItem: ToolItem = {
        kind: 'tool',
        id: event.id,
        ...(event.messageId !== undefined ? { messageId: event.messageId } : {}),
        name: event.name,
        ...(event.rawToolName !== undefined ? { rawToolName: event.rawToolName } : {}),
        summary: event.summary,
        ...(event.input !== undefined ? { input: event.input } : {}),
        ...(event.inputTruncated !== undefined ? { inputTruncated: event.inputTruncated } : {}),
        ...(event.inputTotalChars !== undefined ? { inputTotalChars: event.inputTotalChars } : {}),
        ...(event.rawArgs !== undefined ? { rawArgs: event.rawArgs } : {}),
        ...(event.hasRawArgs !== undefined ? { hasRawArgs: event.hasRawArgs } : {}),
        ...(event.rawArgsTruncated !== undefined ? { rawArgsTruncated: event.rawArgsTruncated } : {}),
        ...(event.rawArgsTotalChars !== undefined ? { rawArgsTotalChars: event.rawArgsTotalChars } : {}),
        status: 'running',
        output: '',
        ...(event.timestamp !== undefined ? { at: event.timestamp } : {}),
        ...(event.at !== undefined ? { startedAt: event.at } : {}),
      }
      const updated = { ...transcript, items: appendClosingStreaming(toolItem, event.at) }
      return streaming?.thinkingActive ? withActivity(updated, event.at ?? transcript.activityStartedAt) : updated
    }
    case 'tool_end':
      return withActivity(
        {
          ...transcript,
          items: update(
            (item) => item.kind === 'tool' && item.id === event.id,
            (item) => {
              const closed = closeTool(item as ToolItem, event.isError ? 'error' : 'done', event.output, event.at, event.durationMs)
              return {
                ...closed,
                ...(event.messageId !== undefined ? { messageId: event.messageId } : {}),
                ...(event.outputTruncated !== undefined ? { outputTruncated: event.outputTruncated } : {}),
                ...(event.outputTotalChars !== undefined ? { outputTotalChars: event.outputTotalChars } : {}),
                ...(event.outputStorageTruncated !== undefined ? { outputStorageTruncated: event.outputStorageTruncated } : {}),
                ...(event.linkedOutgoingMessageId && !event.isError
                  ? { linkedOutgoingMessageId: event.linkedOutgoingMessageId }
                  : {}),
                ...(event.teamResponse && !event.isError
                  ? { teamResponse: event.teamResponse }
                  : {}),
              }
            },
          ),
        },
        event.at ?? transcript.activityStartedAt,
      )
    case 'approval': {
      // Asked about a call already shown, the question goes with it.
      const approval = {
        requestId: event.requestId,
        answer: 'pending' as const,
        ...(event.allowAlways === false ? { allowAlways: false } : {}),
      }
      if (items.some((item) => item.kind === 'tool' && item.id === event.toolCallId)) {
        return {
          ...transcript,
          items: update(
            (item) => item.kind === 'tool' && item.id === event.toolCallId,
            (item) => {
              const toolItem = item as ToolItem
              return {
                ...toolItem,
                ...(toolItem.input === undefined && event.input !== undefined ? { input: event.input } : {}),
                approval,
              }
            },
          ),
        }
      }
      return {
        ...transcript,
        items: appendClosingStreaming(
          {
            kind: 'approval',
            tool: event.tool,
            summary: event.summary,
            ...(event.input !== undefined ? { input: event.input } : {}),
            ...approval,
            ...(event.timestamp !== undefined ? { at: event.timestamp } : {}),
          },
          event.at,
        ),
      }
    }
    case 'approval_done': {
      const answer: AgentApprovalState = event.allowed ? 'allowed' : 'denied'
      let firstChanged = -1
      const nextItems = items.map((item, i): AgentTranscriptItem => {
        if (item.kind === 'approval' && item.requestId === event.requestId) {
          if (firstChanged === -1) firstChanged = i
          return { ...item, answer }
        }
        if (item.kind === 'tool' && item.approval?.requestId === event.requestId) {
          if (firstChanged === -1) firstChanged = i
          const { startedAt: _prev, ...rest } = item
          // Start the execution timer when the user allows it; a denied call never executes.
          return { ...rest, approval: { ...item.approval, answer }, ...(event.allowed && event.at !== undefined ? { startedAt: event.at } : {}) }
        }
        return item
      })
      return {
        ...transcript,
        items: firstChanged === -1 ? items : withChange(nextItems, firstChanged),
      }
    }
    case 'notice':
      return {
        ...transcript,
        items: appendClosingStreaming(
          {
            kind: 'notice',
            text: event.text,
            tone: event.tone,
            ...(event.transient ? { transient: true } : {}),
            ...(event.messageId ? { id: event.messageId } : {}),
            ...(event.timestamp !== undefined ? { at: event.timestamp } : {}),
          },
          event.at,
        ),
      }
    case 'notification':
      return {
        ...transcript,
        items: appendClosingStreaming(
          {
            kind: 'notification',
            notificationId: event.notificationId,
            botId: event.botId,
            ...(event.botName ? { botName: event.botName } : {}),
            ...(event.title ? { title: event.title } : {}),
            message: event.message,
            ...(event.messageId ? { id: event.messageId } : {}),
            ...(event.timestamp !== undefined
              ? { at: event.timestamp }
              : event.at !== undefined
                ? { at: event.at }
                : {}),
            ...(event.meta ? { meta: event.meta } : {}),
          },
          event.at,
        ),
      }
    case 'outgoing_bot_message': {
      const outgoingItem: AgentTranscriptItem = {
        kind: 'outgoing_bot_message',
        text: event.text,
        targetBotId: event.targetBotId,
        ...(event.targetBotName ? { targetBotName: event.targetBotName } : {}),
        ...(event.targetRole ? { targetRole: event.targetRole } : {}),
        deliveryStatus: event.deliveryStatus,
        toolName: event.toolName,
        ...(event.toolCallId ? { toolCallId: event.toolCallId } : {}),
        ...(event.directKind ? { directKind: event.directKind } : {}),
        ...(event.replyTo ? { replyTo: event.replyTo } : {}),
        ...(event.attachments?.length ? { attachments: event.attachments } : {}),
        ...(event.quote ? { quote: event.quote } : {}),
        ...(event.chain ? { chain: event.chain } : {}),
        ...(event.recipientMessageId ? { recipientMessageId: event.recipientMessageId } : {}),
        ...(event.messageId ? { id: event.messageId } : {}),
        ...(event.timestamp !== undefined
          ? { at: event.timestamp }
          : event.at !== undefined
            ? { at: event.at }
            : {}),
      }
      if (event.toolCallId) {
        const toolIdx = items.findIndex(
          (item) =>
            item.kind === 'tool' &&
            item.id === event.toolCallId &&
            item.status !== 'error' &&
            !item.linkedOutgoingMessageId,
        )
        if (toolIdx >= 0) {
          const linkedId = event.messageId ?? event.toolCallId
          const nextItems = items.slice()
          const targetTool = nextItems[toolIdx] as ToolItem
          nextItems[toolIdx] = { ...targetTool, linkedOutgoingMessageId: linkedId }
          if (streaming) {
            nextItems[items.length - 1] = {
              ...clearPreparingTool(closeThinking(streaming, event.at)),
              streaming: false,
            }
          }
          nextItems.push(outgoingItem)
          return {
            ...transcript,
            items: withChange(nextItems, toolIdx),
          }
        }
      }
      return {
        ...transcript,
        items: appendClosingStreaming(outgoingItem, event.at),
      }
    }
    case 'outgoing_cli_agent_message': {
      const resolvedAt = event.timestamp !== undefined ? event.timestamp : event.at
      const outgoingItem: Extract<AgentTranscriptItem, { kind: 'outgoing_cli_agent_message' }> = {
        kind: 'outgoing_cli_agent_message',
        text: event.text,
        cliAgentId: event.cliAgentId,
        ...(event.cliAgentName ? { cliAgentName: event.cliAgentName } : {}),
        ...(event.harnessId ? { harnessId: event.harnessId } : {}),
        ...(event.harnessName ? { harnessName: event.harnessName } : {}),
        ...(event.templateName ? { templateName: event.templateName } : {}),
        ...(event.branch ? { branch: event.branch } : {}),
        ...(event.repoLabel ? { repoLabel: event.repoLabel } : {}),
        ...(event.worktreeLabel ? { worktreeLabel: event.worktreeLabel } : {}),
        deliveryKind: event.deliveryKind,
        toolName: event.toolName,
        ...(event.toolCallId ? { toolCallId: event.toolCallId } : {}),
        ...(event.messageId ? { id: event.messageId } : {}),
        ...(resolvedAt !== undefined ? { at: resolvedAt } : {}),
      }
      const existingIdx = items.findIndex(
        (item) =>
          item.kind === 'outgoing_cli_agent_message' &&
          ((event.messageId !== undefined && item.id === event.messageId) ||
            (event.toolCallId !== undefined && item.toolCallId === event.toolCallId)),
      )
      if (existingIdx >= 0) {
        const existing = items[existingIdx] as Extract<AgentTranscriptItem, { kind: 'outgoing_cli_agent_message' }>
        const merged: Extract<AgentTranscriptItem, { kind: 'outgoing_cli_agent_message' }> = {
          ...existing,
          ...outgoingItem,
          ...(existing.id && !outgoingItem.id ? { id: existing.id } : {}),
          ...(existing.toolCallId && !outgoingItem.toolCallId ? { toolCallId: existing.toolCallId } : {}),
          ...(existing.at !== undefined && outgoingItem.at === undefined ? { at: existing.at } : {}),
        }
        const toolIdx = merged.toolCallId
          ? items.findIndex(
              (item) =>
                item.kind === 'tool' &&
                item.id === merged.toolCallId &&
                item.status !== 'error' &&
                !item.linkedOutgoingMessageId,
            )
          : -1
        const itemChanged =
          merged.id !== existing.id ||
          merged.toolCallId !== existing.toolCallId ||
          merged.text !== existing.text ||
          merged.cliAgentName !== existing.cliAgentName ||
          merged.at !== existing.at
        if (!itemChanged && toolIdx < 0) return transcript
        const nextItems = items.slice()
        let firstChanged = existingIdx
        if (itemChanged) nextItems[existingIdx] = merged
        if (toolIdx >= 0) {
          const targetTool = nextItems[toolIdx] as ToolItem
          nextItems[toolIdx] = { ...targetTool, linkedOutgoingMessageId: merged.id ?? merged.toolCallId }
          if (toolIdx < firstChanged) firstChanged = toolIdx
        }
        return {
          ...transcript,
          items: withChange(nextItems, firstChanged),
        }
      }
      if (event.toolCallId) {
        const toolIdx = items.findIndex(
          (item) =>
            item.kind === 'tool' &&
            item.id === event.toolCallId &&
            item.status !== 'error' &&
            !item.linkedOutgoingMessageId,
        )
        if (toolIdx >= 0) {
          const linkedId = event.messageId ?? event.toolCallId
          const nextItems = items.slice()
          const targetTool = nextItems[toolIdx] as ToolItem
          nextItems[toolIdx] = { ...targetTool, linkedOutgoingMessageId: linkedId }
          if (streaming) {
            nextItems[items.length - 1] = {
              ...clearPreparingTool(closeThinking(streaming, event.at)),
              streaming: false,
            }
          }
          nextItems.push(outgoingItem)
          return {
            ...transcript,
            items: withChange(nextItems, toolIdx),
          }
        }
      }
      return {
        ...transcript,
        items: appendClosingStreaming(outgoingItem, event.at),
      }
    }
    case 'settled': {
      // Whatever was still going is over: a message left open, a tool that never reported back.
      let firstChanged = -1
      const closed = items.map((item, i): AgentTranscriptItem => {
        if (item.kind === 'assistant' && item.streaming) {
          if (firstChanged === -1) firstChanged = i
          return { ...clearPreparingTool(closeThinking(item, event.at)), streaming: false }
        }
        if (item.kind === 'tool' && item.status === 'running') {
          if (firstChanged === -1) firstChanged = i
          return closeTool(item, 'error', item.output || (event.aborted ? 'Stopped.' : ''), event.at)
        }
        return item
      })
      if (event.aborted) {
        const nextItems = [...closed, { kind: 'notice' as const, text: 'Stopped.', tone: 'info' as const }]
        return { items: withChange(nextItems, firstChanged === -1 ? items.length : firstChanged), busy: false }
      }
      return { items: firstChanged === -1 ? items : withChange(closed, firstChanged), busy: false }
    }
  }
}

/** Fold a sequence of events into `transcript` in order without mutating in place. */
export function applyAgentChatEvents(
  transcript: AgentTranscript,
  events: readonly AgentChatEvent[],
): AgentTranscript {
  if (events.length === 0) return transcript
  if (events.length === 1) return applyAgentChatEvent(transcript, events[0])

  // Pre-coalesce adjacent `text` / `thinking` deltas so a burst only clones `items` once.
  const coalesced: AgentChatEvent[] = []
  for (const event of events) {
    const prev = coalesced.at(-1)
    if (
      prev &&
      ((prev.type === 'text' && event.type === 'text') ||
        (prev.type === 'thinking' && event.type === 'thinking'))
    ) {
      coalesced[coalesced.length - 1] = {
        ...prev,
        delta: prev.delta + event.delta,
        ...(event.at !== undefined ? { at: event.at } : {}),
      } as AgentChatEvent
    } else {
      coalesced.push(event)
    }
  }

  let next = transcript
  let minFromIndex = Number.POSITIVE_INFINITY
  for (const event of coalesced) {
    const beforeItems = next.items
    next = applyAgentChatEvent(next, event)
    if (next.items !== beforeItems) {
      const hint = getTranscriptItemsChange(next.items)
      if (hint && hint.kind === 'update-from' && hint.prev === beforeItems) {
        if (hint.fromIndex < minFromIndex) minFromIndex = hint.fromIndex
      } else {
        minFromIndex = 0
      }
    }
  }
  if (next.items !== transcript.items && Number.isFinite(minFromIndex)) {
    recordTranscriptItemsChange(next.items, {
      kind: 'update-from',
      prev: transcript.items,
      fromIndex: minFromIndex,
    })
  }
  return next
}

/**
 * Stable React key for a transcript item within a single conversation/session.
 * Prefers intrinsic item identifiers (`id` / `requestId`) over positional indices
 * while keeping streaming and index-only items stable across visibility toggles.
 */
export function transcriptItemKey(item: AgentTranscriptItem, index: number): string {
  switch (item.kind) {
    case 'user':
      return item.id ? `user:${item.id}` : `user:${index}`
    case 'assistant':
      return item.id ? `assistant:${item.id}` : `assistant:${index}`
    case 'tool':
      return item.id ? `tool:${item.id}` : `tool:${index}`
    case 'approval':
      return item.requestId ? `approval:${item.requestId}` : `approval:${index}`
    case 'notice':
      return item.id ? `notice:${item.id}` : `notice:${index}`
    case 'notification':
      return item.id ? `notification:${item.id}` : `notification:${item.notificationId}`
    case 'outgoing_bot_message':
      return item.id
        ? `outgoing:${item.id}`
        : item.toolCallId
          ? `outgoing:${item.toolCallId}`
          : `outgoing:${index}`
    case 'outgoing_cli_agent_message':
      return item.id
        ? `outgoing-cli:${item.id}`
        : item.toolCallId
          ? `outgoing-cli:${item.toolCallId}`
          : `outgoing-cli:${index}`
  }
}

/** Collect toolCallIds referenced by outgoing bot or CLI-agent message items for linked tool-chip suppression. */
export function collectLinkedOutgoingToolCallIds(items: readonly AgentTranscriptItem[]): ReadonlySet<string> {
  let set: Set<string> | null = null
  for (const item of items) {
    if (
      (item.kind === 'outgoing_bot_message' || item.kind === 'outgoing_cli_agent_message') &&
      item.toolCallId
    ) {
      if (!set) set = new Set<string>()
      set.add(item.toolCallId)
    }
  }
  return set ?? EMPTY_LINKED_TOOL_CALL_IDS
}

const EMPTY_LINKED_TOOL_CALL_IDS: ReadonlySet<string> = new Set()

/** True when a `tool` item is represented by a linked `outgoing_bot_message` and must be suppressed in transcript display. */
export function isSuppressedLinkedOutgoingTool(
  item: Extract<AgentTranscriptItem, { kind: 'tool' }>,
  linkedToolCallIds: ReadonlySet<string>,
): boolean {
  if (item.status === 'error') return false
  if (item.approval?.answer === 'pending' || item.approval?.answer === 'denied') return false
  return Boolean(item.linkedOutgoingMessageId) || linkedToolCallIds.has(item.id)
}

export interface VisibleTranscriptEntry {
  item: AgentTranscriptItem
  /** Stable index in the underlying `transcript.items` array. */
  index: number
  /** For assistant items, whether to display their thinking block. */
  showThinking: boolean
}

/**
 * Project a transcript for rendering. In minimal view, completed thinking blocks,
 * finished tool calls, and answered standalone approvals are hidden while
 * active steps, pending approvals, user messages, assistant text/errors, and
 * notices stay visible.
 */
export function visibleTranscriptItems(items: readonly AgentTranscriptItem[], minimal: boolean): VisibleTranscriptEntry[] {
  const linkedToolCallIds = collectLinkedOutgoingToolCallIds(items)
  const entries: VisibleTranscriptEntry[] = []
  for (let index = 0; index < items.length; index++) {
    const item = items[index]
    if (item.kind === 'tool' && isSuppressedLinkedOutgoingTool(item, linkedToolCallIds)) {
      continue
    }
    if (!minimal) {
      entries.push({
        item,
        index,
        showThinking: item.kind === 'assistant' && Boolean(item.thinking || item.thinkingActive),
      })
      continue
    }
    switch (item.kind) {
      case 'user':
      case 'notice':
      case 'notification':
      case 'outgoing_bot_message':
      case 'outgoing_cli_agent_message':
        entries.push({ item, index, showThinking: false })
        break
      case 'assistant': {
        const showThinking = Boolean(item.thinkingActive)
        if (showThinking || item.text || item.error || item.attachments?.length) {
          entries.push({ item, index, showThinking })
        }
        break
      }
      case 'tool': {
        const waiting = item.approval?.answer === 'pending'
        const active = item.status === 'running' && item.approval?.answer !== 'denied'
        if (waiting || active) entries.push({ item, index, showThinking: false })
        break
      }
      case 'approval':
        if (item.answer === 'pending') entries.push({ item, index, showThinking: false })
        break
    }
  }
  return entries
}

export interface BotTranscriptProjection {
  entries: VisibleTranscriptEntry[]
  /** Number of thinking traces and hidden tool/approval items omitted when hidden. */
  hiddenCount: number
}

/**
 * Project a bot chat transcript for rendering. When `showThinkingAndTools` is false
 * (the default), thinking traces, non-interactive tool-call chips, and allowed
 * standalone approvals are hidden while user/bot bubbles, outgoing direct bot
 * messages, errors, notices, pending approvals, denied approvals, and failed
 * approval results stay visible. Linked `message_bot`/`respond_to_message` tool
 * calls represented by an outgoing message are suppressed in all modes.
 */
export function visibleBotTranscriptItems(
  items: readonly AgentTranscriptItem[],
  showThinkingAndTools: boolean,
): BotTranscriptProjection {
  const linkedToolCallIds = collectLinkedOutgoingToolCallIds(items)
  const entries: VisibleTranscriptEntry[] = []
  let hiddenCount = 0
  for (let index = 0; index < items.length; index++) {
    const item = items[index]
    if (item.kind === 'tool' && isSuppressedLinkedOutgoingTool(item, linkedToolCallIds)) {
      continue
    }
    if (showThinkingAndTools) {
      entries.push({
        item,
        index,
        showThinking: item.kind === 'assistant' && Boolean(item.thinking || item.thinkingActive),
      })
      continue
    }
    switch (item.kind) {
      case 'user':
        if (isRoutineTriggerItem(item)) {
          hiddenCount++
        } else {
          entries.push({ item, index, showThinking: false })
        }
        break
      case 'notice':
      case 'notification':
      case 'outgoing_bot_message':
      case 'outgoing_cli_agent_message':
        entries.push({ item, index, showThinking: false })
        break
      case 'assistant': {
        if (item.thinking || item.thinkingActive) hiddenCount++
        if (item.text.trim() || item.error || item.attachments?.length) {
          entries.push({ item, index, showThinking: false })
        }
        break
      }
      case 'tool': {
        const waiting = item.approval?.answer === 'pending'
        const denied = item.approval?.answer === 'denied'
        const failedApproval = item.approval !== undefined && item.status === 'error'
        if (waiting || denied || failedApproval) {
          entries.push({ item, index, showThinking: false })
        } else {
          hiddenCount++
        }
        break
      }
      case 'approval': {
        if (item.answer === 'pending' || item.answer === 'denied') {
          entries.push({ item, index, showThinking: false })
        } else {
          hiddenCount++
        }
        break
      }
    }
  }
  return { entries, hiddenCount }
}
