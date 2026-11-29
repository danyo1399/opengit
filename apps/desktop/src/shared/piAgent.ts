/**
 * The built-in agent, which runs the pi SDK in the main process, one session per
 * checkout. Both processes use this: the main process to turn what pi reports into
 * events, and both to fold the events into the transcript the chat view shows.
 */

/** What the main process tells the chat view about a session as it works. */
export type PiAgentEvent =
  | { type: 'user'; text: string; attachments?: PiAttachmentInfo[] }
  | { type: 'text'; delta: string }
  | { type: 'thinking'; delta: string }
  /** The assistant's message ended; with `error` when it ended because the model failed. */
  | { type: 'message_end'; error?: string }
  | { type: 'tool_start'; id: string; name: string; summary: string }
  | { type: 'tool_end'; id: string; isError: boolean; output: string }
  /** A tool call waits for the user to allow it. */
  | { type: 'approval'; requestId: string; toolCallId: string; tool: string; summary: string }
  /** The user answered, or the run ended before they did. */
  | { type: 'approval_done'; requestId: string; allowed: boolean }
  | { type: 'notice'; text: string; tone: 'info' | 'error' }
  /** The run is over and nothing more will happen until the user writes again. */
  | { type: 'settled'; aborted: boolean }

export type PiApprovalState = 'pending' | 'allowed' | 'denied'

export type PiTranscriptItem =
  | { kind: 'user'; text: string; attachments?: PiAttachmentInfo[] }
  | { kind: 'assistant'; text: string; thinking: string; error?: string; streaming: boolean }
  /** A tool call, with the user's answer when it had to wait for one. */
  | { kind: 'tool'; id: string; name: string; summary: string; status: 'running' | 'done' | 'error'; output: string; approval?: { requestId: string; answer: PiApprovalState } }
  /** A tool call that waits for the user before pi has reported it as started. */
  | { kind: 'approval'; requestId: string; tool: string; summary: string; answer: PiApprovalState }
  | { kind: 'notice'; text: string; tone: 'info' | 'error' }

export interface PiTranscript {
  items: PiTranscriptItem[]
  /** A run is in progress. */
  busy: boolean
}

export const EMPTY_TRANSCRIPT: PiTranscript = { items: [], busy: false }

/** A model the agent can use, as the chat view lists it. */
export interface PiModelInfo {
  provider: string
  id: string
  name: string
  /** It can be given images. */
  images: boolean
}

/**
 * Something the user sends with a message: a file by its path, or an image that
 * has no file of its own (one pasted, or dragged from a web page), as base64.
 */
export type PiAttachment = { path: string } | { name: string; mimeType: string; data: string }

/** An attachment as the message it was sent with shows it. */
export interface PiAttachmentInfo {
  name: string
  path?: string
  /** For an image, the image as a data URL. */
  image?: string
}

/** The longest text file put into a message whole. A longer one is named, for the agent to read itself. */
export const MAX_INLINE_FILE_BYTES = 200_000

/** A file put into a message as pi's own `@file` does: in a `<file>` element, by its name. */
export function fileBlock(name: string, body: string): string {
  const quoted = name.replace(/"/g, '&quot;')
  return body ? `<file name="${quoted}">\n${body}\n</file>\n` : `<file name="${quoted}"></file>\n`
}

/** The bytes are not text: there is a NUL among the first few thousand, as git judges it. */
export function looksBinary(bytes: Uint8Array): boolean {
  return bytes.subarray(0, 8_000).includes(0)
}

/** The image types models take as they are; any other image is made a PNG first. */
export const MODEL_IMAGE_TYPES: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

/** A checkout's session as the chat view opens it. */
export interface PiSessionInfo {
  cwd: string
  transcript: PiTranscript
  /** The model in use, or null when pi has none it can use. */
  model: PiModelInfo | null
  models: PiModelInfo[]
}

/** How the user answers a tool call that waits: once, for every call of that tool this session, or not. */
export type PiApproval = 'once' | 'always' | 'deny'

/** Tools that only look, and run without asking. Anything else waits for the user. */
const READ_ONLY_TOOLS: ReadonlySet<string> = new Set(['read', 'grep', 'find', 'ls'])

export function needsApproval(tool: string): boolean {
  return !READ_ONLY_TOOLS.has(tool)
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

/** The text of a tool's result, which pi gives as content parts; cut to a length the view can show. */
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

/** The transcript with one more event folded in. It is never changed in place. */
export function applyPiEvent(transcript: PiTranscript, event: PiAgentEvent): PiTranscript {
  const items = transcript.items
  const last = items.at(-1)
  // The assistant's message that is being written, if the last item is one.
  const streaming = last?.kind === 'assistant' && last.streaming ? last : null
  const replaceLast = (item: PiTranscriptItem): PiTranscriptItem[] => [...items.slice(0, -1), item]
  const update = (match: (item: PiTranscriptItem) => boolean, change: (item: PiTranscriptItem) => PiTranscriptItem) =>
    items.map((item) => (match(item) ? change(item) : item))

  switch (event.type) {
    case 'user':
      return { items: [...items, event.attachments?.length ? { kind: 'user', text: event.text, attachments: event.attachments } : { kind: 'user', text: event.text }], busy: true }
    case 'text':
    case 'thinking': {
      const base = streaming ?? { kind: 'assistant' as const, text: '', thinking: '', streaming: true }
      const next = event.type === 'text' ? { ...base, text: base.text + event.delta } : { ...base, thinking: base.thinking + event.delta }
      return { ...transcript, items: streaming ? replaceLast(next) : [...items, next] }
    }
    case 'message_end': {
      if (streaming) return { ...transcript, items: replaceLast({ ...streaming, streaming: false, error: event.error }) }
      // A message that failed before it said anything still says why.
      if (event.error) return { ...transcript, items: [...items, { kind: 'assistant', text: '', thinking: '', error: event.error, streaming: false }] }
      return transcript
    }
    case 'tool_start':
      return { ...transcript, items: [...items, { kind: 'tool', id: event.id, name: event.name, summary: event.summary, status: 'running', output: '' }] }
    case 'tool_end':
      return {
        ...transcript,
        items: update(
          (item) => item.kind === 'tool' && item.id === event.id,
          (item) => ({ ...item, status: event.isError ? 'error' : 'done', output: event.output }) as PiTranscriptItem,
        ),
      }
    case 'approval': {
      // Asked about a call already shown, the question goes with it; pi reports a call as started before it asks.
      const approval = { requestId: event.requestId, answer: 'pending' as const }
      if (items.some((item) => item.kind === 'tool' && item.id === event.toolCallId)) {
        return { ...transcript, items: update((item) => item.kind === 'tool' && item.id === event.toolCallId, (item) => ({ ...item, approval }) as PiTranscriptItem) }
      }
      return { ...transcript, items: [...items, { kind: 'approval', tool: event.tool, summary: event.summary, ...approval }] }
    }
    case 'approval_done': {
      const answer: PiApprovalState = event.allowed ? 'allowed' : 'denied'
      return {
        ...transcript,
        items: items.map((item): PiTranscriptItem => {
          if (item.kind === 'approval' && item.requestId === event.requestId) return { ...item, answer }
          if (item.kind === 'tool' && item.approval?.requestId === event.requestId) return { ...item, approval: { ...item.approval, answer } }
          return item
        }),
      }
    }
    case 'notice':
      return { ...transcript, items: [...items, { kind: 'notice', text: event.text, tone: event.tone }] }
    case 'settled': {
      // Whatever was still going is over: a message left open, a tool that never reported back.
      const closed = items.map((item): PiTranscriptItem => {
        if (item.kind === 'assistant' && item.streaming) return { ...item, streaming: false }
        if (item.kind === 'tool' && item.status === 'running') return { ...item, status: 'error', output: item.output || (event.aborted ? 'Stopped.' : '') }
        return item
      })
      return { items: event.aborted ? [...closed, { kind: 'notice', text: 'Stopped.', tone: 'info' }] : closed, busy: false }
    }
  }
}
