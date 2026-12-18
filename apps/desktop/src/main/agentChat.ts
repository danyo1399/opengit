/**
 * Built-in agent chat: manages multiple persisted interactive sessions per
 * checkout on top of the black-box `AiBackend`. Session events are broadcast as
 * `chat:event` and session list changes as `chat:sessions`.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, promises as fs, writeFileSync } from 'node:fs'
import path from 'node:path'
import {
  applyAgentChatEvent,
  EMPTY_TRANSCRIPT,
  forkedSessionTitle,
  hasPendingApproval,
  isToolBlocked,
  requiresApproval,
  sanitizePersistedTranscript,
  toolSummary,
  type AgentAccessMode,
  type AgentApproval,
  type AgentAttachmentInfo,
  type AgentChatEvent,
  type AgentModelInfo,
  type AgentSessionInfo,
  type AgentSessionSummary,
  type AgentTranscript,
  type DetachedSessionOrigin,
} from '../shared/agentChat'
import type { AgentChatApi } from '../shared/api'
import { AI_PROMPT_OVERRIDE_KEYS, formatAiCustomInstructions } from '../shared/aiPrompts'
import {
  CHAT_MODEL_LAST_USED,
  CHAT_REASONING_EFFORT_LAST_USED,
  clampReasoningEffort,
  DEFAULT_AI_REASONING_EFFORT,
  effectiveAiReasoningEffort,
  isChatModelDisabled,
  isExplicitReasoningEffort,
  modelReasoningLevels,
  validReasoningEffort,
} from '../shared/settings'
import type { AiModelRef, AiPromptFeatureKey, AiReasoningEffort, AiSettings, AppEvents } from '../shared/types'
import { fallbackSessionMeta, parseAgentSessionMeta, SESSION_META_SYSTEM } from './ai'
import type { AgentChatSessionEvent, AgentChatSessionHandle, AiBackend, PreparedAttachments } from './aiBackend'
import { recordActivityError } from './activity'
import { logger } from './log'
import { broadcast } from './rpc'

const log = logger('chat')

interface StoredSessionMeta {
  id: string
  cwd: string
  title: string
  titleManual: boolean
  createdAt: number
  updatedAt: number
  archived: boolean
  unread: boolean
  model: AgentModelInfo | null
  reasoningEffort?: AiReasoningEffort
  piSessionFile?: string
  promptFeature?: AiPromptFeatureKey
  messageCount: number
  detached?: DetachedSessionOrigin
}

interface QueuedMessageEntry {
  id: string
  text: string
  attachments?: AgentAttachmentInfo[]
  message: string
  images?: PreparedAttachments['images']
}

interface LiveSession {
  id: string
  cwd: string
  normCwd: string
  committed: boolean
  title: string
  titleManual: boolean
  createdAt: number
  updatedAt: number
  archived: boolean
  unread: boolean
  handle: AgentChatSessionHandle
  transcript: AgentTranscript
  /** Messages queued to run sequentially once the active turn finishes. */
  queue: QueuedMessageEntry[]
  /** Queued messages promoted via Steer and awaiting backend delivery. */
  pendingSteers: QueuedMessageEntry[]
  /** Monotonically incremented on abort/dispose/error to cancel scheduled queue drains. */
  runToken: number
  /** Tools the user allowed for the rest of the session. */
  alwaysAllowed: Set<string>
  unsubscribe: () => void
  firstPromptText: string
  firstAttachmentNames: string[]
  promptFeature?: AiPromptFeatureKey
  reasoningEffortExplicit: boolean
  aiTitleAttempted: boolean
  disposed: boolean
}

interface PendingApproval {
  sessionId: string
  cwd: string
  tool: string
  resolve: (answer: AgentApproval) => void
}

export interface CreateAgentChatOptions {
  backend: AiBackend
  initialAccess?: AgentAccessMode
  initialSettings?: AiSettings
  /** Directory under the active profile where session metadata and transcripts are persisted. */
  storageDir?: () => string
  /** Optional resolver to locate the main checkout (and original branch) when a linked worktree is removed. */
  resolveMainCheckout?: (cwd: string) => Promise<{ mainCwd: string; branch?: string; worktreeName?: string } | null>
  /** Optional event broadcaster override (useful in unit tests outside Electron). */
  emitEvent?: <K extends 'chat:event' | 'chat:sessions' | 'chat:defaultModel' | 'chat:defaultReasoningEffort'>(event: K, payload: AppEvents[K]) => void
}

const ABORT_TIMEOUT_MS = 5_000

function normalizeCwd(cwd: string): string {
  const cleaned = cwd.replace(/\\/g, '/').replace(/\/+$/, '')
  return cleaned || '/'
}

function isSameOrSubpath(candidate: string, root: string): boolean {
  const normCandidate = normalizeCwd(candidate)
  const normRoot = normalizeCwd(root)
  if (normCandidate === normRoot) return true
  if (normRoot === '/') return normCandidate.startsWith('/')
  return normCandidate.startsWith(`${normRoot}/`)
}

/** Whether `target` is a folder of the machine still, as a workspace to run a session in has to be. */
async function pathIsDirectory(target: string): Promise<boolean> {
  try {
    const stat = await fs.stat(target)
    return stat.isDirectory()
  } catch {
    return false
  }
}

async function abortHandle(handle: AgentChatSessionHandle): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      handle.abort().catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ABORT_TIMEOUT_MS)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function countUserMessages(transcript: AgentTranscript): number {
  let count = 0
  for (const item of transcript.items) if (item.kind === 'user') count++
  return count
}

function parseStoredModel(raw: unknown): AgentModelInfo | null {
  if (!raw || typeof raw !== 'object') return null
  const item = raw as Record<string, unknown>
  const provider = typeof item.provider === 'string' ? item.provider.trim() : ''
  const id = typeof item.id === 'string' ? item.id.trim() : ''
  if (!provider || !id) return null
  const reasoningLevels = Array.isArray(item.reasoningLevels)
    ? item.reasoningLevels.map((level) => validReasoningEffort(level)).filter((level): level is AiReasoningEffort => Boolean(level))
    : undefined
  return {
    provider,
    ...(typeof item.providerName === 'string' && item.providerName.trim() ? { providerName: item.providerName.trim() } : {}),
    id,
    name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : id,
    images: Boolean(item.images),
    ...(typeof item.reasoning === 'boolean' ? { reasoning: item.reasoning } : {}),
    ...(reasoningLevels?.length ? { reasoningLevels } : {}),
  }
}

const VALID_PROMPT_FEATURES: ReadonlySet<string> = new Set(AI_PROMPT_OVERRIDE_KEYS.filter((key) => key !== 'global'))

function parsePromptFeature(raw: unknown): AiPromptFeatureKey | undefined {
  return typeof raw === 'string' && VALID_PROMPT_FEATURES.has(raw) ? (raw as AiPromptFeatureKey) : undefined
}

function parseStoredDetached(raw: unknown, fallbackAt: number): DetachedSessionOrigin | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const item = raw as Record<string, unknown>
  const cwd = typeof item.cwd === 'string' ? item.cwd.trim() : ''
  if (!cwd) return undefined
  const branch = typeof item.branch === 'string' && item.branch.trim() ? item.branch.trim() : undefined
  const worktreeName = typeof item.worktreeName === 'string' && item.worktreeName.trim() ? item.worktreeName.trim() : undefined
  const detachedAt = typeof item.detachedAt === 'number' && Number.isFinite(item.detachedAt) ? item.detachedAt : fallbackAt
  return {
    cwd,
    ...(branch ? { branch } : {}),
    ...(worktreeName ? { worktreeName } : {}),
    detachedAt,
  }
}

function parseStoredIndex(raw: unknown): StoredSessionMeta[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const parsed: StoredSessionMeta[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const item = entry as Record<string, unknown>
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    const cwd = typeof item.cwd === 'string' ? item.cwd.trim() : ''
    if (!id || !cwd || seen.has(id)) continue
    seen.add(id)
    const createdAt = typeof item.createdAt === 'number' && Number.isFinite(item.createdAt) ? item.createdAt : Date.now()
    const updatedAt = typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt) ? item.updatedAt : createdAt
    const reasoningEffort = validReasoningEffort(item.reasoningEffort)
    const detached = parseStoredDetached(item.detached, updatedAt)
    parsed.push({
      id,
      cwd,
      title: typeof item.title === 'string' && item.title.trim() ? item.title.trim() : 'New session',
      titleManual: Boolean(item.titleManual),
      createdAt,
      updatedAt,
      archived: detached ? true : Boolean(item.archived),
      unread: Boolean(item.unread),
      model: parseStoredModel(item.model),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(typeof item.piSessionFile === 'string' && item.piSessionFile.trim() ? { piSessionFile: item.piSessionFile.trim() } : {}),
      ...(parsePromptFeature(item.promptFeature) && parsePromptFeature(item.promptFeature) !== 'agentChat'
        ? { promptFeature: parsePromptFeature(item.promptFeature) }
        : {}),
      messageCount: typeof item.messageCount === 'number' && Number.isFinite(item.messageCount) ? Math.max(0, Math.floor(item.messageCount)) : 0,
      ...(detached ? { detached } : {}),
    })
  }
  return parsed
}

function parseStoredTranscript(raw: unknown): AgentTranscript {
  if (!raw || typeof raw !== 'object') return EMPTY_TRANSCRIPT
  const items = Array.isArray((raw as { items?: unknown }).items) ? ((raw as { items: AgentTranscript['items'] }).items) : []
  return sanitizePersistedTranscript({ items, busy: false })
}

function parseStoredState(raw: unknown): { lastModel: AiModelRef | null; lastReasoningEffort: AiReasoningEffort | null } {
  if (!raw || typeof raw !== 'object') return { lastModel: null, lastReasoningEffort: null }
  const obj = raw as { lastModel?: unknown; lastReasoningEffort?: unknown }
  const lastReasoningEffort = validReasoningEffort(obj.lastReasoningEffort) ?? null
  const candidate = obj.lastModel
  if (!candidate || typeof candidate !== 'object') return { lastModel: null, lastReasoningEffort }
  const { provider, id } = candidate as { provider?: unknown; id?: unknown }
  const cleanProvider = typeof provider === 'string' ? provider.trim() : ''
  const cleanId = typeof id === 'string' ? id.trim() : ''
  return {
    lastModel: cleanProvider && cleanId ? { provider: cleanProvider, id: cleanId } : null,
    lastReasoningEffort,
  }
}

export function createAgentChatApi(options: CreateAgentChatOptions): {
  api: AgentChatApi
  setAccess: (mode: AgentAccessMode) => void
  syncSettings: (ai: AiSettings) => Promise<void>
  flush: () => Promise<void>
  shutdown: () => void
} {
  let accessMode: AgentAccessMode = options.initialAccess ?? 'ask'
  let aiSettings: AiSettings | undefined = options.initialSettings
  const emitAppEvent = options.emitEvent ?? broadcast

  const records = new Map<string, StoredSessionMeta>()
  const liveSessions = new Map<string, Promise<LiveSession>>()
  const liveSessionCwds = new Map<string, string>()
  const resolvedLive = new Map<string, LiveSession>()
  const activeByCwd = new Map<string, string>()
  const approvals = new Map<string, PendingApproval>()
  const dirtyTranscripts = new Map<string, number>()
  let transcriptWriteSeq = 0
  let indexDirtySeq = 0
  let indexWriteSeq = 0
  let lastUsedModel: AiModelRef | null = null
  let lastUsedReasoningEffort: AiReasoningEffort | null = null
  let stateDirtySeq = 0
  let stateWriteSeq = 0
  let loadedPromise: Promise<void> | null = null
  let writeQueue: Promise<void> = Promise.resolve()
  let tempSeq = 0
  let closed = false

  function storagePaths(): { root: string; indexFile: string; stateFile: string; transcriptsDir: string; piDir: string } | null {
    const root = options.storageDir?.()
    if (!root) return null
    return {
      root,
      indexFile: path.join(root, 'index.json'),
      stateFile: path.join(root, 'state.json'),
      transcriptsDir: path.join(root, 'transcripts'),
      piDir: path.join(root, 'pi'),
    }
  }

  async function writeAtomic(target: string, content: string): Promise<void> {
    if (closed) return
    await fs.mkdir(path.dirname(target), { recursive: true })
    if (closed) return
    const tmp = `${target}.${process.pid}.${Date.now()}.${++tempSeq}.tmp`
    try {
      await fs.writeFile(tmp, content, 'utf8')
      if (closed) return
      await fs.rename(tmp, target)
    } catch (error) {
      if (!closed) throw error
    } finally {
      if (closed) await fs.rm(tmp, { force: true }).catch(() => undefined)
    }
  }

  function enqueueWrite(task: () => Promise<void>): void {
    writeQueue = writeQueue
      .then(async () => {
        if (closed) return
        await task()
      })
      .catch((error: unknown) => {
        if (!closed) {
          log.warn('could not persist chat session data', { error })
          recordActivityError({ label: 'Agent chat', detail: 'Persist session data', error })
        }
      })
  }

  function saveIndex(): void {
    const paths = storagePaths()
    if (!paths || closed) return
    const seq = ++indexWriteSeq
    indexDirtySeq = seq
    const snapshot = JSON.stringify([...records.values()], null, 2) + '\n'
    enqueueWrite(async () => {
      await writeAtomic(paths.indexFile, snapshot)
      if (!closed && indexDirtySeq === seq) indexDirtySeq = 0
    })
  }

  function saveTranscript(session: LiveSession): void {
    const paths = storagePaths()
    if (!paths || !session.committed || closed) return
    const seq = ++transcriptWriteSeq
    dirtyTranscripts.set(session.id, seq)
    const file = path.join(paths.transcriptsDir, `${session.id}.json`)
    const snapshot = JSON.stringify(session.transcript)
    enqueueWrite(async () => {
      if (!records.has(session.id)) {
        if (dirtyTranscripts.get(session.id) === seq) dirtyTranscripts.delete(session.id)
        return
      }
      await writeAtomic(file, snapshot)
      if (!closed && dirtyTranscripts.get(session.id) === seq) dirtyTranscripts.delete(session.id)
    })
  }

  function serializeState(): string {
    return `${JSON.stringify({ lastModel: lastUsedModel, ...(lastUsedReasoningEffort ? { lastReasoningEffort: lastUsedReasoningEffort } : {}) }, null, 2)}\n`
  }

  function saveState(): void {
    const paths = storagePaths()
    if (!paths || closed) return
    const seq = ++stateWriteSeq
    stateDirtySeq = seq
    const snapshot = serializeState()
    enqueueWrite(async () => {
      await writeAtomic(paths.stateFile, snapshot)
      if (!closed && stateDirtySeq === seq) stateDirtySeq = 0
    })
  }

  function preferredChatModelRef(ai: AiSettings | undefined = aiSettings): AiModelRef | null {
    if (!ai) return null
    if (ai.chatModel === CHAT_MODEL_LAST_USED) {
      return lastUsedModel ?? ai.defaultModel ?? null
    }
    return ai.chatModel ?? ai.defaultModel ?? null
  }

  function rememberLastModel(model: AgentModelInfo | null): void {
    if (!model) return
    const next: AiModelRef = { provider: model.provider, id: model.id }
    if (lastUsedModel && lastUsedModel.provider === next.provider && lastUsedModel.id === next.id) return
    lastUsedModel = next
    saveState()
    if (aiSettings?.chatModel === CHAT_MODEL_LAST_USED) {
      emitAppEvent('chat:defaultModel', { model })
    }
  }

  function preferredChatReasoningEffort(ai: AiSettings | undefined = aiSettings): AiReasoningEffort {
    if (!ai) return DEFAULT_AI_REASONING_EFFORT
    if (ai.chatReasoningEffort === CHAT_REASONING_EFFORT_LAST_USED) {
      return lastUsedReasoningEffort ?? effectiveAiReasoningEffort(ai)
    }
    if (isExplicitReasoningEffort(ai.chatReasoningEffort)) return ai.chatReasoningEffort
    return effectiveAiReasoningEffort(ai)
  }

  function rememberLastReasoningEffort(effort: AiReasoningEffort | undefined, model: AgentModelInfo | null): void {
    if (!model?.reasoning || !effort) return
    const valid = validReasoningEffort(effort)
    if (!valid || lastUsedReasoningEffort === valid) return
    lastUsedReasoningEffort = valid
    saveState()
    if (aiSettings?.chatReasoningEffort === CHAT_REASONING_EFFORT_LAST_USED) {
      emitAppEvent('chat:defaultReasoningEffort', { reasoningEffort: valid })
    }
  }

  function sessionReasoningEffort(session: LiveSession): AiReasoningEffort {
    return session.handle.reasoningEffort ?? clampReasoningEffort(preferredChatReasoningEffort(), modelReasoningLevels(session.handle.model))
  }

  async function ensureLoaded(): Promise<void> {
    if (!loadedPromise) {
      loadedPromise = (async () => {
        const paths = storagePaths()
        if (!paths) return
        try {
          const raw = JSON.parse(await fs.readFile(paths.indexFile, 'utf8')) as unknown
          for (const meta of parseStoredIndex(raw)) {
            records.set(meta.id, meta)
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            log.warn('chat session index unreadable; starting fresh', { error })
          }
        }
        try {
          const rawState = JSON.parse(await fs.readFile(paths.stateFile, 'utf8')) as unknown
          const parsed = parseStoredState(rawState)
          if (!lastUsedModel && parsed.lastModel) lastUsedModel = parsed.lastModel
          if (!lastUsedReasoningEffort && parsed.lastReasoningEffort) lastUsedReasoningEffort = parsed.lastReasoningEffort
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            log.warn('chat state unreadable; starting fresh', { error })
          }
        }
        if (!lastUsedModel && records.size > 0) {
          let latest: StoredSessionMeta | null = null
          for (const meta of records.values()) {
            if (!meta.model) continue
            if (!latest || meta.updatedAt > latest.updatedAt || (meta.updatedAt === latest.updatedAt && meta.createdAt > latest.createdAt)) {
              latest = meta
            }
          }
          if (latest?.model) {
            lastUsedModel = { provider: latest.model.provider, id: latest.model.id }
          }
        }
        if (!lastUsedReasoningEffort && records.size > 0) {
          let latestEffort: StoredSessionMeta | null = null
          for (const meta of records.values()) {
            if (!meta.model?.reasoning || !meta.reasoningEffort) continue
            if (
              !latestEffort ||
              meta.updatedAt > latestEffort.updatedAt ||
              (meta.updatedAt === latestEffort.updatedAt && meta.createdAt > latestEffort.createdAt)
            ) {
              latestEffort = meta
            }
          }
          if (latestEffort?.reasoningEffort) {
            lastUsedReasoningEffort = latestEffort.reasoningEffort
          }
        }
      })()
    }
    await loadedPromise
  }

  function piRelativePath(handle: AgentChatSessionHandle): string | undefined {
    const paths = storagePaths()
    if (!paths || !handle.sessionFile) return undefined
    const rel = path.relative(paths.piDir, handle.sessionFile)
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : path.basename(handle.sessionFile)
  }

  function syncRecord(session: LiveSession): void {
    if (!session.committed) return
    const existing = records.get(session.id)
    const piSessionFile = piRelativePath(session.handle) ?? existing?.piSessionFile
    const reasoningEffort = session.handle.reasoningEffort ?? existing?.reasoningEffort
    records.set(session.id, {
      id: session.id,
      cwd: session.cwd,
      title: session.title,
      titleManual: session.titleManual,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      archived: session.archived,
      unread: session.unread,
      model: session.handle.model ?? existing?.model ?? null,
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(piSessionFile ? { piSessionFile } : {}),
      ...(session.promptFeature && session.promptFeature !== 'agentChat' ? { promptFeature: session.promptFeature } : {}),
      messageCount: countUserMessages(session.transcript),
    })
  }

  function summaryOfRecord(meta: StoredSessionMeta): AgentSessionSummary {
    const live = resolvedLive.get(meta.id)
    if (live && !live.disposed) {
      const reasoningEffort = live.handle.reasoningEffort ?? meta.reasoningEffort
      return {
        id: live.id,
        cwd: live.cwd,
        title: live.title,
        titleManual: live.titleManual,
        createdAt: live.createdAt,
        updatedAt: live.updatedAt,
        archived: live.archived,
        unread: live.unread,
        busy: live.transcript.busy,
        waitingApproval: hasPendingApproval(live.transcript),
        model: live.handle.model ?? meta.model,
        ...(reasoningEffort ? { reasoningEffort } : {}),
        messageCount: countUserMessages(live.transcript),
      }
    }
    return {
      id: meta.id,
      cwd: meta.cwd,
      title: meta.title,
      titleManual: meta.titleManual,
      createdAt: meta.createdAt,
      updatedAt: meta.updatedAt,
      archived: meta.archived,
      unread: meta.unread,
      busy: false,
      waitingApproval: false,
      model: meta.model,
      ...(meta.reasoningEffort ? { reasoningEffort: meta.reasoningEffort } : {}),
      messageCount: meta.messageCount,
      ...(meta.detached ? { detached: meta.detached } : {}),
    }
  }

  function summariesForCwd(cwd: string): AgentSessionSummary[] {
    const norm = normalizeCwd(cwd)
    const list: AgentSessionSummary[] = []
    for (const meta of records.values()) {
      if (normalizeCwd(meta.cwd) === norm) list.push(summaryOfRecord(meta))
    }
    list.sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt)
    return list
  }

  function broadcastSessions(cwd: string): void {
    emitAppEvent('chat:sessions', { cwd, sessions: summariesForCwd(cwd) })
  }

  async function generateAiTitle(session: LiveSession): Promise<void> {
    const model = session.handle.model
    if (!model || closed || session.disposed || session.titleManual || !records.has(session.id)) return
    const prompt = session.firstPromptText.trim()
    const attachments = session.firstAttachmentNames
    if (!prompt && attachments.length === 0) return
    const fallback = fallbackSessionMeta(prompt, attachments, [], false)
    const parts = [
      'Generate sessionName only (omit branchName).',
      prompt ? `Prompt:\n${prompt.slice(0, 2000)}` : '',
      attachments.length > 0 ? `Attached files: ${attachments.join(', ')}` : '',
    ].filter(Boolean)
    try {
      const result = await options.backend.complete({
        system: SESSION_META_SYSTEM,
        prompt: parts.join('\n\n'),
        model: { provider: model.provider, id: model.id },
        reasoningEffort: 'off',
        timeoutMs: 15_000,
      })
      if (closed || session.disposed || session.titleManual || !records.has(session.id)) return
      const parsed = parseAgentSessionMeta(result.text, fallback, [], false)
      if (parsed.sessionName && parsed.sessionName !== session.title) {
        session.title = parsed.sessionName
        syncRecord(session)
        saveIndex()
        broadcastSessions(session.cwd)
      }
    } catch {
      // Naming is best-effort; keep the immediate local fallback title on failure.
    }
  }

  /** Fold `event` into the session's transcript and tell the windows. */
  function emit(session: LiveSession, event: AgentChatEvent): void {
    if (session.disposed) return
    const stamped: AgentChatEvent = event.at === undefined ? { ...event, at: Date.now() } : event
    if (stamped.type !== 'text' && stamped.type !== 'thinking') {
      const level = (stamped.type === 'notice' && stamped.tone === 'error') || (stamped.type === 'message_end' && stamped.error) ? 'warn' : 'debug'
      log[level](`event ${stamped.type}`, { cwd: session.cwd, sessionId: session.id, event: stamped })
    }
    session.transcript = applyAgentChatEvent(session.transcript, stamped)

    if (stamped.type === 'user') {
      if (!session.committed) {
        session.committed = true
        session.firstPromptText = stamped.text
        session.firstAttachmentNames = (stamped.attachments ?? []).map((item) => item.name)
        if (!session.titleManual) {
          session.title = fallbackSessionMeta(stamped.text, session.firstAttachmentNames, [], false).sessionName || 'New session'
        }
      }
      session.updatedAt = stamped.at ?? Date.now()
      session.unread = false
      syncRecord(session)
      saveIndex()
      saveTranscript(session)
      broadcastSessions(session.cwd)
    }

    emitAppEvent('chat:event', { cwd: session.cwd, sessionId: session.id, event: stamped })

    if (stamped.type === 'settled') {
      denyPending(session.id)
      session.updatedAt = stamped.at ?? Date.now()
      if (session.committed) {
        if (!stamped.aborted) session.unread = true
        syncRecord(session)
        saveIndex()
        saveTranscript(session)
        broadcastSessions(session.cwd)
        if (!stamped.aborted && !session.titleManual && !session.aiTitleAttempted) {
          session.aiTitleAttempted = true
          void generateAiTitle(session)
        }
      }
    } else if (stamped.type === 'approval' || stamped.type === 'approval_done') {
      if (session.committed) {
        session.updatedAt = stamped.at ?? Date.now()
        syncRecord(session)
        broadcastSessions(session.cwd)
        if (stamped.type === 'approval_done') saveTranscript(session)
      }
    } else if (stamped.type === 'message_end' || stamped.type === 'tool_end' || stamped.type === 'notice') {
      if (session.committed) {
        session.updatedAt = stamped.at ?? Date.now()
        syncRecord(session)
        saveTranscript(session)
      }
    }
  }

  function dispatchPrompt(session: LiveSession, entry: QueuedMessageEntry): void {
    const model = session.handle.model
    session.handle.prompt(entry.message, entry.images).catch((error: unknown) => {
      if (session.disposed) return
      log.error('prompt failed', { cwd: session.cwd, sessionId: session.id, model, error })
      recordActivityError({ scope: session.cwd ? 'repository' : 'application', repoPath: session.cwd || null, label: 'Agent chat', detail: session.title || 'Prompt', error })
      session.runToken++
      session.queue.length = 0
      session.pendingSteers.length = 0
      emit(session, { type: 'notice', tone: 'error', text: error instanceof Error ? error.message : String(error) })
      emit(session, { type: 'settled', aborted: false })
    })
  }

  function handleBackendEvent(session: LiveSession, event: AgentChatSessionEvent): void {
    if (session.disposed) return
    if (event.type === 'steer_delivered') {
      const delivered = session.pendingSteers.shift()
      if (!delivered) return
      emit(session, { type: 'queued_removed', id: delivered.id })
      emit(session, { type: 'user', text: delivered.text, attachments: delivered.attachments })
      return
    }
    if (event.type === 'settled') {
      if (event.aborted) {
        session.runToken++
        session.queue.length = 0
        session.pendingSteers.length = 0
        emit(session, event)
        return
      }
      if (session.pendingSteers.length > 0) {
        session.queue.unshift(...session.pendingSteers.splice(0))
        session.handle.clearQueue?.()
      }
      if (session.queue.length > 0) {
        const next = session.queue.shift()!
        emit(session, { type: 'queued_removed', id: next.id })
        emit(session, { type: 'user', text: next.text, attachments: next.attachments })
        const token = session.runToken
        queueMicrotask(() => {
          if (session.disposed || session.runToken !== token) return
          dispatchPrompt(session, next)
        })
        return
      }
    }
    emit(session, event)
  }

  /** Ask the user about a tool call, and wait for the answer. */
  function askUser(session: LiveSession, toolCallId: string, tool: string, summary: string): Promise<AgentApproval> {
    const requestId = randomUUID()
    return new Promise<AgentApproval>((resolve) => {
      approvals.set(requestId, {
        sessionId: session.id,
        cwd: session.cwd,
        tool,
        resolve: (answer) => {
          approvals.delete(requestId)
          emit(session, { type: 'approval_done', requestId, allowed: answer !== 'deny' })
          resolve(answer)
        },
      })
      emit(session, { type: 'approval', requestId, toolCallId, tool, summary })
    })
  }

  /** Deny every tool call of a session that still waits, as happens when its run stops. */
  function denyPending(sessionId: string): void {
    for (const pending of [...approvals.values()]) if (pending.sessionId === sessionId) pending.resolve('deny')
  }

  /** Allow every tool call currently waiting, as when switching to full access. */
  function allowPending(): void {
    for (const pending of [...approvals.values()]) pending.resolve('once')
  }

  /** Deny every tool call currently waiting, as when switching to read-only mode. */
  function denyAllPending(): void {
    for (const pending of [...approvals.values()]) pending.resolve('deny')
  }

  async function startLiveSession(params: {
    id: string
    cwd: string
    committed: boolean
    title: string
    titleManual: boolean
    createdAt: number
    updatedAt: number
    archived: boolean
    unread: boolean
    transcript: AgentTranscript
    preferredModel?: AiModelRef | null
    reasoningEffort?: AiReasoningEffort | null
    piSessionFile?: string
    /** Absolute path of a session file whose history the new session starts from. */
    forkFrom?: string
    promptFeature?: AiPromptFeatureKey
  }): Promise<LiveSession> {
    const paths = storagePaths()
    const resolvedPiFile = paths && params.piSessionFile ? path.join(paths.piDir, params.piSessionFile) : undefined
    const promptFeature = params.promptFeature
    const appendSystemPrompt = formatAiCustomInstructions(aiSettings?.promptOverrides, promptFeature ?? 'agentChat')
    const requestedEffort =
      params.reasoningEffort ??
      ((resolvedPiFile && existsSync(resolvedPiFile)) || Boolean(params.forkFrom) ? undefined : preferredChatReasoningEffort())
    log.info('starting session', { cwd: params.cwd, sessionId: params.id, committed: params.committed })
    let session: LiveSession | null = null
    const handle = await options.backend.createChatSession({
      cwd: params.cwd,
      preferredModel: params.preferredModel ?? preferredChatModelRef(),
      ...(requestedEffort ? { reasoningEffort: requestedEffort } : {}),
      ...(appendSystemPrompt ? { appendSystemPrompt } : {}),
      ...(paths ? { sessionDir: paths.piDir, sessionId: params.id } : {}),
      ...(params.forkFrom ? { forkFrom: params.forkFrom } : {}),
      ...(resolvedPiFile && existsSync(resolvedPiFile) ? { sessionFile: resolvedPiFile } : {}),
      readOnly: accessMode === 'readonly',
      beforeToolCall: async (call) => {
        if (!session || session.disposed) return undefined
        if (isToolBlocked(call.toolName, accessMode)) {
          return { block: true, reason: `Tool "${call.toolName}" is not available in read-only mode.` }
        }
        if (!requiresApproval(call.toolName, accessMode) || session.alwaysAllowed.has(call.toolName)) return undefined
        const answer = await askUser(session, call.toolCallId, call.toolName, toolSummary(call.toolName, call.input))
        if (answer === 'always') session.alwaysAllowed.add(call.toolName)
        return answer === 'deny' ? { block: true, reason: 'The user did not allow this.' } : undefined
      },
    })

    const created: LiveSession = {
      id: params.id,
      cwd: params.cwd,
      normCwd: normalizeCwd(params.cwd),
      committed: params.committed,
      title: params.title,
      titleManual: params.titleManual,
      createdAt: params.createdAt,
      updatedAt: params.updatedAt,
      archived: params.archived,
      unread: params.unread,
      handle,
      transcript: params.transcript,
      queue: [],
      pendingSteers: [],
      runToken: 0,
      alwaysAllowed: new Set(),
      unsubscribe: () => undefined,
      firstPromptText: '',
      firstAttachmentNames: [],
      ...(promptFeature && promptFeature !== 'agentChat' ? { promptFeature } : {}),
      reasoningEffortExplicit: Boolean(params.reasoningEffort),
      aiTitleAttempted: params.committed,
      disposed: false,
    }
    created.unsubscribe = handle.subscribe((event) => handleBackendEvent(created, event))
    session = created
    resolvedLive.set(created.id, created)
    log.info('session started', { cwd: params.cwd, sessionId: created.id, model: handle.model })
    return created
  }

  async function loadTranscriptFromDisk(id: string): Promise<AgentTranscript> {
    const paths = storagePaths()
    if (!paths) return EMPTY_TRANSCRIPT
    try {
      const raw = JSON.parse(await fs.readFile(path.join(paths.transcriptsDir, `${id}.json`), 'utf8')) as unknown
      return parseStoredTranscript(raw)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        log.warn('chat transcript unreadable; starting empty transcript', { sessionId: id, error })
      }
      return EMPTY_TRANSCRIPT
    }
  }

  function hydrateRecord(meta: StoredSessionMeta): Promise<LiveSession> {
    const existing = liveSessions.get(meta.id)
    if (existing) return existing
    const pending = (async () => {
      const transcript = await loadTranscriptFromDisk(meta.id)
      return startLiveSession({
        id: meta.id,
        cwd: meta.cwd,
        committed: true,
        title: meta.title,
        titleManual: meta.titleManual,
        createdAt: meta.createdAt,
        updatedAt: meta.updatedAt,
        archived: meta.archived,
        unread: meta.unread,
        transcript,
        preferredModel: meta.model ? { provider: meta.model.provider, id: meta.model.id } : null,
        reasoningEffort: meta.reasoningEffort,
        piSessionFile: meta.piSessionFile,
        promptFeature: meta.promptFeature,
      })
    })()
    pending.catch((error: unknown) => {
      log.error('session failed to hydrate', { sessionId: meta.id, cwd: meta.cwd, error })
      recordActivityError({ scope: meta.cwd ? 'repository' : 'application', repoPath: meta.cwd || null, label: 'Agent chat', detail: 'Hydrate session', error })
      liveSessions.delete(meta.id)
      liveSessionCwds.delete(meta.id)
      resolvedLive.delete(meta.id)
    })
    liveSessions.set(meta.id, pending)
    liveSessionCwds.set(meta.id, meta.cwd)
    return pending
  }

  function createDraft(
    cwd: string,
    model?: AiModelRef | null,
    promptFeature?: AiPromptFeatureKey,
    reasoningEffort?: AiReasoningEffort | null,
  ): Promise<LiveSession> {
    const id = randomUUID()
    const now = Date.now()
    const pending = startLiveSession({
      id,
      cwd,
      committed: false,
      title: 'New session',
      titleManual: false,
      createdAt: now,
      updatedAt: now,
      archived: false,
      unread: false,
      transcript: EMPTY_TRANSCRIPT,
      preferredModel: model,
      reasoningEffort,
      promptFeature,
    })
    pending.catch((error: unknown) => {
      log.error('session failed to start', { cwd, sessionId: id, error })
      recordActivityError({ scope: cwd ? 'repository' : 'application', repoPath: cwd || null, label: 'Agent chat', detail: 'Start session', error })
      liveSessions.delete(id)
      liveSessionCwds.delete(id)
      resolvedLive.delete(id)
    })
    liveSessions.set(id, pending)
    liveSessionCwds.set(id, cwd)
    activeByCwd.set(normalizeCwd(cwd), id)
    return pending
  }

  async function detachedSessionInfo(meta: StoredSessionMeta): Promise<AgentSessionInfo> {
    const [transcript, models] = await Promise.all([loadTranscriptFromDisk(meta.id), options.backend.listChatModels()])
    return {
      id: meta.id,
      cwd: meta.cwd,
      title: meta.title,
      titleManual: meta.titleManual,
      createdAt: meta.createdAt,
      updatedAt: meta.updatedAt,
      archived: true,
      unread: meta.unread,
      transcript,
      model: meta.model,
      ...(meta.reasoningEffort ? { reasoningEffort: meta.reasoningEffort } : {}),
      models,
      ...(meta.detached ? { detached: meta.detached } : {}),
    }
  }

  async function resolveSession(cwd: string, sessionId?: string, createIfMissing = true): Promise<LiveSession | null> {
    await ensureLoaded()
    const norm = normalizeCwd(cwd)
    if (sessionId) {
      const live = liveSessions.get(sessionId)
      if (live) {
        const s = await live
        activeByCwd.set(norm, s.id)
        return s
      }
      const meta = records.get(sessionId)
      if (!meta) throw new Error('Chat session not found.')
      if (meta.detached) {
        if (!createIfMissing) return null
        throw new Error('This session is detached from a removed worktree. Fork it to a live checkout to continue.')
      }
      const s = await hydrateRecord(meta)
      activeByCwd.set(norm, s.id)
      return s
    }

    const activeId = activeByCwd.get(norm)
    if (activeId) {
      const live = liveSessions.get(activeId)
      if (live) return live
      const meta = records.get(activeId)
      if (meta?.detached) {
        activeByCwd.delete(norm)
      } else if (meta) {
        return hydrateRecord(meta)
      }
    }

    if (!createIfMissing) return null
    return createDraft(cwd)
  }

  async function info(session: LiveSession): Promise<AgentSessionInfo> {
    const models = await options.backend.listChatModels()
    return {
      id: session.id,
      cwd: session.cwd,
      title: session.title,
      titleManual: session.titleManual,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      archived: session.archived,
      unread: session.unread,
      transcript: session.transcript,
      model: session.handle.model,
      reasoningEffort: sessionReasoningEffort(session),
      models,
    }
  }

  function disposeSession(session: LiveSession): void {
    if (session.disposed) return
    session.disposed = true
    session.runToken++
    session.queue.length = 0
    session.pendingSteers.length = 0
    denyPending(session.id)
    session.unsubscribe()
    session.handle.dispose()
    liveSessionCwds.delete(session.id)
    resolvedLive.delete(session.id)
  }

  /** Abort any in-flight turn/tool approval and dispose `session` cleanly. */
  async function stopLiveSession(session: LiveSession, emitSettled: boolean): Promise<void> {
    if (session.disposed) return
    session.runToken++
    const wasBusy =
      session.transcript.busy ||
      session.handle.isStreaming ||
      session.queue.length > 0 ||
      session.pendingSteers.length > 0
    session.queue.length = 0
    session.pendingSteers.length = 0
    // Deny pending tool approvals before aborting so a waiting tool_call hook cannot deadlock handle.abort().
    denyPending(session.id)
    if (session.handle.isStreaming) {
      await abortHandle(session.handle)
    }
    if (!session.disposed && emitSettled && wasBusy && session.transcript.busy) {
      emit(session, { type: 'settled', aborted: true })
    }
    disposeSession(session)
    liveSessions.delete(session.id)
    liveSessionCwds.delete(session.id)
    if (activeByCwd.get(session.normCwd) === session.id) activeByCwd.delete(session.normCwd)
  }

  function collectMatchingSessionIds(cwd: string): { ids: Set<string>; affectedCwds: Map<string, string> } {
    const ids = new Set<string>()
    const affectedCwds = new Map<string, string>([[normalizeCwd(cwd), cwd]])
    for (const live of resolvedLive.values()) {
      if (!isSameOrSubpath(live.cwd, cwd)) continue
      ids.add(live.id)
      affectedCwds.set(live.normCwd, live.cwd)
    }
    for (const [id, sessionCwd] of liveSessionCwds.entries()) {
      if (!isSameOrSubpath(sessionCwd, cwd)) continue
      ids.add(id)
      affectedCwds.set(normalizeCwd(sessionCwd), sessionCwd)
    }
    return { ids, affectedCwds }
  }

  async function stopMatchingLiveSessions(cwd: string): Promise<Map<string, string>> {
    const { ids, affectedCwds } = collectMatchingSessionIds(cwd)
    const pendingStops: Promise<void>[] = []
    for (const id of ids) {
      const livePromise = liveSessions.get(id)
      const resolved = resolvedLive.get(id)
      liveSessions.delete(id)
      liveSessionCwds.delete(id)
      if (livePromise) {
        pendingStops.push(
          livePromise
            .then((live) => stopLiveSession(live, true))
            .catch(() => undefined),
        )
      } else if (resolved) {
        pendingStops.push(stopLiveSession(resolved, true))
      }
    }
    for (const [normCwd, activeId] of [...activeByCwd.entries()]) {
      if (isSameOrSubpath(normCwd, cwd) || ids.has(activeId)) activeByCwd.delete(normCwd)
    }
    await Promise.all(pendingStops)
    return affectedCwds
  }

  async function defaultChatModel(chatModels?: AgentModelInfo[]): Promise<AgentModelInfo | null> {
    const models = chatModels ?? (await options.backend.listChatModels())
    const candidates: Array<AiModelRef | null | undefined> = [preferredChatModelRef(), aiSettings?.defaultModel]
    for (const ref of candidates) {
      if (!ref) continue
      if (aiSettings && isChatModelDisabled(aiSettings, ref)) continue
      const match = models.find((model) => model.provider === ref.provider && model.id === ref.id)
      if (match) return match
    }
    return models[0] ?? null
  }

  const api: AgentChatApi = {
    list: async (cwd) => {
      await ensureLoaded()
      const models = await options.backend.listChatModels()
      const defaultModel = await defaultChatModel(models)
      return {
        cwd,
        sessions: summariesForCwd(cwd),
        defaultModel,
        defaultReasoningEffort: preferredChatReasoningEffort(),
        models,
      }
    },

    listRunning: async () => {
      await ensureLoaded()
      const running: AgentSessionSummary[] = []
      for (const live of resolvedLive.values()) {
        if (live.disposed || !live.transcript.busy) continue
        running.push(
          summaryOfRecord(
            records.get(live.id) ?? {
              id: live.id,
              cwd: live.cwd,
              title: live.title,
              titleManual: live.titleManual,
              createdAt: live.createdAt,
              updatedAt: live.updatedAt,
              archived: live.archived,
              unread: live.unread,
              model: live.handle.model,
              ...(live.handle.reasoningEffort ? { reasoningEffort: live.handle.reasoningEffort } : {}),
              messageCount: countUserMessages(live.transcript),
            },
          ),
        )
      }
      running.sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt)
      return running
    },

    open: async (cwd, sessionId) => {
      await ensureLoaded()
      if (sessionId) {
        const meta = records.get(sessionId)
        if (meta?.detached) return detachedSessionInfo(meta)
      }
      const session = await resolveSession(cwd, sessionId, true)
      return info(session!)
    },

    create: async (cwd, model, createOptions) => {
      await ensureLoaded()
      const created = await createDraft(cwd, model, createOptions?.promptFeature, createOptions?.reasoningEffort)
      return info(created)
    },

    fork: async (cwd, sessionId, forkOptions = {}) => {
      await ensureLoaded()
      if (closed) throw new Error('Chat sessions cannot be stored.')
      const paths = storagePaths()
      if (!paths) throw new Error('Chat sessions cannot be stored.')
      const meta = records.get(sessionId)
      if (!meta) throw new Error('Chat session not found.')
      const livePromise = liveSessions.get(sessionId)
      const live = livePromise ? await livePromise.catch(() => null) : (resolvedLive.get(sessionId) ?? null)
      if (
        live &&
        !live.disposed &&
        (live.transcript.busy || live.handle.isStreaming || live.queue.length > 0 || live.pendingSteers.length > 0)
      ) {
        throw new Error('Stop the run before forking this session.')
      }
      // The history pi keeps is what a fork can be made of; the transcript alone is only its rendering.
      const sourceFile = live?.handle.sessionFile ?? (meta.piSessionFile ? path.join(paths.piDir, meta.piSessionFile) : undefined)
      if (!sourceFile || !existsSync(sourceFile)) throw new Error('This session has nothing saved to fork yet.')
      const targetCwd = (forkOptions.cwd ?? cwd).trim() || meta.cwd
      if (!targetCwd) throw new Error('Choose the workspace to fork into.')
      if (!(await pathIsDirectory(targetCwd))) throw new Error('The workspace folder no longer exists.')
      const sourceTranscript =
        live && !live.disposed ? sanitizePersistedTranscript(live.transcript) : await loadTranscriptFromDisk(sessionId)
      const id = randomUUID()
      const now = Date.now()
      const requestedTitle = (forkOptions.title ?? '').trim().replace(/\s+/g, ' ').slice(0, 80)
      const title = requestedTitle || forkedSessionTitle(meta.title)
      const transcriptFile = path.join(paths.transcriptsDir, `${id}.json`)
      // Written before the session starts so that opening the fork at once finds its history.
      await writeAtomic(transcriptFile, JSON.stringify(sourceTranscript))
      if (closed) {
        await fs.rm(transcriptFile, { force: true }).catch(() => undefined)
        throw new Error('Chat sessions cannot be stored.')
      }
      const pending = startLiveSession({
        id,
        cwd: targetCwd,
        committed: true,
        title,
        titleManual: Boolean(requestedTitle),
        createdAt: now,
        updatedAt: now,
        archived: false,
        unread: false,
        transcript: sourceTranscript,
        preferredModel: meta.model ? { provider: meta.model.provider, id: meta.model.id } : null,
        reasoningEffort: meta.reasoningEffort,
        promptFeature: meta.promptFeature,
        forkFrom: sourceFile,
      })
      liveSessions.set(id, pending)
      liveSessionCwds.set(id, targetCwd)
      let forked: LiveSession
      try {
        forked = await pending
      } catch (error) {
        liveSessions.delete(id)
        liveSessionCwds.delete(id)
        resolvedLive.delete(id)
        await fs.rm(transcriptFile, { force: true }).catch(() => undefined)
        throw error
      }
      if (closed || forked.disposed) {
        liveSessions.delete(id)
        liveSessionCwds.delete(id)
        disposeSession(forked)
        await fs.rm(transcriptFile, { force: true }).catch(() => undefined)
        if (forked.handle.sessionFile) await fs.rm(forked.handle.sessionFile, { force: true }).catch(() => undefined)
        throw new Error('Chat sessions cannot be stored.')
      }
      activeByCwd.set(normalizeCwd(targetCwd), id)
      log.info('session forked', { from: { cwd: meta.cwd, sessionId }, to: { cwd: targetCwd, sessionId: id } })
      syncRecord(forked)
      saveIndex()
      broadcastSessions(meta.cwd)
      if (normalizeCwd(targetCwd) !== normalizeCwd(meta.cwd)) broadcastSessions(targetCwd)
      const record = records.get(id)
      if (!record) throw new Error('The forked session could not be stored.')
      return summaryOfRecord(record)
    },

    prompt: async (cwd, text, attachments = [], sessionId) => {
      const session = (await resolveSession(cwd, sessionId, true))!
      const model = session.handle.model
      if (!model) throw new Error('No AI model is configured. Add a provider and model in Preferences › AI.')
      // Read before anything is shown, so that a file that cannot be read leaves the message unsent.
      const read = attachments.length ? await session.handle.prepareAttachments(attachments) : null
      const images = read?.images.length ? read.images : undefined
      if (images && !model.images) throw new Error(`${model.name} cannot be given images. Pick a model that can, or take the images off.`)
      rememberLastModel(model)
      rememberLastReasoningEffort(session.handle.reasoningEffort, model)
      const message = read ? `${read.text}${text}` : text
      const entry: QueuedMessageEntry = {
        id: randomUUID(),
        text,
        attachments: read?.shown,
        message,
        images,
      }
      if (session.handle.isStreaming || session.transcript.busy) {
        session.queue.push(entry)
        emit(session, { type: 'queued', id: entry.id, text: entry.text, attachments: entry.attachments })
        return
      }
      emit(session, { type: 'user', text: entry.text, attachments: entry.attachments })
      // The run is reported by its events; the call returns once it has started.
      dispatchPrompt(session, entry)
    },

    steerQueued: async (cwd, queueId, sessionId) => {
      const session = await resolveSession(cwd, sessionId, false)
      if (!session || session.disposed) return
      const idx = session.queue.findIndex((item) => item.id === queueId)
      if (idx < 0) return
      const [entry] = session.queue.splice(idx, 1)
      if (session.handle.isStreaming) {
        session.pendingSteers.push(entry)
        emit(session, { type: 'queued_steering', id: entry.id })
        try {
          await session.handle.steer(entry.message, entry.images)
        } catch (error) {
          const pendingIdx = session.pendingSteers.indexOf(entry)
          if (pendingIdx >= 0) {
            session.pendingSteers.splice(pendingIdx, 1)
            session.queue.splice(Math.min(idx, session.queue.length), 0, entry)
            emit(session, { type: 'queued_removed', id: entry.id })
            emit(session, { type: 'queued', id: entry.id, text: entry.text, attachments: entry.attachments })
          }
          throw error
        }
        // Race guard: if the run settled while `steer()` was awaiting, `steer_delivered` may never fire.
        if (!session.handle.isStreaming && session.pendingSteers.includes(entry) && !session.disposed) {
          const pendingIdx = session.pendingSteers.indexOf(entry)
          if (pendingIdx >= 0) session.pendingSteers.splice(pendingIdx, 1)
          session.handle.clearQueue?.()
          emit(session, { type: 'queued_removed', id: entry.id })
          emit(session, { type: 'user', text: entry.text, attachments: entry.attachments })
          dispatchPrompt(session, entry)
        }
        return
      }
      emit(session, { type: 'queued_removed', id: entry.id })
      emit(session, { type: 'user', text: entry.text, attachments: entry.attachments })
      dispatchPrompt(session, entry)
    },

    removeQueued: async (cwd, queueId, sessionId) => {
      const session = await resolveSession(cwd, sessionId, false)
      if (!session || session.disposed) return
      const idx = session.queue.findIndex((item) => item.id === queueId)
      if (idx < 0) return
      session.queue.splice(idx, 1)
      emit(session, { type: 'queued_removed', id: queueId })
    },

    abort: async (cwd, sessionId) => {
      const session = await resolveSession(cwd, sessionId, false)
      if (!session) return
      session.runToken++
      const hadQueued = session.queue.length > 0 || session.pendingSteers.length > 0
      session.queue.length = 0
      session.pendingSteers.length = 0
      denyPending(session.id)
      if (session.handle.isStreaming) {
        await session.handle.abort()
      } else if (session.transcript.busy || hadQueued) {
        emit(session, { type: 'settled', aborted: true })
      }
    },

    reset: async (cwd, sessionId) => {
      await ensureLoaded()
      const norm = normalizeCwd(cwd)
      const targetId = sessionId ?? activeByCwd.get(norm)
      if (targetId) {
        const old = liveSessions.get(targetId)
        if (old) {
          const loaded = await old.catch(() => null)
          if (loaded && !loaded.committed) {
            liveSessions.delete(targetId)
            liveSessionCwds.delete(targetId)
            disposeSession(loaded)
          }
        }
      }
      const next = await createDraft(cwd)
      return info(next)
    },

    setModel: async (cwd, provider, id, sessionId) => {
      await ensureLoaded()
      if (sessionId && records.get(sessionId)?.detached) {
        throw new Error('Detached sessions are read-only. Fork this session to a live checkout to change settings.')
      }
      const session = (await resolveSession(cwd, sessionId, true))!
      const updated = await session.handle.setModel(provider, id)
      rememberLastModel(updated)
      if (session.committed) {
        syncRecord(session)
        saveIndex()
        broadcastSessions(session.cwd)
      }
      return info(session)
    },

    setReasoningEffort: async (cwd, effort, sessionId) => {
      await ensureLoaded()
      if (sessionId && records.get(sessionId)?.detached) {
        throw new Error('Detached sessions are read-only. Fork this session to a live checkout to change settings.')
      }
      const valid = validReasoningEffort(effort)
      if (!valid) throw new Error(`Invalid reasoning effort: ${String(effort)}`)
      const session = (await resolveSession(cwd, sessionId, true))!
      session.reasoningEffortExplicit = true
      const updated = session.handle.setReasoningEffort
        ? session.handle.setReasoningEffort(valid)
        : clampReasoningEffort(valid, modelReasoningLevels(session.handle.model))
      rememberLastReasoningEffort(updated, session.handle.model)
      if (session.committed) {
        syncRecord(session)
        saveIndex()
        broadcastSessions(session.cwd)
      }
      return info(session)
    },

    rename: async (cwd, sessionId, title) => {
      await ensureLoaded()
      const trimmed = title.trim().replace(/\s+/g, ' ').slice(0, 80)
      if (!trimmed) throw new Error('Session name cannot be empty.')
      const livePromise = liveSessions.get(sessionId)
      const live = livePromise ? await livePromise.catch(() => null) : null
      if (live && !live.disposed) {
        live.title = trimmed
        live.titleManual = true
        if (live.committed) {
          syncRecord(live)
          saveIndex()
          broadcastSessions(live.cwd)
        }
        return summaryOfRecord(records.get(sessionId) ?? {
          id: live.id,
          cwd: live.cwd,
          title: live.title,
          titleManual: live.titleManual,
          createdAt: live.createdAt,
          updatedAt: live.updatedAt,
          archived: live.archived,
          unread: live.unread,
          model: live.handle.model,
          ...(live.handle.reasoningEffort ? { reasoningEffort: live.handle.reasoningEffort } : {}),
          messageCount: countUserMessages(live.transcript),
        })
      }
      const meta = records.get(sessionId)
      if (!meta) throw new Error('Chat session not found.')
      const updated: StoredSessionMeta = { ...meta, title: trimmed, titleManual: true }
      records.set(sessionId, updated)
      saveIndex()
      broadcastSessions(meta.cwd || cwd)
      return summaryOfRecord(updated)
    },

    setArchived: async (cwd, sessionId, archived) => {
      await ensureLoaded()
      const meta = records.get(sessionId)
      if (!meta) throw new Error('Chat session not found.')
      if (meta.detached && !archived) {
        throw new Error('Detached sessions stay archived. Fork this session to a live checkout to continue.')
      }
      const livePromise = liveSessions.get(sessionId)
      const live = livePromise ? await livePromise.catch(() => null) : null
      if (live && !live.disposed) {
        live.archived = archived
        if (live.committed) {
          syncRecord(live)
          saveIndex()
          broadcastSessions(live.cwd)
        }
      }
      const updated: StoredSessionMeta = { ...meta, archived }
      records.set(sessionId, updated)
      saveIndex()
      broadcastSessions(meta.cwd || cwd)
      return summaryOfRecord(updated)
    },

    setUnread: async (cwd, sessionId, unread) => {
      await ensureLoaded()
      const livePromise = liveSessions.get(sessionId)
      const live = livePromise ? await livePromise.catch(() => null) : null
      if (live && !live.disposed) {
        live.unread = unread
        if (live.committed) {
          syncRecord(live)
          saveIndex()
          broadcastSessions(live.cwd)
        }
      }
      const meta = records.get(sessionId)
      if (!meta) throw new Error('Chat session not found.')
      const updated: StoredSessionMeta = { ...meta, unread }
      records.set(sessionId, updated)
      saveIndex()
      broadcastSessions(meta.cwd || cwd)
      return summaryOfRecord(updated)
    },

    delete: async (cwd, sessionId) => {
      await ensureLoaded()
      const norm = normalizeCwd(cwd)
      const livePromise = liveSessions.get(sessionId)
      const resolved = resolvedLive.get(sessionId)
      liveSessions.delete(sessionId)
      liveSessionCwds.delete(sessionId)
      if (livePromise) {
        const live = await livePromise.catch(() => null)
        if (live) await stopLiveSession(live, true)
      } else if (resolved) {
        await stopLiveSession(resolved, true)
      }
      const existing = records.get(sessionId)
      records.delete(sessionId)
      dirtyTranscripts.delete(sessionId)
      if (activeByCwd.get(norm) === sessionId) activeByCwd.delete(norm)
      saveIndex()

      const paths = storagePaths()
      if (paths) {
        enqueueWrite(async () => {
          await fs.rm(path.join(paths.transcriptsDir, `${sessionId}.json`), { force: true }).catch(() => undefined)
          if (existing?.piSessionFile) {
            await fs.rm(path.join(paths.piDir, existing.piSessionFile), { force: true }).catch(() => undefined)
          }
        })
        await writeQueue
      }
      broadcastSessions(existing?.cwd || cwd)
    },

    stopForCwd: async (cwd) => {
      await ensureLoaded()
      const affectedCwds = await stopMatchingLiveSessions(cwd)
      for (const meta of records.values()) {
        if (isSameOrSubpath(meta.cwd, cwd)) affectedCwds.set(normalizeCwd(meta.cwd), meta.cwd)
      }
      for (const targetCwd of affectedCwds.values()) broadcastSessions(targetCwd)
    },

    deleteForCwd: async (cwd, deleteOptions) => {
      await ensureLoaded()
      const affectedCwds = await stopMatchingLiveSessions(cwd)
      const matching: StoredSessionMeta[] = []
      for (const meta of records.values()) {
        if (!isSameOrSubpath(meta.cwd, cwd)) continue
        affectedCwds.set(normalizeCwd(meta.cwd), meta.cwd)
        matching.push(meta)
      }

      if (matching.length > 0) {
        let targetMainCwd: string | null = null
        let resolvedBranch = deleteOptions?.branch?.trim() || undefined
        let resolvedWorktreeName = deleteOptions?.worktreeName?.trim() || undefined

        const explicitMain = deleteOptions?.mainCwd?.trim()
        if (explicitMain && !isSameOrSubpath(explicitMain, cwd) && (await pathIsDirectory(explicitMain))) {
          targetMainCwd = explicitMain
        }

        if (!targetMainCwd && options.resolveMainCheckout) {
          const resolved = await options.resolveMainCheckout(cwd).catch(() => null)
          const candidate = resolved?.mainCwd?.trim()
          if (candidate && !isSameOrSubpath(candidate, cwd) && (await pathIsDirectory(candidate))) {
            targetMainCwd = candidate
            if (!resolvedBranch && resolved?.branch?.trim()) resolvedBranch = resolved.branch.trim()
            if (!resolvedWorktreeName && resolved?.worktreeName?.trim()) resolvedWorktreeName = resolved.worktreeName.trim()
          }
        }

        if (targetMainCwd) {
          const detachedAt = Date.now()
          const fallbackWorktreeName = path.basename(cwd.replace(/[\\/]+$/, '')) || undefined
          for (const meta of matching) {
            const originWorktreeName = resolvedWorktreeName ?? fallbackWorktreeName
            const detached: DetachedSessionOrigin = meta.detached ?? {
              cwd: meta.cwd,
              ...(resolvedBranch ? { branch: resolvedBranch } : {}),
              ...(originWorktreeName ? { worktreeName: originWorktreeName } : {}),
              detachedAt,
            }
            records.set(meta.id, {
              ...meta,
              cwd: targetMainCwd,
              archived: true,
              unread: false,
              detached,
            })
          }
          affectedCwds.set(normalizeCwd(targetMainCwd), targetMainCwd)
          saveIndex()
          await writeQueue
        } else {
          for (const meta of matching) {
            records.delete(meta.id)
            dirtyTranscripts.delete(meta.id)
          }
          saveIndex()
          const paths = storagePaths()
          if (paths) {
            enqueueWrite(async () => {
              await Promise.all(
                matching.flatMap((meta) => [
                  fs.rm(path.join(paths.transcriptsDir, `${meta.id}.json`), { force: true }).catch(() => undefined),
                  ...(meta.piSessionFile
                    ? [fs.rm(path.join(paths.piDir, meta.piSessionFile), { force: true }).catch(() => undefined)]
                    : []),
                ]),
              )
            })
            await writeQueue
          }
        }
      }
      for (const targetCwd of affectedCwds.values()) broadcastSessions(targetCwd)
    },

    answer: async (requestId, answer) => {
      approvals.get(requestId)?.resolve(answer)
    },
  }

  return {
    api,
    setAccess: (mode) => {
      accessMode = mode
      const readOnly = mode === 'readonly'
      if (mode === 'full') allowPending()
      else if (readOnly) denyAllPending()
      for (const session of resolvedLive.values()) {
        if (!session.disposed) session.handle.setReadOnly?.(readOnly)
      }
      for (const [id, pending] of liveSessions.entries()) {
        if (resolvedLive.has(id)) continue
        void pending.then(
          (session) => {
            if (!session.disposed) session.handle.setReadOnly?.(accessMode === 'readonly')
          },
          () => undefined,
        )
      }
    },
    syncSettings: async (ai) => {
      await ensureLoaded()
      aiSettings = ai
      const preferred = preferredChatModelRef(ai)
      const preferredEffort = preferredChatReasoningEffort(ai)
      const touchedCwds = new Set<string>()
      await Promise.all(
        [...liveSessions.values()].map(async (entry) => {
          const session = await entry.catch(() => null)
          if (!session || session.disposed) return
          await session.handle.syncModel(preferred).catch((error: unknown) => log.warn('could not sync session model', { cwd: session.cwd, sessionId: session.id, error }))
          if (!session.committed && !session.reasoningEffortExplicit) {
            session.handle.syncReasoningEffort?.(preferredEffort)
          }
          if (session.committed) {
            syncRecord(session)
            touchedCwds.add(session.cwd)
          }
        }),
      )
      if (touchedCwds.size > 0) saveIndex()
      for (const meta of records.values()) touchedCwds.add(meta.cwd)
      for (const cwd of touchedCwds) broadcastSessions(cwd)
    },
    flush: () => writeQueue,
    shutdown: () => {
      if (closed) return
      closed = true
      const writeSnapshots = (snapshots: readonly [string, string][]): void => {
        for (const [target, content] of snapshots) {
          mkdirSync(path.dirname(target), { recursive: true })
          writeFileSync(target, content, 'utf8')
        }
      }
      const paths = storagePaths()
      const finalSnapshots: [string, string][] = []
      if (paths) {
        if (indexDirtySeq !== 0 || records.size > 0) {
          for (const session of resolvedLive.values()) {
            if (session.committed) syncRecord(session)
          }
          finalSnapshots.push([paths.indexFile, `${JSON.stringify([...records.values()], null, 2)}\n`])
        }
        if (stateDirtySeq !== 0) {
          finalSnapshots.push([paths.stateFile, serializeState()])
        }
        if (dirtyTranscripts.size > 0 || resolvedLive.size > 0) {
          for (const session of resolvedLive.values()) {
            if (!session.committed) continue
            if (dirtyTranscripts.has(session.id) || session.transcript.busy) {
              const sanitized = sanitizePersistedTranscript(session.transcript)
              finalSnapshots.push([path.join(paths.transcriptsDir, `${session.id}.json`), JSON.stringify(sanitized)])
            }
          }
        }
        if (finalSnapshots.length > 0) {
          try {
            writeSnapshots(finalSnapshots)
          } catch (error) {
            log.warn('failed to flush chat sessions on shutdown', { error })
          }
          writeQueue = writeQueue
            .catch(() => undefined)
            .then(() => {
              writeSnapshots(finalSnapshots)
            })
            .catch((error: unknown) => {
              log.warn('failed to finalize chat sessions on shutdown', { error })
            })
        }
      }
      for (const session of [...resolvedLive.values()]) disposeSession(session)
      for (const session of liveSessions.values()) void session.then(disposeSession, () => undefined)
      liveSessions.clear()
      liveSessionCwds.clear()
      resolvedLive.clear()
    },
  }
}
