/**
 * Local scoped Streamable HTTP MCP server bridging CLI-agent-backed bots
 * to opengit's shared `ToolCatalog` / `BotToolRegistry`.
 *
 * Security & isolation guarantees:
 * - Binds strictly to `127.0.0.1` on an ephemeral port (`0`).
 * - Each live CLI-backed bot session registers an ephemeral `(sessionId, token)`
 *   bound strictly to that bot's `botId`, `homeDir`, `BotToolRegistry`, and
 *   `beforeToolCall` policy hook.
 * - Every request must present both the registered `sessionId` in the URL path
 *   and a matching `Authorization: Bearer <token>` header verified with
 *   `timingSafeEqual`. Unknown, revoked, missing, or cross-bot tokens are
 *   rejected with HTTP 401.
 * - Tool lists expose only eligible custom bot tools (omitting Pi built-in
 *   sandbox tools such as `read`/`edit`/`write`/`bash` since CLI harnesses use
 *   their own native tools, plus any excluded or non-bot-eligible tools).
 * - Tool calls execute through `beforeToolCall` + `BotToolRegistry.executeTool`
 *   so permissions, communication limits/budgets, parentage guards, and
 *   `scope: 'bot'` activity auditing behave identically to Pi-backed bots.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { isAdminToolName, sanitizeToolArgsForPersistence, type AgentChatEvent } from '../shared/agentChat'
import { canonicalizeBotToolName } from '../shared/botTeams'
import type { AgentToolApprovalHook } from './aiBackend'
import type { BotProfileIdentity, BotToolAuditSink, BotToolRegistry, RegisteredBotTool } from './botToolRegistry'
import { logger } from './log'

const log = logger('bot-mcp-bridge')

const MAX_MCP_BODY_BYTES = 4 * 1024 * 1024
const DEFAULT_PROTOCOL_VERSION = '2025-03-26'

export interface BotMcpBridgeToolCallEvent {
  botId: string
  toolCallId: string
  toolName: string
  args: unknown
  startedAt: number
  completedAt: number
  durationMs: number
  isError: boolean
  output: string
  resultDetails?: unknown
  blockedReason?: string
}

export interface BotMcpLifecycleRpcEvent {
  method: 'initialize' | 'tools/list'
  sessionId: string
  at: number
}

export interface RegisterBotMcpSessionOptions {
  botId: string
  getBotName: () => string
  homeDir: string
  registry: BotToolRegistry
  getProfileIdentity: () => BotProfileIdentity
  emit: (event: AgentChatEvent) => void
  beforeToolCall?: AgentToolApprovalHook
  excludeTools?: ReadonlySet<string>
  recordAudit?: BotToolAuditSink
  onToolExecuted?: (event: BotMcpBridgeToolCallEvent) => void
  /** Notified after an authenticated, non-revoked `initialize` or `tools/list` JSON-RPC call finishes flushing HTTP 200. */
  onLifecycleRpc?: (event: BotMcpLifecycleRpcEvent) => void
  /** Optional resolver returning the currently active harness toolCallId for `toolName` (when `PreToolUse` or transcript fired first). */
  resolveActiveToolCallId?: (toolName: string, args?: unknown) => string | undefined
  /** Optional explicit abort signal getter for the currently running CLI turn. */
  getTurnSignal?: () => AbortSignal | undefined
  /** Live check for whether this bot currently has user-granted Admin access. */
  isAdminAccess?: () => boolean
}

export interface BotMcpSessionBinding {
  readonly sessionId: string
  readonly token: string
  readonly endpointUrl: string
  readonly port: number
  revoke(): void
}

interface ActiveMcpSession extends RegisterBotMcpSessionOptions {
  sessionId: string
  token: string
  tokenBuf: Buffer
  mcpSessionId: string
  revoked: boolean
}

export interface BotMcpBridgeServer {
  /** Ensure the loopback HTTP server is listening and return its bound port. */
  ensureStarted(): Promise<number>
  /** Register one CLI-backed bot session and obtain its scoped endpoint URL + Bearer token. */
  registerSession(options: RegisterBotMcpSessionOptions): Promise<BotMcpSessionBinding>
  /** Return whether `sessionId` is currently active and unrevoked. */
  hasActiveSession(sessionId: string): boolean
  /** Return the current bound port, or `null` if not started yet. */
  getPort(): number | null
  /** Revoke all sessions and close the HTTP server cleanly. */
  close(): Promise<void>
}

interface JsonRpcRequest {
  jsonrpc?: unknown
  id?: string | number | null
  method?: unknown
  params?: unknown
}

function constantTimeTokenMatch(expectedBuf: Buffer, candidate: string): boolean {
  const actualBuf = Buffer.from(candidate, 'utf8')
  if (actualBuf.length !== expectedBuf.length) return false
  return timingSafeEqual(actualBuf, expectedBuf)
}

function parseBearerToken(header: string | string[] | undefined): string | null {
  const raw = Array.isArray(header) ? header[0] : header
  if (typeof raw !== 'string') return null
  const match = /^Bearer\s+(\S+)$/i.exec(raw.trim())
  return match ? match[1] : null
}

function isLoopbackRemoteAddress(address: string | undefined): boolean {
  if (!address) return true
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let done = false
    req.on('data', (chunk: Buffer | string) => {
      if (done) return
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      total += buf.length
      if (total > maxBytes) {
        done = true
        reject(new Error('Request body too large.'))
        req.destroy()
        return
      }
      chunks.push(buf)
    })
    req.on('end', () => {
      if (done) return
      done = true
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', (err) => {
      if (done) return
      done = true
      reject(err)
    })
  })
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const payload = JSON.stringify(body)
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...(extraHeaders ?? {}),
  })
  res.end(payload)
}

function listEligibleMcpTools(session: ActiveMcpSession): Array<Extract<RegisteredBotTool, { kind: 'custom' }>> {
  const excluded = session.excludeTools
  const adminAllowed = session.isAdminAccess?.() === true
  return session.registry
    .list({ botEligible: true })
    .filter(
      (entry): entry is Extract<RegisteredBotTool, { kind: 'custom' }> =>
        entry.kind === 'custom' &&
        (!excluded || !excluded.has(entry.name)) &&
        (adminAllowed || (entry.category !== 'admin' && !isAdminToolName(entry.name))),
    )
}

function toMcpInputSchema(raw: Record<string, unknown>): Record<string, unknown> {
  if (raw && typeof raw === 'object' && raw.type === 'object') {
    return raw
  }
  return {
    type: 'object',
    properties: {},
    ...(raw && typeof raw === 'object' ? raw : {}),
  }
}

export function createBotMcpBridgeServer(): BotMcpBridgeServer {
  const sessions = new Map<string, ActiveMcpSession>()
  let server: Server | null = null
  let port: number | null = null
  let startingPromise: Promise<number> | null = null
  let closed = false

  function extractSessionFromRequest(
    req: IncomingMessage,
  ): { ok: true; session: ActiveMcpSession } | { ok: false; status: number; error: string } {
    if (!isLoopbackRemoteAddress(req.socket.remoteAddress)) {
      return { ok: false, status: 403, error: 'Forbidden: loopback access only.' }
    }
    const rawUrl = req.url ?? '/'
    let pathname: string
    try {
      pathname = new URL(rawUrl, 'http://127.0.0.1').pathname
    } catch {
      return { ok: false, status: 400, error: 'Invalid request URL.' }
    }
    const match = /^\/mcp\/([a-zA-Z0-9_-]{8,96})$/.exec(pathname)
    if (!match) {
      return { ok: false, status: 404, error: 'Unknown MCP endpoint.' }
    }
    const sessionId = match[1]
    const session = sessions.get(sessionId)
    if (!session || session.revoked) {
      return { ok: false, status: 401, error: 'Unauthorized: invalid or expired MCP bot session.' }
    }
    const token = parseBearerToken(req.headers.authorization)
    if (!token || !constantTimeTokenMatch(session.tokenBuf, token)) {
      return { ok: false, status: 401, error: 'Unauthorized: missing or invalid MCP session token.' }
    }
    return { ok: true, session }
  }

  async function handleRpcCall(
    session: ActiveMcpSession,
    rpc: JsonRpcRequest,
  ): Promise<{ reply: unknown | null; lifecycleMethod?: 'initialize' | 'tools/list' }> {
    const method = typeof rpc.method === 'string' ? rpc.method : ''
    const hasId = rpc.id !== undefined && rpc.id !== null
    const id = hasId ? rpc.id : null

    if (!hasId || method.startsWith('notifications/')) {
      return { reply: null }
    }

    if (method === 'ping' || method === 'server/discover') {
      return { reply: { jsonrpc: '2.0', id, result: {} } }
    }

    if (method === 'initialize') {
      const params = rpc.params && typeof rpc.params === 'object' ? (rpc.params as Record<string, unknown>) : {}
      const requestedVersion =
        typeof params.protocolVersion === 'string' && params.protocolVersion.trim()
          ? params.protocolVersion.trim()
          : DEFAULT_PROTOCOL_VERSION
      return {
        reply: {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: requestedVersion,
            capabilities: {
              tools: { listChanged: false },
            },
            serverInfo: {
              name: 'opengit-bot-tools',
              version: '1.0.0',
            },
          },
        },
        lifecycleMethod: 'initialize',
      }
    }

    if (method === 'tools/list') {
      const eligible = listEligibleMcpTools(session)
      return {
        reply: {
          jsonrpc: '2.0',
          id,
          result: {
            tools: eligible.map((entry) => ({
              name: entry.name,
              description: entry.tool.description,
              inputSchema: toMcpInputSchema(entry.tool.botParameters ?? entry.tool.parameters),
            })),
          },
        },
        lifecycleMethod: 'tools/list',
      }
    }

    if (method === 'tools/call') {
      const params = rpc.params && typeof rpc.params === 'object' ? (rpc.params as Record<string, unknown>) : {}
      const rawToolName = typeof params.name === 'string' ? params.name.trim() : ''
      const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {}

      if (!rawToolName) {
        return {
          reply: {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: 'Missing required tool name.' },
          },
        }
      }

      const toolName = canonicalizeBotToolName(rawToolName)
      const safeArgs = sanitizeToolArgsForPersistence(toolName, args)
      const eligible = listEligibleMcpTools(session)
      const registered = eligible.find((entry) => entry.name === toolName)
      if (!registered) {
        const isAdminBlocked =
          (isAdminToolName(toolName) || session.registry.get(toolName)?.category === 'admin') &&
          session.isAdminAccess?.() !== true
        return {
          reply: {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: isAdminBlocked
                    ? `Permission denied: tool "${toolName}" requires user-granted Admin access for bot "${session.botId}".`
                    : `Tool "${rawToolName}" is not available for bot "${session.botId}".`,
                },
              ],
              isError: true,
            },
          },
        }
      }

      const resolvedActiveToolCallId =
        session.resolveActiveToolCallId?.(rawToolName, safeArgs) ??
        (toolName !== rawToolName ? session.resolveActiveToolCallId?.(toolName, safeArgs) : undefined)
      const toolCallId =
        typeof resolvedActiveToolCallId === 'string' && resolvedActiveToolCallId.trim()
          ? resolvedActiveToolCallId.trim()
          : `mcp_${randomBytes(6).toString('hex')}`
      const startedAt = Date.now()
      try {
        if (session.beforeToolCall) {
          const decision = await session.beforeToolCall({
            toolCallId,
            toolName,
            input: safeArgs,
          })
          if (decision?.block) {
            const completedAt = Date.now()
            session.onToolExecuted?.({
              botId: session.botId,
              toolCallId,
              toolName,
              args: safeArgs,
              startedAt,
              completedAt,
              durationMs: Math.max(0, completedAt - startedAt),
              isError: true,
              output: decision.reason,
              blockedReason: decision.reason,
            })
            return {
              reply: {
                jsonrpc: '2.0',
                id,
                result: {
                  content: [{ type: 'text', text: decision.reason }],
                  isError: true,
                },
              },
            }
          }
        }

        const result = await session.registry.executeTool(
          toolName,
          args,
          {
            botId: session.botId,
            botName: session.getBotName(),
            homeDir: session.homeDir,
            toolCallId,
            profileIdentity: session.getProfileIdentity(),
            emit: session.emit,
            signal: session.getTurnSignal?.(),
          },
          session.recordAudit ? { recordAudit: session.recordAudit } : undefined,
        )

        const completedAt = Date.now()
        const text = typeof result.text === 'string' ? result.text : ''
        session.onToolExecuted?.({
          botId: session.botId,
          toolCallId,
          toolName,
          args: safeArgs,
          startedAt,
          completedAt,
          durationMs: Math.max(0, completedAt - startedAt),
          isError: Boolean(result.isError),
          output: text,
          ...(result.details !== undefined ? { resultDetails: result.details } : {}),
        })

        const content: Array<Record<string, unknown>> = [{ type: 'text', text }]
        if (result.images?.length) {
          for (const img of result.images) {
            content.push({
              type: 'image',
              data: img.data,
              mimeType: img.mimeType,
            })
          }
        }
        return {
          reply: {
            jsonrpc: '2.0',
            id,
            result: {
              content,
              ...(result.isError ? { isError: true } : {}),
            },
          },
        }
      } catch (error) {
        const completedAt = Date.now()
        const message = error instanceof Error ? error.message : String(error)
        session.onToolExecuted?.({
          botId: session.botId,
          toolCallId,
          toolName,
          args: safeArgs,
          startedAt,
          completedAt,
          durationMs: Math.max(0, completedAt - startedAt),
          isError: true,
          output: message,
        })
        return {
          reply: {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: message }],
              isError: true,
            },
          },
        }
      }
    }

    return {
      reply: {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      },
    }
  }

  function notifyLifecycleAfterFinish(
    res: ServerResponse,
    session: ActiveMcpSession,
    methods: ReadonlyArray<'initialize' | 'tools/list'>,
  ): void {
    if (methods.length === 0 || !session.onLifecycleRpc) return
    const listener = session.onLifecycleRpc
    res.once('finish', () => {
      if (res.statusCode !== 200 || !res.writableFinished || session.revoked) return
      const at = Date.now()
      for (const method of methods) {
        try {
          listener({ method, sessionId: session.sessionId, at })
        } catch (error) {
          log.warn('bot MCP bridge lifecycle observer threw', {
            botId: session.botId,
            sessionId: session.sessionId,
            method,
            error,
          })
        }
      }
    })
  }

  async function handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const auth = extractSessionFromRequest(req)
    if (!auth.ok) {
      sendJson(res, auth.status, { error: auth.error })
      return
    }
    const { session } = auth
    const method = (req.method ?? 'GET').toUpperCase()
    const mcpHeaders = { 'Mcp-Session-Id': session.mcpSessionId }

    if (method === 'DELETE') {
      res.writeHead(200, { 'Cache-Control': 'no-store', ...mcpHeaders })
      res.end()
      return
    }

    if (method === 'GET') {
      // Per MCP Streamable HTTP 2025-03-26, return 405 when no server-initiated SSE stream is offered.
      sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST, DELETE', ...mcpHeaders })
      return
    }

    if (method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST, DELETE' })
      return
    }

    let rawBody: string
    try {
      rawBody = await readJsonBody(req, MAX_MCP_BODY_BYTES)
    } catch (error) {
      sendJson(res, 413, { error: error instanceof Error ? error.message : 'Request body too large.' })
      return
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(rawBody)
    } catch {
      sendJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error: invalid JSON.' },
      })
      return
    }

    if (Array.isArray(parsed)) {
      const responses: unknown[] = []
      const lifecycleMethods: Array<'initialize' | 'tools/list'> = []
      for (const item of parsed) {
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          const { reply, lifecycleMethod } = await handleRpcCall(session, item as JsonRpcRequest)
          if (reply !== null) {
            responses.push(reply)
            if (lifecycleMethod) {
              lifecycleMethods.push(lifecycleMethod)
            }
          }
        }
      }
      if (responses.length === 0) {
        res.writeHead(202, { 'Cache-Control': 'no-store', ...mcpHeaders })
        res.end()
        return
      }
      notifyLifecycleAfterFinish(res, session, lifecycleMethods)
      sendJson(res, 200, responses, mcpHeaders)
      return
    }

    if (!parsed || typeof parsed !== 'object') {
      sendJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid JSON-RPC request.' },
      })
      return
    }

    const { reply, lifecycleMethod } = await handleRpcCall(session, parsed as JsonRpcRequest)
    if (reply === null) {
      res.writeHead(202, { 'Cache-Control': 'no-store', ...mcpHeaders })
      res.end()
      return
    }
    if (lifecycleMethod) {
      notifyLifecycleAfterFinish(res, session, [lifecycleMethod])
    }
    sendJson(res, 200, reply, mcpHeaders)
  }

  async function ensureStarted(): Promise<number> {
    if (closed) throw new Error('Bot MCP bridge server has been closed.')
    if (port !== null) return port
    if (startingPromise) return startingPromise

    startingPromise = new Promise<number>((resolve, reject) => {
      const srv = createServer((req, res) => {
        void handleHttpRequest(req, res).catch((error) => {
          log.warn('bot MCP bridge request error', { error })
          if (!res.headersSent) {
            sendJson(res, 500, { error: 'Internal MCP bridge error.' })
          }
        })
      })
      srv.on('error', (error) => {
        startingPromise = null
        reject(error)
      })
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address()
        if (!addr || typeof addr === 'string') {
          srv.close()
          startingPromise = null
          reject(new Error('Failed to bind local bot MCP bridge server.'))
          return
        }
        server = srv
        port = addr.port
        resolve(port)
      })
    })
    return startingPromise
  }

  return {
    ensureStarted,
    async registerSession(options: RegisterBotMcpSessionOptions): Promise<BotMcpSessionBinding> {
      const boundPort = await ensureStarted()
      const sessionId = `bmcp_${randomBytes(12).toString('hex')}`
      const token = randomBytes(24).toString('hex')
      const entry: ActiveMcpSession = {
        ...options,
        sessionId,
        token,
        tokenBuf: Buffer.from(token, 'utf8'),
        mcpSessionId: `og-mcp-${randomBytes(8).toString('hex')}`,
        revoked: false,
      }
      sessions.set(sessionId, entry)
      const endpointUrl = `http://127.0.0.1:${boundPort}/mcp/${sessionId}`
      return {
        sessionId,
        token,
        endpointUrl,
        port: boundPort,
        revoke() {
          entry.revoked = true
          sessions.delete(sessionId)
        },
      }
    },
    hasActiveSession(sessionId: string): boolean {
      const entry = sessions.get(sessionId)
      return Boolean(entry && !entry.revoked)
    },
    getPort(): number | null {
      return port
    },
    async close(): Promise<void> {
      closed = true
      for (const entry of sessions.values()) {
        entry.revoked = true
      }
      sessions.clear()
      const activeServer = server
      server = null
      port = null
      startingPromise = null
      if (!activeServer) return
      await new Promise<void>((resolve) => {
        activeServer.close(() => resolve())
      })
    },
  }
}
