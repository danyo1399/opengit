/**
 * Built-in agent chat: manages one interactive session per checkout on top of
 * the black-box `AiBackend`. Session events are broadcast as `chat:event`, and
 * transcripts live here so reopening the panel restores the conversation.
 */
import { randomUUID } from 'node:crypto'
import type { AgentChatApi } from '../shared/api'
import {
  applyAgentChatEvent,
  EMPTY_TRANSCRIPT,
  requiresApproval,
  toolSummary,
  type AgentAccessMode,
  type AgentApproval,
  type AgentChatEvent,
  type AgentSessionInfo,
  type AgentTranscript,
} from '../shared/agentChat'
import type { AiSettings } from '../shared/types'
import type { AgentChatSessionHandle, AiBackend } from './aiBackend'
import { broadcast } from './rpc'
import { logger } from './log'

const log = logger('chat')

interface Session {
  cwd: string
  handle: AgentChatSessionHandle
  transcript: AgentTranscript
  /** Tools the user allowed for the rest of the session. */
  alwaysAllowed: Set<string>
  unsubscribe: () => void
}

interface PendingApproval {
  cwd: string
  tool: string
  resolve: (answer: AgentApproval) => void
}

export interface CreateAgentChatOptions {
  backend: AiBackend
  initialAccess?: AgentAccessMode
  initialSettings?: AiSettings
}

export function createAgentChatApi(options: CreateAgentChatOptions): {
  api: AgentChatApi
  setAccess: (mode: AgentAccessMode) => void
  syncSettings: (ai: AiSettings) => Promise<void>
  shutdown: () => void
} {
  let accessMode: AgentAccessMode = options.initialAccess ?? 'ask'
  let aiSettings: AiSettings | undefined = options.initialSettings

  const sessions = new Map<string, Promise<Session>>()
  const approvals = new Map<string, PendingApproval>()

  /** Fold `event` into the session's transcript and tell the windows. */
  function emit(session: Session, event: AgentChatEvent): void {
    const stamped: AgentChatEvent = event.at === undefined ? { ...event, at: Date.now() } : event
    // Everything but the streamed text, which would be a line a word.
    if (stamped.type !== 'text' && stamped.type !== 'thinking') {
      const level = (stamped.type === 'notice' && stamped.tone === 'error') || (stamped.type === 'message_end' && stamped.error) ? 'warn' : 'debug'
      log[level](`event ${stamped.type}`, { cwd: session.cwd, event: stamped })
    }
    session.transcript = applyAgentChatEvent(session.transcript, stamped)
    broadcast('chat:event', { cwd: session.cwd, event: stamped })
  }

  /** Ask the user about a tool call, and wait for the answer. */
  function askUser(session: Session, toolCallId: string, tool: string, summary: string): Promise<AgentApproval> {
    const requestId = randomUUID()
    return new Promise<AgentApproval>((resolve) => {
      approvals.set(requestId, {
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

  /** Deny every tool call of a checkout that still waits, as happens when its run stops. */
  function denyPending(cwd: string): void {
    for (const pending of [...approvals.values()]) if (pending.cwd === cwd) pending.resolve('deny')
  }

  /** Allow every tool call currently waiting, as when switching to full access. */
  function allowPending(): void {
    for (const pending of [...approvals.values()]) pending.resolve('once')
  }

  async function createSession(cwd: string): Promise<Session> {
    log.info('starting session', { cwd })
    let session: Session | null = null
    const handle = await options.backend.createChatSession({
      cwd,
      preferredModel: aiSettings?.chatModel ?? aiSettings?.defaultModel ?? null,
      beforeToolCall: async (call) => {
        if (!session || !requiresApproval(call.toolName, accessMode) || session.alwaysAllowed.has(call.toolName)) return undefined
        const answer = await askUser(session, call.toolCallId, call.toolName, toolSummary(call.toolName, call.input))
        if (answer === 'always') session.alwaysAllowed.add(call.toolName)
        return answer === 'deny' ? { block: true, reason: 'The user did not allow this.' } : undefined
      },
    })

    const created: Session = { cwd, handle, transcript: EMPTY_TRANSCRIPT, alwaysAllowed: new Set(), unsubscribe: () => undefined }
    created.unsubscribe = handle.subscribe((event) => {
      if (event.type === 'settled') denyPending(created.cwd)
      emit(created, event)
    })
    session = created
    log.info('session started', { cwd, model: handle.model })
    return created
  }

  function sessionOf(cwd: string): Promise<Session> {
    let session = sessions.get(cwd)
    if (!session) {
      session = createSession(cwd)
      // One that failed to start is tried again next time.
      session.catch((error: unknown) => {
        log.error('session failed to start', { cwd, error })
        sessions.delete(cwd)
      })
      sessions.set(cwd, session)
    }
    return session
  }

  async function info(session: Session): Promise<AgentSessionInfo> {
    const models = await options.backend.listAvailableModels()
    return {
      cwd: session.cwd,
      transcript: session.transcript,
      model: session.handle.model,
      models,
    }
  }

  function dispose(session: Session): void {
    denyPending(session.cwd)
    session.unsubscribe()
    session.handle.dispose()
  }

  const api: AgentChatApi = {
    open: async (cwd) => info(await sessionOf(cwd)),

    prompt: async (cwd, text, attachments = []) => {
      const session = await sessionOf(cwd)
      const model = session.handle.model
      if (!model) throw new Error('No AI model is configured. Add a provider and model in Preferences › AI.')
      // Read before anything is shown, so that a file that cannot be read leaves the message unsent.
      const read = attachments.length ? await session.handle.prepareAttachments(attachments) : null
      const images = read?.images.length ? read.images : undefined
      if (images && !model.images) throw new Error(`${model.name} cannot be given images. Pick a model that can, or take the images off.`)
      const message = read ? `${read.text}${text}` : text
      emit(session, { type: 'user', text, attachments: read?.shown })
      // While it works, what is written comes in after the current step.
      if (session.handle.isStreaming) {
        await session.handle.steer(message, images)
        return
      }
      // The run is reported by its events; the call returns once it has started.
      session.handle.prompt(message, images).catch((error: unknown) => {
        log.error('prompt failed', { cwd, model, error })
        emit(session, { type: 'notice', tone: 'error', text: error instanceof Error ? error.message : String(error) })
        emit(session, { type: 'settled', aborted: false })
      })
    },

    abort: async (cwd) => {
      const session = await sessions.get(cwd)
      if (!session) return
      denyPending(cwd)
      await session.handle.abort()
    },

    reset: async (cwd) => {
      const old = sessions.get(cwd)
      sessions.delete(cwd)
      if (old) dispose(await old)
      return info(await sessionOf(cwd))
    },

    setModel: async (cwd, provider, id) => {
      const session = await sessionOf(cwd)
      await session.handle.setModel(provider, id)
      return info(session)
    },

    answer: async (requestId, answer) => {
      approvals.get(requestId)?.resolve(answer)
    },
  }

  return {
    api,
    setAccess: (mode) => {
      accessMode = mode
      if (mode === 'full') allowPending()
    },
    syncSettings: async (ai) => {
      aiSettings = ai
      const preferred = ai.chatModel ?? ai.defaultModel ?? null
      await Promise.all(
        [...sessions.values()].map(async (entry) => {
          const session = await entry.catch(() => null)
          if (session) await session.handle.syncModel(preferred).catch((error: unknown) => log.warn('could not sync session model', { cwd: session.cwd, error }))
        }),
      )
    },
    shutdown: () => {
      for (const session of sessions.values()) void session.then(dispose, () => undefined)
      sessions.clear()
    },
  }
}
