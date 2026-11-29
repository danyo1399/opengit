/**
 * The built-in agent: the pi coding agent's SDK, run in this process, one session
 * per checkout. What a session does is told to the windows as `pi:event`, and the
 * transcript is kept here too, so that the chat view finds it again when reopened.
 *
 * pi uses the user's own pi setup (`~/.pi/agent`): its keys, models and settings.
 * Tools that only look run at once; any other waits for the user to allow it.
 */
import { randomUUID } from 'node:crypto'
import type { AgentSession, AgentSessionEvent, ExtensionFactory, ModelRuntime } from '@earendil-works/pi-coding-agent'
import type { PiApi } from '../shared/api'
import {
  applyPiEvent,
  EMPTY_TRANSCRIPT,
  needsApproval,
  toolOutput,
  toolSummary,
  type PiAgentEvent,
  type PiApproval,
  type PiModelInfo,
  type PiSessionInfo,
  type PiTranscript,
} from '../shared/piAgent'
import { readAttachments } from './piAttachments'
import { broadcast } from './rpc'

type Pi = typeof import('@earendil-works/pi-coding-agent')

interface Session {
  cwd: string
  agent: AgentSession
  transcript: PiTranscript
  /** Tools the user allowed for the rest of the session. */
  alwaysAllowed: Set<string>
  unsubscribe: () => void
}

interface PendingApproval {
  cwd: string
  tool: string
  resolve: (answer: PiApproval) => void
}

const modelInfo = (model: { provider: string; id: string; name?: string; input?: readonly string[] } | undefined | null): PiModelInfo | null =>
  model ? { provider: model.provider, id: model.id, name: model.name || model.id, images: model.input?.includes('image') ?? false } : null

export function createPiApi(): { api: PiApi; shutdown: () => void } {
  // The SDK is large; it is loaded the first time a session opens, not when the app starts.
  let pi: Promise<Pi> | null = null
  let runtime: Promise<ModelRuntime> | null = null
  const loadPi = (): Promise<Pi> => (pi ??= import('@earendil-works/pi-coding-agent'))
  const loadRuntime = (): Promise<ModelRuntime> => (runtime ??= loadPi().then((sdk) => sdk.ModelRuntime.create()))

  const sessions = new Map<string, Promise<Session>>()
  const approvals = new Map<string, PendingApproval>()

  /** Fold `event` into the session's transcript and tell the windows. */
  function emit(session: Session, event: PiAgentEvent): void {
    session.transcript = applyPiEvent(session.transcript, event)
    broadcast('pi:event', { cwd: session.cwd, event })
  }

  /** Ask the user about a tool call, and wait for the answer. */
  function askUser(session: Session, toolCallId: string, tool: string, summary: string): Promise<PiApproval> {
    const requestId = randomUUID()
    return new Promise<PiApproval>((resolve) => {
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

  /** What pi reports, as the events the chat view knows. */
  function forward(session: Session, event: AgentSessionEvent): void {
    switch (event.type) {
      case 'message_update': {
        const part = event.assistantMessageEvent
        if (part.type === 'text_delta') emit(session, { type: 'text', delta: part.delta })
        else if (part.type === 'thinking_delta') emit(session, { type: 'thinking', delta: part.delta })
        break
      }
      case 'message_end': {
        const message = event.message as { role?: string; stopReason?: string; errorMessage?: string }
        if (message.role !== 'assistant') break
        emit(session, { type: 'message_end', error: message.stopReason === 'error' ? (message.errorMessage ?? 'The model failed.') : undefined })
        break
      }
      case 'tool_execution_start':
        emit(session, { type: 'tool_start', id: event.toolCallId, name: event.toolName, summary: toolSummary(event.toolName, event.args) })
        break
      case 'tool_execution_end':
        emit(session, { type: 'tool_end', id: event.toolCallId, isError: event.isError, output: toolOutput(event.result) })
        break
      case 'auto_retry_start':
        emit(session, { type: 'notice', tone: 'info', text: `Retrying (${event.attempt} of ${event.maxAttempts}): ${event.errorMessage}` })
        break
      case 'compaction_start':
        emit(session, { type: 'notice', tone: 'info', text: 'Compacting the conversation…' })
        break
      case 'agent_settled':
        denyPending(session.cwd)
        emit(session, { type: 'settled', aborted: event.aborted })
        break
    }
  }

  async function createSession(cwd: string): Promise<Session> {
    const sdk = await loadPi()
    const modelRuntime = await loadRuntime()
    // Filled in once the session exists: the extension is made before it.
    let session: Session | null = null
    // Every tool call passes here before it runs, which is where the user is asked.
    const approvalsExtension: ExtensionFactory = (agent) => {
      agent.on('tool_call', async (event) => {
        if (!session || !needsApproval(event.toolName) || session.alwaysAllowed.has(event.toolName)) return undefined
        const answer = await askUser(session, event.toolCallId, event.toolName, toolSummary(event.toolName, event.input))
        if (answer === 'always') session.alwaysAllowed.add(event.toolName)
        return answer === 'deny' ? { block: true, reason: 'The user did not allow this.' } : undefined
      })
    }
    const resourceLoader = new sdk.DefaultResourceLoader({
      cwd,
      agentDir: sdk.getAgentDir(),
      extensionFactories: [{ name: 'opengit-approvals', factory: approvalsExtension, hidden: true }],
      // What pi prints when it installs packages would go to the app's own output.
      packageCommandOutput: 'capture',
    })
    await resourceLoader.reload()
    const { session: agent } = await sdk.createAgentSession({
      cwd,
      modelRuntime,
      resourceLoader,
      // Kept for as long as the app runs. Saving to pi's own session folder is for later.
      sessionManager: sdk.SessionManager.inMemory(cwd),
    })
    const created: Session = { cwd, agent, transcript: EMPTY_TRANSCRIPT, alwaysAllowed: new Set(), unsubscribe: () => undefined }
    created.unsubscribe = agent.subscribe((event) => forward(created, event))
    session = created
    return created
  }

  function sessionOf(cwd: string): Promise<Session> {
    let session = sessions.get(cwd)
    if (!session) {
      session = createSession(cwd)
      // One that failed to start is tried again next time.
      session.catch(() => sessions.delete(cwd))
      sessions.set(cwd, session)
    }
    return session
  }

  async function info(session: Session): Promise<PiSessionInfo> {
    const models = await (await loadRuntime()).getAvailable()
    return {
      cwd: session.cwd,
      transcript: session.transcript,
      model: modelInfo(session.agent.model),
      models: models.map((model) => modelInfo(model) as PiModelInfo),
    }
  }

  function dispose(session: Session): void {
    denyPending(session.cwd)
    session.unsubscribe()
    session.agent.dispose()
  }

  const api: PiApi = {
    open: async (cwd) => info(await sessionOf(cwd)),

    prompt: async (cwd, text, attachments = []) => {
      const session = await sessionOf(cwd)
      const model = session.agent.model
      if (!model) throw new Error('pi has no model it can use. Add a key with `pi` and /login, or set one in ~/.pi/agent.')
      // Read before anything is shown, so that a file that cannot be read leaves the message unsent.
      const read = attachments.length ? await readAttachments(await loadPi(), attachments) : null
      const images = read?.images.length ? read.images : undefined
      if (images && !modelInfo(model)?.images) throw new Error(`${model.name || model.id} cannot be given images. Pick a model that can, or take the images off.`)
      const message = read ? `${read.text}${text}` : text
      emit(session, { type: 'user', text, attachments: read?.shown })
      // While it works, what is written comes in after the current step, as pi's own steering does.
      if (session.agent.isStreaming) {
        await session.agent.steer(message, images)
        return
      }
      // The run is reported by its events; the call returns once it has started.
      session.agent.prompt(message, images ? { images } : undefined).catch((error: unknown) => {
        emit(session, { type: 'notice', tone: 'error', text: error instanceof Error ? error.message : String(error) })
        emit(session, { type: 'settled', aborted: false })
      })
    },

    abort: async (cwd) => {
      const session = await sessions.get(cwd)
      if (!session) return
      denyPending(cwd)
      await session.agent.abort()
    },

    reset: async (cwd) => {
      const old = sessions.get(cwd)
      sessions.delete(cwd)
      if (old) dispose(await old)
      return info(await sessionOf(cwd))
    },

    setModel: async (cwd, provider, id) => {
      const session = await sessionOf(cwd)
      const model = (await loadRuntime()).getModel(provider, id)
      if (!model) throw new Error(`pi does not know the model ${provider}/${id}.`)
      await session.agent.setModel(model)
      return info(session)
    },

    answer: async (requestId, answer) => {
      approvals.get(requestId)?.resolve(answer)
    },
  }

  return {
    api,
    shutdown: () => {
      for (const session of sessions.values()) void session.then(dispose, () => undefined)
      sessions.clear()
    },
  }
}
