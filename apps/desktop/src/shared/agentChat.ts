/**
 * Built-in agent chat types and transcript reducer, shared between the main
 * process and the renderer. Independent of any specific agent harness.
 */

/** What the main process tells the chat view about a session as it works. */
export type AgentChatEvent =
  | { type: 'user'; text: string; attachments?: AgentAttachmentInfo[]; at?: number }
  | { type: 'text'; delta: string; at?: number }
  | { type: 'thinking_start'; at?: number }
  | { type: 'thinking'; delta: string; at?: number }
  | { type: 'thinking_end'; at?: number }
  | { type: 'toolcall_start'; at?: number }
  /** The assistant's message ended; with `error` when it ended because the model failed. */
  | { type: 'message_end'; error?: string; at?: number }
  | { type: 'tool_start'; id: string; name: string; summary: string; at?: number }
  | { type: 'tool_end'; id: string; isError: boolean; output: string; durationMs?: number; at?: number }
  /** A tool call waits for the user to allow it. */
  | { type: 'approval'; requestId: string; toolCallId: string; tool: string; summary: string; at?: number }
  /** The user answered, or the run ended before they did. */
  | { type: 'approval_done'; requestId: string; allowed: boolean; at?: number }
  | { type: 'notice'; text: string; tone: 'info' | 'error'; at?: number }
  /** The run is over and nothing more will happen until the user writes again. */
  | { type: 'settled'; aborted: boolean; at?: number }

export type AgentApprovalState = 'pending' | 'allowed' | 'denied'

export type AgentTranscriptItem =
  | { kind: 'user'; text: string; attachments?: AgentAttachmentInfo[] }
  | {
      kind: 'assistant'
      text: string
      thinking: string
      error?: string
      streaming: boolean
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
      name: string
      summary: string
      status: 'running' | 'done' | 'error'
      output: string
      /** Epoch ms when the tool started running (reset once approved). */
      startedAt?: number
      /** Total ms spent executing, once finished. */
      durationMs?: number
      approval?: { requestId: string; answer: AgentApprovalState }
    }
  /** A tool call that waits for the user before the harness has reported it as started. */
  | { kind: 'approval'; requestId: string; tool: string; summary: string; answer: AgentApprovalState }
  | { kind: 'notice'; text: string; tone: 'info' | 'error' }

export interface AgentTranscript {
  items: AgentTranscriptItem[]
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
}

/**
 * A git item explicitly attached by the user as context for an agent chat message:
 * a commit, a branch (local or remote), a worktree checkout, or a changed file.
 */
export type AgentGitContext =
  | { kind: 'commit'; sha: string; summary?: string }
  | { kind: 'branch'; name: string; sha?: string; isRemote?: boolean }
  | { kind: 'worktree'; path: string; name: string; branch?: string; sha?: string; isMain?: boolean }
  | { kind: 'file'; path: string; originalPath?: string }

export type AgentGitContextKind = AgentGitContext['kind']

/**
 * Something the user sends with a message: a file by its path, an image that
 * has no file of its own (one pasted, or dragged from a web page), as base64,
 * or a git context item (commit, branch, worktree, or changed file).
 */
export type AgentAttachment = { path: string } | { name: string; mimeType: string; data: string } | AgentGitContext

/** Type guard for git context attachments (commit, branch, worktree, or changed file). */
export function isGitContextAttachment(attachment: AgentAttachment): attachment is AgentGitContext {
  return 'kind' in attachment
}

/** Stable key identifying a git context item, used for deduplication and React keys. */
export function gitContextKey(context: AgentGitContext): string {
  switch (context.kind) {
    case 'commit':
      return `commit:${context.sha}`
    case 'branch':
      return `branch:${context.name}`
    case 'worktree':
      return `worktree:${context.path}`
    case 'file':
      return `file:${context.path}`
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
    case 'worktree':
      return context.branch && context.branch !== context.name ? `${context.name} (${context.branch})` : context.name
    case 'file': {
      const slash = Math.max(context.path.lastIndexOf('/'), context.path.lastIndexOf('\\'))
      return slash >= 0 ? context.path.slice(slash + 1) : context.path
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
    case 'worktree': {
      const lines = [`Worktree ${context.name}`, context.path]
      if (context.branch) lines.push(`Branch: ${context.branch}`)
      return lines.join('\n')
    }
    case 'file':
      return context.originalPath ? `Changed file ${context.path}\nRenamed from: ${context.originalPath}` : `Changed file ${context.path}`
  }
}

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

/** Summary metadata for an agent chat session shown in the sessions list and quick-switcher. */
export interface AgentSessionSummary {
  id: string
  cwd: string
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
}

/** Listed sessions and available models for a checkout. */
export interface AgentSessionListInfo {
  cwd: string
  sessions: AgentSessionSummary[]
  defaultModel: AgentModelInfo | null
  models: AgentModelInfo[]
}

/** A checkout's session as the chat view opens it. */
export interface AgentSessionInfo {
  id: string
  cwd: string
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
}

/** True when any transcript item is waiting for the user to approve a tool call. */
export function hasPendingApproval(transcript: AgentTranscript): boolean {
  return transcript.items.some(
    (item) => (item.kind === 'approval' && item.answer === 'pending') || (item.kind === 'tool' && item.approval?.answer === 'pending'),
  )
}

/** Normalize a transcript loaded from disk after an app restart so nothing remains stuck streaming or running. */
export function sanitizePersistedTranscript(transcript: AgentTranscript): AgentTranscript {
  const items = transcript.items.map((item): AgentTranscriptItem => {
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
    return session.title.toLowerCase().includes(q) || (session.model?.name.toLowerCase().includes(q) ?? false)
  })
}

/** How the user answers a tool call that waits: once, for every call of that tool this session, or not. */
export type AgentApproval = 'once' | 'always' | 'deny'

/** Whether agent chat asks before commands and edits, or runs everything without asking. */
export type AgentAccessMode = 'ask' | 'full'

export function validAgentAccess(value: unknown): AgentAccessMode {
  return value === 'full' ? 'full' : 'ask'
}

/** Tools that only look, and run without asking. Anything else waits for the user. */
const READ_ONLY_TOOLS: ReadonlySet<string> = new Set(['read', 'grep', 'find', 'ls'])

export function needsApproval(tool: string): boolean {
  return !READ_ONLY_TOOLS.has(tool)
}

/** Whether a tool call must wait for the user under the chosen access mode. */
export function requiresApproval(tool: string, access: AgentAccessMode): boolean {
  return access !== 'full' && needsApproval(tool)
}

const MAX_OUTPUT_CHARS = 4_000

/** One line saying what a tool call does, from its arguments, e.g. `bash: git status`. */
export function toolSummary(tool: string, args: unknown): string {
  const input = (args ?? {}) as Record<string, unknown>
  const text = (key: string) => (typeof input[key] === 'string' ? (input[key] as string) : '')
  switch (tool) {
    case 'bash':
    case 'powershell':
      return text('command')
    case 'read':
    case 'write':
    case 'edit':
      return text('path') || text('file_path')
    case 'grep':
      return [text('pattern'), text('path')].filter(Boolean).join(' in ')
    case 'find':
      return [text('pattern'), text('path')].filter(Boolean).join(' in ')
    case 'ls':
      return text('path') || '.'
    default: {
      const json = JSON.stringify(input)
      return json === '{}' ? '' : json.slice(0, 200)
    }
  }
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
  return text.length > MAX_OUTPUT_CHARS ? `${text.slice(0, MAX_OUTPUT_CHARS)}\n… (${text.length - MAX_OUTPUT_CHARS} more characters)` : text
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
  const replaceLast = (item: AgentTranscriptItem): AgentTranscriptItem[] => [...items.slice(0, -1), item]
  const update = (match: (item: AgentTranscriptItem) => boolean, change: (item: AgentTranscriptItem) => AgentTranscriptItem) =>
    items.map((item) => (match(item) ? change(item) : item))
  const withActivity = (base: AgentTranscript, activityStartedAt: number | undefined): AgentTranscript => {
    if (activityStartedAt !== undefined) return { ...base, activityStartedAt }
    const { activityStartedAt: _prev, ...rest } = base
    return rest
  }

  switch (event.type) {
    case 'user': {
      const userItem: AgentTranscriptItem = event.attachments?.length ? { kind: 'user', text: event.text, attachments: event.attachments } : { kind: 'user', text: event.text }
      // Steering while already busy keeps the current working timer; a fresh run starts one now.
      const activityStartedAt = transcript.busy ? (transcript.activityStartedAt ?? event.at) : event.at
      return withActivity({ items: [...items, userItem], busy: true }, activityStartedAt)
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
      return { ...transcript, items: streaming ? replaceLast(next) : [...items, next] }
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
      return withActivity({ ...transcript, items: streaming ? replaceLast(next) : [...items, next] }, activityStartedAt)
    }
    case 'text': {
      const base: AssistantItem = streaming ?? { kind: 'assistant', text: '', thinking: '', streaming: true }
      const wasThinking = !!base.thinkingActive
      const next: AssistantItem = { ...clearPreparingTool(closeThinking(base, event.at)), text: base.text + event.delta }
      const updated = { ...transcript, items: streaming ? replaceLast(next) : [...items, next] }
      return wasThinking ? withActivity(updated, event.at ?? transcript.activityStartedAt) : updated
    }
    case 'message_end': {
      if (streaming) {
        const wasThinking = !!streaming.thinkingActive
        const closed = clearPreparingTool(closeThinking(streaming, event.at))
        const next = { ...closed, streaming: false, error: event.error }
        const updated = { ...transcript, items: replaceLast(next) }
        return wasThinking ? withActivity(updated, event.at ?? transcript.activityStartedAt) : updated
      }
      // A message that failed before it said anything still says why.
      if (event.error) return { ...transcript, items: [...items, { kind: 'assistant', text: '', thinking: '', error: event.error, streaming: false }] }
      return transcript
    }
    case 'tool_start':
      return {
        ...transcript,
        items: [
          ...items,
          { kind: 'tool', id: event.id, name: event.name, summary: event.summary, status: 'running', output: '', ...(event.at !== undefined ? { startedAt: event.at } : {}) },
        ],
      }
    case 'tool_end':
      return withActivity(
        {
          ...transcript,
          items: update(
            (item) => item.kind === 'tool' && item.id === event.id,
            (item) => closeTool(item as ToolItem, event.isError ? 'error' : 'done', event.output, event.at, event.durationMs),
          ),
        },
        event.at ?? transcript.activityStartedAt,
      )
    case 'approval': {
      // Asked about a call already shown, the question goes with it.
      const approval = { requestId: event.requestId, answer: 'pending' as const }
      if (items.some((item) => item.kind === 'tool' && item.id === event.toolCallId)) {
        return { ...transcript, items: update((item) => item.kind === 'tool' && item.id === event.toolCallId, (item) => ({ ...item, approval }) as AgentTranscriptItem) }
      }
      return { ...transcript, items: [...items, { kind: 'approval', tool: event.tool, summary: event.summary, ...approval }] }
    }
    case 'approval_done': {
      const answer: AgentApprovalState = event.allowed ? 'allowed' : 'denied'
      return {
        ...transcript,
        items: items.map((item): AgentTranscriptItem => {
          if (item.kind === 'approval' && item.requestId === event.requestId) return { ...item, answer }
          if (item.kind === 'tool' && item.approval?.requestId === event.requestId) {
            const { startedAt: _prev, ...rest } = item
            // Start the execution timer when the user allows it; a denied call never executes.
            return { ...rest, approval: { ...item.approval, answer }, ...(event.allowed && event.at !== undefined ? { startedAt: event.at } : {}) }
          }
          return item
        }),
      }
    }
    case 'notice':
      return { ...transcript, items: [...items, { kind: 'notice', text: event.text, tone: event.tone }] }
    case 'settled': {
      // Whatever was still going is over: a message left open, a tool that never reported back.
      const closed = items.map((item): AgentTranscriptItem => {
        if (item.kind === 'assistant' && item.streaming) return { ...clearPreparingTool(closeThinking(item, event.at)), streaming: false }
        if (item.kind === 'tool' && item.status === 'running') return closeTool(item, 'error', item.output || (event.aborted ? 'Stopped.' : ''), event.at)
        return item
      })
      return { items: event.aborted ? [...closed, { kind: 'notice', text: 'Stopped.', tone: 'info' }] : closed, busy: false }
    }
  }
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
  const entries: VisibleTranscriptEntry[] = []
  for (let index = 0; index < items.length; index++) {
    const item = items[index]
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
        entries.push({ item, index, showThinking: false })
        break
      case 'assistant': {
        const showThinking = Boolean(item.thinkingActive)
        if (showThinking || item.text || item.error) entries.push({ item, index, showThinking })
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
