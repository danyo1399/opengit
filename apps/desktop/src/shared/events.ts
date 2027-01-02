/**
 * Shared typed topic map and pattern utilities for the main-process event bus.
 *
 * Pure module free of Node, Electron, and DOM APIs. Defines the canonical
 * dot-namespaced `EventMap`, wildcard pattern matching (`repo.*`, `bot.*`, `*`),
 * durable stream naming conventions, and default retention bounds.
 */
import type { BotAttachmentRecord, BotKnowledgeItem, TeamCardOwnerReminderNotification } from './bots'
import type { JobChangeEvent, JobsChangedPayload } from './jobs'
import type { QueueMessageChangeEvent } from './queues'
import type { AppEvents } from './types'

/** Stream kind used by durable event-bus topics in `opengit.sqlite` `event_streams`. */
export const EVENT_BUS_STREAM_KIND = 'bus'

/** Prefix used for durable event-bus stream IDs in `event_streams` and `event_cursors`. */
export const EVENT_BUS_STREAM_PREFIX = 'bus:'

/** Default age retention limit for durable event-bus rows (7 days). */
export const DEFAULT_EVENT_RETENTION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

/** Default per-topic row retention cap for durable event-bus rows. */
export const DEFAULT_EVENT_RETENTION_MAX_PER_TOPIC = 1_000

/** Default capacity of the in-memory recent-events ring buffer (used by `recent()`). */
export const DEFAULT_EVENT_RECENT_RING_LIMIT = 200

/** High-level domain fact published when a bot turn settles (completes or aborts). */
export interface BotSettledEvent {
  botId: string
  aborted: boolean
  replyText?: string
  errorText?: string
  originKind?: 'user' | 'bot' | 'system'
  parentBotId?: string | null
  at: number
}

/** High-level domain fact published when a bot records a user or assistant message. */
export interface BotMessageEvent {
  botId: string
  role: 'user' | 'assistant'
  text: string
  at: number
}

/** High-level domain fact published when profile-level bot display settings change. */
export interface BotSettingsChangedEvent {
  messageCollapseMaxLines: number
}

/** High-level domain fact published when an attachment is stored for a bot. */
export interface AttachmentAddedEvent {
  botId: string
  attachment: BotAttachmentRecord
}

/** High-level domain fact published when a bot's saved rules/knowledge entries change. */
export interface RuleChangedEvent {
  botId: string
  items: BotKnowledgeItem[]
}

/** High-level domain fact published when a forge issue changes. */
export interface IssueChangedEvent {
  provider: 'github' | 'gitlab' | 'azure' | 'jira' | 'trello'
  repoPath?: string
  issueId: string | number
  action: 'created' | 'updated' | 'closed' | 'reopened' | 'deleted' | 'commented'
  at: number
}

/** High-level domain fact published when a durable workflow run changes state. */
export interface WorkflowRunChangedEvent {
  runId: string
  workflowId?: string
  state: string
  at: number
  detail?: Record<string, unknown>
}

/**
 * Canonical typed map of dot-namespaced main-process event bus topics.
 *
 * Services publish domain facts to these topics instead of threading ad-hoc
 * callbacks or calling renderer `broadcast()` directly.
 */
export interface EventMap {
  // Repository & Git
  'repo.changed': AppEvents['repo:changed']
  'repo.pins': AppEvents['repo:pins']
  'git.checkouts': AppEvents['git:checkouts']
  'git.status': AppEvents['git:status']
  'git.progress': AppEvents['git:progress']

  // Activity & Database
  'activity.entry': AppEvents['activity:entry']
  'database.alert': AppEvents['app:database-alert']
  'notifications.changed': AppEvents['notifications:changed']

  // Settings, Prompts, Secrets, MCP, Live Server & Updater
  'settings.changed': AppEvents['settings:changed']
  'prompts.changed': AppEvents['prompts:changed']
  'secrets.changed': AppEvents['secrets:changed']
  'mcp.changed': AppEvents['mcp:changed']
  'liveServer.changed': AppEvents['liveServer:changed']
  'remoteWeb.status': AppEvents['remoteWeb:status']
  'remoteWeb.pushDevices': AppEvents['remoteWeb:pushDevices']
  'update.state': AppEvents['update:state']

  // CLI Agents & Terminal Agent Status
  'agent.status': AppEvents['agent:status']
  'cliAgent.events': AppEvents['events:batch']
  'cliAgent.launched': AppEvents['cli_agent:launched']
  'cliAgentTemplates.changed': AppEvents['cli_agent_templates:changed']
  'botTemplates.changed': AppEvents['bot_templates:changed']
  'savedAgentSessions.changed': AppEvents['agent:savedSessions']
  'worktree.removed': AppEvents['worktree:removed']

  // Agent Chat & AI
  'ai.catalog': AppEvents['ai:catalog']
  'chat.event': AppEvents['chat:event']
  'chat.sessions': AppEvents['chat:sessions']
  'chat.defaultModel': AppEvents['chat:defaultModel']

  // Bots
  'bot.event': AppEvents['bots:event']
  'bot.conversationCleared': AppEvents['bots:conversation-cleared']
  'bot.cliTerminalData': AppEvents['bots:cli-terminal-data']
  'bot.cliTerminalState': AppEvents['bots:cli-terminal-state']
  'bot.team': AppEvents['bots:team']
  'bot.teamCards': AppEvents['bots:team-cards']
  'bot.teamCardReminder': TeamCardOwnerReminderNotification
  'bot.list': AppEvents['bots:list']
  'bot.attachments': AppEvents['bots:attachments']
  'bot.knowledge': AppEvents['bots:knowledge']
  'bot.skillLibrary': AppEvents['bots:skill-library']
  'bot.pins': AppEvents['bots:pins']
  'bot.routines': AppEvents['bots:routines']
  'bot.routineFailure': AppEvents['bots:routine-failed']
  'bot.tasks': AppEvents['bots:tasks']
  'bot.metrics': AppEvents['bots:metrics']
  'bot.settings': BotSettingsChangedEvent
  'bot.settled': BotSettledEvent
  'bot.message': BotMessageEvent
  'attachment.added': AttachmentAddedEvent
  'rule.changed': RuleChangedEvent

  // Forges & Issues
  'github.hosts': AppEvents['github:hosts']
  'github.issueFilters': AppEvents['github:issueFilters']
  'issue.createProgress': AppEvents['issue:createProgress']
  'issue.changed': IssueChangedEvent
  'jira.account': AppEvents['jira:account']

  // Queues, Background Jobs & Workflows
  'queue.message': QueueMessageChangeEvent
  'job.changed': JobChangeEvent
  'job.list': JobsChangedPayload
  'workflow.run.changed': WorkflowRunChangedEvent
  'workflows.changed': AppEvents['workflows:changed']
  'workflow.hostAction': AppEvents['workflow:host-action']
}

/** Union of all valid dot-namespaced topic names on the event bus. */
export type EventTopic = keyof EventMap & string

type PrefixWildcards<S extends string> = S extends `${infer Head}.${infer Rest}`
  ? `${Head}.*` | `${Head}.${PrefixWildcards<Rest>}`
  : never

/** Exact topic name, global wildcard (`*`), or dot-prefix wildcard (e.g. `repo.*`, `workflow.run.*`). */
export type EventPattern = EventTopic | '*' | PrefixWildcards<EventTopic>

/** Narrowed union of `EventTopic` keys matched by pattern `P`. */
export type MatchingTopics<P extends string> = P extends '*'
  ? EventTopic
  : P extends `${infer Prefix}.*`
    ? Extract<EventTopic, `${Prefix}.${string}`>
    : Extract<EventTopic, P>

/** Delivery envelope accompanying every event published on the bus. */
export interface EventEnvelope<K extends EventTopic = EventTopic> {
  topic: K
  payload: EventMap[K]
  /** Epoch milliseconds when the event was published. */
  at: number
  /** True when the event was persisted to `opengit.sqlite`. */
  durable: boolean
  /** Global monotonic `events.seq` when durable; `null` for ephemeral events. */
  seq: number | null
}

/** Union of envelopes matching pattern `P` (discriminated on `topic`). */
export type PatternEventEnvelope<P extends EventPattern> = {
  [K in MatchingTopics<P>]: EventEnvelope<K>
}[MatchingTopics<P>]

/** Union of payload types matching pattern `P`. */
export type PatternPayload<P extends EventPattern> = {
  [K in MatchingTopics<P>]: EventMap[K]
}[MatchingTopics<P>]

/** Metadata supplied when a durable subscriber cursor falls behind retention pruning. */
export interface CursorBehindInfo {
  subscriberId: string
  streamId: string
  pattern: EventPattern
  cursorSeq: number
  prunedThroughSeq: number
}

/** Return true when `pattern` is a valid exact topic, `*`, or dot-prefix wildcard (`foo.*`). */
export function isValidEventPattern(pattern: string): boolean {
  if (pattern === '*') return true
  if (!pattern || pattern.trim() !== pattern) return false
  if (pattern.endsWith('.*')) {
    const prefix = pattern.slice(0, -2)
    return prefix.length > 0 && !prefix.includes('*') && !prefix.startsWith('.') && !prefix.endsWith('.') && !prefix.includes('..')
  }
  return !pattern.includes('*') && !pattern.startsWith('.') && !pattern.endsWith('.') && !pattern.includes('..')
}

/** Test whether `topic` matches exact topic, `*`, or prefix wildcard `pattern`. */
export function matchesEventPattern(pattern: string, topic: string): boolean {
  if (pattern === '*') return true
  if (pattern.endsWith('.*')) {
    const prefix = pattern.slice(0, -1) // e.g. "repo."
    return topic.startsWith(prefix) && topic.length > prefix.length
  }
  return pattern === topic
}

/** Canonical `event_streams.stream_id` / `event_cursors.stream_id` for a bus topic or pattern. */
export function durableStreamIdForTopic(topicOrPattern: string): string {
  return `${EVENT_BUS_STREAM_PREFIX}${topicOrPattern}`
}

/** Extract the topic or pattern from a durable bus `stream_id`, or `null` for non-bus streams. */
export function topicFromDurableStreamId(streamId: string): string | null {
  return streamId.startsWith(EVENT_BUS_STREAM_PREFIX) ? streamId.slice(EVENT_BUS_STREAM_PREFIX.length) : null
}
