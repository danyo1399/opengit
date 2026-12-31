import { existsSync, promises as fs } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { deflateSync } from 'node:zlib'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { createEventBus } from '../src/main/events'
import { redact } from '../src/main/logFile'
import {
  createRemoteWebServer,
  type CreateRemoteWebServerOptions,
  type RemoteWebServerHandle,
} from '../src/main/remoteWebServer'
import type { McpApi } from '../src/shared/api'
import { EMPTY_TRANSCRIPT, type AgentModelInfo } from '../src/shared/agentChat'
import {
  BOT_ATTACHMENTS_DIR_NAME,
  defaultBotSettings,
  type BotAttachmentRecord,
  type BotDetail,
  type BotKnowledgeItem,
  type BotMessagePin,
  type BotSummary,
} from '../src/shared/bots'
import {
  REMOTE_WEB_COOKIE_NAME,
  REMOTE_WEB_CSRF_HEADER,
  REMOTE_WEB_HOST,
  REMOTE_WEB_HOST_COOKIE_NAME,
  sanitizeErrorForWeb,
} from '../src/shared/remoteWeb'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn().catch(() => undefined)
  }
})

const SAMPLE_MODEL: AgentModelInfo = {
  provider: 'openai',
  providerName: 'OpenAI',
  id: 'gpt-4o',
  name: 'GPT-4o',
  reasoning: true,
  images: true,
}

function makeBotSummary(overrides: Partial<BotSummary> = {}): BotSummary {
  return {
    id: 'helper',
    name: 'Helper',
    parentBotId: null,
    groupId: null,
    about: 'A helpful assistant',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    model: null,
    resolvedModel: SAMPLE_MODEL,
    reasoningEffort: 'medium',
    settings: defaultBotSettings(),
    mcpServers: ['docs'],
    homeDir: '/Users/alice/Library/Application Support/opengit/bots/helper',
    piSessionFile: 'chat-history.jsonl',
    greeted: true,
    lastMessage: 'Hello there',
    lastMessageAt: 1_700_000_001_000,
    unread: 1,
    pinned: false,
    avatarKind: 'emoji',
    avatarColor: 'blue',
    avatarEmoji: '🤖',
    avatarImageVersion: null,
    busy: false,
    compacting: false,
    waitingApproval: false,
    ...overrides,
  }
}

function makeMockBots(homeDir: string) {
  const summary = makeBotSummary({ homeDir })
  const storedPngPath = path.join(homeDir, BOT_ATTACHMENTS_DIR_NAME, '0001-abcd-photo.png')
  const storedSvgPath = path.join(homeDir, BOT_ATTACHMENTS_DIR_NAME, '0002-ef01-diagram.svg')
  const storedHtmlPath = path.join(homeDir, BOT_ATTACHMENTS_DIR_NAME, '0003-ef02-page.html')
  const attachments: BotAttachmentRecord[] = [
    {
      id: 'att-png',
      botId: 'helper',
      messageId: 10,
      knowledgeId: null,
      storedName: '0001-abcd-photo.png',
      storedPath: storedPngPath,
      originalPath: '/Users/alice/Desktop/photo.png',
      originalName: 'photo.png',
      mimeType: 'image/png',
      sizeBytes: 68,
      kind: 'image',
      extractionStatus: 'done',
      extractionError: null,
      extractedText: '',
      imageDescription: 'A test PNG image',
      hasImageDescription: true,
      createdAt: 1_700_000_002_000,
    },
    {
      id: 'att-svg',
      botId: 'helper',
      messageId: 10,
      knowledgeId: null,
      storedName: '0002-ef01-diagram.svg',
      storedPath: storedSvgPath,
      originalPath: '/Users/alice/Desktop/diagram.svg',
      originalName: 'diagram.svg',
      mimeType: 'image/svg+xml',
      sizeBytes: 42,
      kind: 'text',
      extractionStatus: 'done',
      extractionError: null,
      extractedText: '<svg/>',
      imageDescription: '',
      hasExtractedText: true,
      createdAt: 1_700_000_003_000,
    },
    {
      id: 'att-html',
      botId: 'helper',
      messageId: 10,
      knowledgeId: null,
      storedName: '0003-ef02-page.html',
      storedPath: storedHtmlPath,
      originalPath: '/Users/alice/Desktop/page.html',
      originalName: 'page.html',
      mimeType: 'text/html',
      sizeBytes: 36,
      kind: 'document',
      extractionStatus: 'done',
      extractionError: null,
      extractedText: 'hello',
      imageDescription: '',
      hasExtractedText: true,
      createdAt: 1_700_000_004_000,
    },
  ]

  const knowledge: BotKnowledgeItem[] = [
    {
      id: 1,
      botId: 'helper',
      kind: 'rule',
      name: null,
      description: null,
      content: 'Always answer concisely.',
      sourceMessageId: 10,
      createdAt: 1_700_000_005_000,
      updatedAt: 1_700_000_005_000,
      lastUsedAt: null,
    },
  ]

  const pins: BotMessagePin[] = [
    {
      messageId: 10,
      botId: 'helper',
      role: 'assistant',
      kind: 'text',
      at: 1_700_000_001_000,
      pinnedAt: 1_700_000_006_000,
      pinnedBy: { kind: 'user' },
      excerpt: 'Important answer',
    },
  ]

  const detail: BotDetail = {
    bot: summary,
    transcript: {
      ...EMPTY_TRANSCRIPT,
      items: [
        {
          kind: 'user',
          id: '9',
          text: 'Check this photo',
          at: 1_700_000_000_500,
          attachments: [
            {
              attachmentId: 'att-png',
              name: 'photo.png',
              path: storedPngPath,
              mimeType: 'image/png',
              sizeBytes: 68,
              attachmentKind: 'image',
              detail: `photo.png (68 B)\nOriginal: /Users/alice/Desktop/photo.png\nStored: ${storedPngPath}`,
            },
          ],
        },
        { kind: 'assistant', id: '10', text: 'Important answer', thinking: '', streaming: false, at: 1_700_000_001_000 },
      ],
    },
    model: SAMPLE_MODEL,
    reasoningEffort: 'medium',
    models: [SAMPLE_MODEL],
    attachments,
    knowledge,
    pins,
  }

  const bots: CreateRemoteWebServerOptions['bots'] = {
    list: vi.fn(async () => ({
      bots: [summary],
      groups: [
        {
          id: 'grp-work',
          name: 'Work',
          position: 0,
          collapsed: false,
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_000,
        },
      ],
      builtinGroupCollapsed: { pinned: false, ungrouped: false },
      defaultModel: SAMPLE_MODEL,
      defaultReasoningEffort: 'medium' as const,
      models: [SAMPLE_MODEL],
      degraded: {
        reason: 'corrupt' as const,
        message: 'Quarantined /Users/alice/opengit/bots.sqlite',
        quarantinePath: '/Users/alice/opengit/bots.sqlite.corrupt',
      },
    })),
    create: vi.fn(async (input) => makeBotSummary({ id: 'new-bot', name: input.name, about: input.about, homeDir })),
    update: vi.fn(async (_botId, patch) =>
      makeBotSummary({
        homeDir,
        name: patch.name ?? summary.name,
        about: patch.about ?? summary.about,
        settings: { ...summary.settings, ...(patch.settings ?? {}) },
        ...(patch.avatarColor !== undefined ? { avatarColor: patch.avatarColor } : {}),
        ...(patch.avatarEmoji !== undefined ? { avatarEmoji: patch.avatarEmoji } : {}),
        ...(patch.avatarKind !== undefined ? { avatarKind: patch.avatarKind } : {}),
      }),
    ),
    setAvatarImage: vi.fn(async () =>
      makeBotSummary({
        homeDir,
        avatarKind: 'image',
        avatarImageVersion: 'abcdef0123456789abcdef01',
      }),
    ),
    removeAvatarImage: vi.fn(async () =>
      makeBotSummary({
        homeDir,
        avatarKind: 'emoji',
        avatarImageVersion: null,
      }),
    ),
    setPinned: vi.fn(async (_botId, pinned) => makeBotSummary({ homeDir, pinned })),
    createGroup: vi.fn(async (name?: string) => ({
      id: 'grp-created',
      name: name?.trim() || 'New section',
      position: 1,
      collapsed: false,
      createdAt: 1_700_000_002_000,
      updatedAt: 1_700_000_002_000,
    })),
    renameGroup: vi.fn(async (groupId: string, name: string) => ({
      id: groupId,
      name: name.trim(),
      position: 0,
      collapsed: false,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_003_000,
    })),
    deleteGroup: vi.fn(async () => undefined),
    reorderGroups: vi.fn(async (orderedIds: string[]) =>
      orderedIds.map((id, position) => ({
        id,
        name: id,
        position,
        collapsed: false,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_004_000,
      })),
    ),
    setGroupCollapsed: vi.fn(async () => undefined),
    setBotGroup: vi.fn(async (botId: string, groupId: string | null, opts?: { unpin?: boolean }) =>
      makeBotSummary({
        id: botId,
        homeDir,
        groupId,
        pinned: opts?.unpin ? false : summary.pinned,
      }),
    ),
    delete: vi.fn(async () => undefined),
    open: vi.fn(async () => detail),
    listMessagesPage: vi.fn(async () => ({
      items: detail.transcript.items,
      page: { hasMore: false, hasNewer: false, oldestMessageId: 1, newestMessageId: 1, loadedCount: detail.transcript.items.length },
      busy: false,
    })),
    getMessagesAround: vi.fn(async (_botId, messageId) =>
      messageId === 1
        ? {
            items: detail.transcript.items,
            page: { hasMore: false, hasNewer: false, oldestMessageId: 1, newestMessageId: 1, loadedCount: detail.transcript.items.length },
            busy: false,
          }
        : null,
    ),
    getToolOutput: vi.fn(async () => null),
    prompt: vi.fn(async () => undefined),
    steerQueued: vi.fn(async () => undefined),
    removeQueued: vi.fn(async () => undefined),
    abort: vi.fn(async () => undefined),
    compact: vi.fn(async () => ({ summary: 'Compacted', tokensBefore: 1000, estimatedTokensAfter: 200 })),
    attachCliTerminal: vi.fn(async () => {
      throw new Error('not used')
    }),
    detachCliTerminal: vi.fn(async () => undefined),
    writeCliTerminal: vi.fn(async () => undefined),
    resizeCliTerminal: vi.fn(async () => undefined),
    newConversation: vi.fn(async (botId: string) => ({ botId, clearedAt: Date.now(), deletedMessages: 0, deletedPins: 0, deletedAttachments: 0, purgedQueued: 0, previousPiSessionFile: null, previousCliSessionId: null })),
    setModel: vi.fn(async () => detail),
    setReasoningEffort: vi.fn(async () => detail),
    answer: vi.fn(async () => undefined),
    markRead: vi.fn(async () => undefined),
    listAttachments: vi.fn(async () => ({ attachments, totalSizeBytes: 146 })),
    getAttachment: vi.fn(async (_botId, id) => attachments.find((a) => a.id === id) ?? null),
    deleteAttachment: vi.fn(async () => true),
    getAttachmentThumbnail: vi.fn(async () => null),
    saveAttachmentThumbnail: vi.fn(async () => null),
    getAttachmentMediaUrl: vi.fn(async () => null),
    listKnowledge: vi.fn(async () => knowledge),
    saveSkill: vi.fn(async (_botId, input) => ({
      id: input.id ?? 2,
      botId: 'helper',
      kind: 'skill' as const,
      name: input.name,
      description: input.description,
      content: input.content,
      sourceMessageId: null,
      createdAt: 1_700_000_007_000,
      updatedAt: 1_700_000_007_000,
      lastUsedAt: null,
    })),
    deleteKnowledge: vi.fn(async () => true),
    listRules: vi.fn(async () => []),
    deleteRule: vi.fn(async () => true),
    listPinnedMessages: vi.fn(async () => pins),
    setMessagePinned: vi.fn(async () => pins),
    searchMessages: vi.fn(async () => [
      { id: 10, role: 'assistant' as const, kind: 'text' as const, at: 1_700_000_001_000, excerpt: 'Important answer', rank: -1 },
    ]),
    getTeam: vi.fn(async (teamId: string) => ({
      teamId,
      leaderBotId: teamId,
      participants: [],
      events: [],
      hasMore: false,
      oldestSeq: null,
      newestSeq: null,
      latestSeq: 0,
      totalEvents: 0,
    })),
    getAiExchange: vi.fn(async () => null),
    listAiExchanges: vi.fn(async () => []),
    listRoutines: vi.fn(async () => []),
    createRoutine: vi.fn(async () => {
      throw new Error('not implemented')
    }),
    updateRoutine: vi.fn(async () => {
      throw new Error('not implemented')
    }),
    setRoutineEnabled: vi.fn(async () => {
      throw new Error('not implemented')
    }),
    deleteRoutine: vi.fn(async () => true),
    runRoutineNow: vi.fn(async () => {
      throw new Error('not implemented')
    }),
    getMetricsDashboard: vi.fn(async () => {
      throw new Error('not implemented')
    }),
    listMetricsTraces: vi.fn(async () => {
      throw new Error('not implemented')
    }),
    getMetricsTraceDetail: vi.fn(async () => null),
    getExchangeCacheDiagnosis: vi.fn(async () => null),
    getToolsMetricsDashboard: vi.fn(async () => {
      throw new Error('not implemented')
    }),
    getSkillsMetricsDashboard: vi.fn(async () => {
      throw new Error('not implemented')
    }),
  }

  const mcp: Pick<McpApi, 'list'> = {
    list: vi.fn(async () => ({
      servers: [
        {
          name: 'docs',
          transport: 'stdio' as const,
          enabled: true,
          defaultForNewBots: true,
          usesOAuth: false,
          config: {
            command: '/usr/local/bin/secret-mcp',
            args: ['--token', 'super-secret-arg'],
            env: { API_KEY: 'super-secret-env' },
            description: 'Internal docs server',
          },
          status: { state: 'connected' as const, toolCount: 3, tools: [] },
        },
      ],
      errors: [],
      cliAvailable: true,
    })),
  }

  return { bots, mcp, storedPngPath, storedSvgPath, storedHtmlPath, attachments, detail }
}

async function setupServer(opts: {
  now?: () => number
  rateLimit?: Parameters<typeof createRemoteWebServer>[0]['rateLimit']
  sessionTtlMs?: number
  sessionRenewalIntervalMs?: number
  sseHeartbeatMs?: number
  enableOnStart?: boolean
} = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-remote-web-unit-'))
  const dataDir = path.join(root, 'profile')
  const botHomeDir = path.join(dataDir, 'bots', 'helper')
  const webDistDir = path.join(root, 'web-dist')
  await fs.mkdir(path.join(botHomeDir, BOT_ATTACHMENTS_DIR_NAME), { recursive: true })
  await fs.mkdir(path.join(webDistDir, 'assets'), { recursive: true })
  await fs.writeFile(path.join(webDistDir, 'index.html'), '<!doctype html><html><body>SPA</body></html>', 'utf8')
  await fs.writeFile(path.join(webDistDir, 'assets', 'app-123.js'), 'console.log("ok")', 'utf8')

  const mocks = makeMockBots(botHomeDir)
  // Write real files in the bot's attachment directory
  await fs.writeFile(mocks.storedPngPath, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'))
  await fs.writeFile(mocks.storedSvgPath, '<svg><script>alert(1)</script></svg>', 'utf8')
  await fs.writeFile(mocks.storedHtmlPath, '<html><script>alert(1)</script></html>', 'utf8')

  const eventBus = createEventBus({ validatePayloads: false })
  const server = createRemoteWebServer({
    dataDir: () => dataDir,
    bots: mocks.bots,
    getBotHomeDir: (id) => (id === 'helper' ? botHomeDir : null),
    mcp: mocks.mcp,
    eventBus,
    getProfileName: () => 'Work',
    getTheme: () => 'dark',
    webDistDir,
    initialSettings: { enabled: opts.enableOnStart ?? true, port: 0 },
    allowEphemeralPort: true,
    now: opts.now,
    rateLimit: opts.rateLimit,
    sessionTtlMs: opts.sessionTtlMs,
    sessionRenewalIntervalMs: opts.sessionRenewalIntervalMs,
    sseHeartbeatMs: opts.sseHeartbeatMs,
  })

  cleanups.push(async () => {
    await server.close()
    eventBus.dispose()
    await fs.rm(root, { recursive: true, force: true })
  })

  const status = await server.start()
  return { root, dataDir, botHomeDir, webDistDir, server, status, eventBus, ...mocks }
}

function extractCookieValue(setCookies: string[], name: string): string | null {
  for (const raw of setCookies) {
    const first = raw.split(';')[0] ?? ''
    const idx = first.indexOf('=')
    if (idx > 0 && first.slice(0, idx).trim() === name) {
      return first.slice(idx + 1).trim()
    }
  }
  return null
}

function getSetCookies(res: Response): string[] {
  const hdrs = res.headers as Headers & { getSetCookie?: () => string[] }
  if (typeof hdrs.getSetCookie === 'function') return hdrs.getSetCookie()
  const single = res.headers.get('set-cookie')
  return single ? [single] : []
}

async function loginClient(baseUrl: string, apiKey: string, extraHeaders: Record<string, string> = {}) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: extraHeaders['X-Forwarded-Proto'] === 'https'
        ? `https://${extraHeaders['X-Forwarded-Host'] ?? new URL(baseUrl).host}`
        : new URL(baseUrl).origin,
      ...extraHeaders,
    },
    body: JSON.stringify({ apiKey }),
  })
  const setCookies = getSetCookies(res)
  const isHttps = extraHeaders['X-Forwarded-Proto'] === 'https'
  const cookieName = isHttps ? REMOTE_WEB_HOST_COOKIE_NAME : REMOTE_WEB_COOKIE_NAME
  const token = extractCookieValue(setCookies, cookieName)
  return { res, setCookies, cookieHeader: token ? `${cookieName}=${token}` : '' }
}

describe('RemoteWebServer: auth, sessions, hardening, API, DTOs, uploads, SSE, and lifecycle', () => {
  test('generates scrypt-hashed 256-bit API key stored at 0600, redacts in logs, and verifies constant-time', async () => {
    const { dataDir, server, status } = await setupServer()
    expect(status.running).toBe(true)
    expect(status.host).toBe(REMOTE_WEB_HOST)
    expect(status.hasApiKey).toBe(false)
    expect(status.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)

    // Unconfigured key login fails cleanly
    const noKeyLogin = await loginClient(status.url!, 'ogk_not-configured-yet-1234567890abcdef')
    expect(noKeyLogin.res.status).toBe(401)

    const generated = await server.api.generateApiKey()
    expect(generated.apiKey.startsWith('ogk_')).toBe(true)
    expect(generated.apiKey.length).toBeGreaterThanOrEqual(40)
    expect(generated.status.hasApiKey).toBe(true)
    expect(redact(`leaked ${generated.apiKey} here`)).toBe('leaked [redacted] here')

    // Store file has 0600 permissions and never contains plaintext key
    const storePath = path.join(dataDir, 'remote-access.json')
    const rawFile = await fs.readFile(storePath, 'utf8')
    expect(rawFile).not.toContain(generated.apiKey)
    const parsed = JSON.parse(rawFile) as { apiKey: { salt: string; hash: string }; sessions: unknown[] }
    expect(parsed.apiKey.salt.length).toBeGreaterThan(10)
    expect(parsed.apiKey.hash.length).toBeGreaterThan(40)
    if (process.platform !== 'win32') {
      const stat = await fs.stat(storePath)
      expect(stat.mode & 0o777).toBe(0o600)
    }

    // Wrong key rejected, right key accepted
    const wrong = await loginClient(status.url!, 'ogk_wrong_key_00000000000000000000000000')
    expect(wrong.res.status).toBe(401)

    const right = await loginClient(status.url!, generated.apiKey)
    expect(right.res.status).toBe(200)
    expect(right.cookieHeader).toContain(`${REMOTE_WEB_COOKIE_NAME}=`)

    // Raw session token must not be stored on disk (only SHA-256 hash)
    const rawToken = right.cookieHeader.split('=')[1]!
    const afterLoginFile = await fs.readFile(storePath, 'utf8')
    expect(afterLoginFile).not.toContain(rawToken)
  })

  test('sets hardened cookie attributes including __Host- + Secure over HTTPS proxy and rejects non-__Host- on HTTPS', async () => {
    const { server, status } = await setupServer()
    const { apiKey } = await server.api.generateApiKey()

    // Loopback HTTP cookie
    const httpLogin = await loginClient(status.url!, apiKey)
    expect(httpLogin.res.status).toBe(200)
    const httpCookie = httpLogin.setCookies[0] ?? ''
    expect(httpCookie).toContain(`${REMOTE_WEB_COOKIE_NAME}=`)
    expect(httpCookie).toContain('HttpOnly')
    expect(httpCookie).toContain('SameSite=Lax')
    expect(httpCookie).toContain('Path=/')
    expect(httpCookie).not.toMatch(/\bDomain=/i)

    // HTTPS forwarded cookie
    const httpsLogin = await loginClient(status.url!, apiKey, {
      'X-Forwarded-Proto': 'https',
      'X-Forwarded-Host': 'bots.example.com',
    })
    expect(httpsLogin.res.status).toBe(200)
    const httpsCookie = httpsLogin.setCookies[0] ?? ''
    expect(httpsCookie).toContain(`${REMOTE_WEB_HOST_COOKIE_NAME}=`)
    expect(httpsCookie).toContain('HttpOnly')
    expect(httpsCookie).toContain('Secure')
    expect(httpsCookie).toContain('SameSite=Lax')
    expect(httpsCookie).toContain('Path=/')
    expect(httpsCookie).not.toMatch(/\bDomain=/i)

    // Over HTTPS, plain HTTP cookie must be rejected (prevents cookie tossing)
    const tossed = await fetch(`${status.url}/api/bots`, {
      headers: {
        Cookie: httpLogin.cookieHeader,
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'bots.example.com',
      },
    })
    expect(tossed.status).toBe(401)

    // Valid __Host- cookie works over HTTPS
    const validHttps = await fetch(`${status.url}/api/bots`, {
      headers: {
        Cookie: httpsLogin.cookieHeader,
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'bots.example.com',
      },
    })
    expect(validHttps.status).toBe(200)
  })

  test('enforces per-IP and global login rate limiting with Retry-After and resets on success', async () => {
    let clock = 1_700_000_000_000
    const { server, status } = await setupServer({
      now: () => clock,
      rateLimit: {
        windowMs: 60_000,
        maxIpFailures: 3,
        baseLockoutMs: 10_000,
        maxLockoutMs: 60_000,
        maxGlobalFailures: 5,
      },
    })
    const { apiKey } = await server.api.generateApiKey()

    const failFrom = (ip: string) =>
      loginClient(status.url!, 'ogk_bad_key_00000000000000000000000000000', { 'CF-Connecting-IP': ip })

    expect((await failFrom('203.0.113.10')).res.status).toBe(401)
    expect((await failFrom('203.0.113.10')).res.status).toBe(401)
    // 3rd failure locks out IP 1
    const third = await failFrom('203.0.113.10')
    expect(third.res.status).toBe(429)
    expect(Number(third.res.headers.get('retry-after'))).toBeGreaterThanOrEqual(1)

    // Even valid key is blocked for locked IP 1 until lockout expires
    const blockedValid = await loginClient(status.url!, apiKey, { 'CF-Connecting-IP': '203.0.113.10' })
    expect(blockedValid.res.status).toBe(429)

    // Different IP is still allowed until global cap
    const otherIpValid = await loginClient(status.url!, apiKey, { 'CF-Connecting-IP': '203.0.113.20' })
    expect(otherIpValid.res.status).toBe(200)

    // Trigger global cap with 2 more failures from another IP (3 + 2 = 5)
    expect((await failFrom('203.0.113.30')).res.status).toBe(401)
    expect((await failFrom('203.0.113.30')).res.status).toBe(401)
    const globalCapped = await loginClient(status.url!, apiKey, { 'CF-Connecting-IP': '203.0.113.40' })
    expect(globalCapped.res.status).toBe(429)

    // Advance past window & lockout -> IP 1 succeeds again
    clock += 65_000
    const recovered = await loginClient(status.url!, apiKey, { 'CF-Connecting-IP': '203.0.113.10' })
    expect(recovered.res.status).toBe(200)
  })

  test('supports 30-day sliding expiry, restart persistence, logout, key rotation/revocation, and signOutAll', async () => {
    let clock = 1_700_000_000_000
    const TTL = 30 * 24 * 60 * 60 * 1000
    const { dataDir, bots, webDistDir, server, status } = await setupServer({
      now: () => clock,
      sessionTtlMs: TTL,
      sessionRenewalIntervalMs: 1_000,
    })
    const { apiKey } = await server.api.generateApiKey()
    const { cookieHeader } = await loginClient(status.url!, apiKey)

    // Advance 10 days -> sliding renewal extends expiresAt
    clock += 10 * 24 * 60 * 60 * 1000
    const sessionRes = await fetch(`${status.url}/api/session`, { headers: { Cookie: cookieHeader } })
    const sessionJson = (await sessionRes.json()) as { authenticated: boolean; session: { expiresAt: number } }
    expect(sessionJson.authenticated).toBe(true)
    expect(sessionJson.session.expiresAt).toBe(clock + TTL)
    expect(getSetCookies(sessionRes).length).toBeGreaterThan(0)

    // Close and start a brand-new server on the same dataDir -> session persists across restart
    await server.close()
    const restarted: RemoteWebServerHandle = createRemoteWebServer({
      dataDir: () => dataDir,
      bots,
      webDistDir,
      initialSettings: { enabled: true, port: 0 },
      allowEphemeralPort: true,
      now: () => clock,
      sessionTtlMs: TTL,
      sessionRenewalIntervalMs: 1_000,
    })
    cleanups.push(() => restarted.close())
    const restartedStatus = await restarted.start()
    expect(restartedStatus.activeSessionCount).toBe(1)

    const afterRestart = await fetch(`${restartedStatus.url}/api/bots`, { headers: { Cookie: cookieHeader } })
    expect(afterRestart.status).toBe(200)

    // Advance past 30-day TTL -> expired
    clock += TTL + 1000
    const expiredRes = await fetch(`${restartedStatus.url}/api/bots`, { headers: { Cookie: cookieHeader } })
    expect(expiredRes.status).toBe(401)

    // Login twice, test logout of one and signOutAll / key rotation / key revocation
    const s1 = await loginClient(restartedStatus.url!, apiKey)
    const s2 = await loginClient(restartedStatus.url!, apiKey)
    expect((await restarted.api.status()).activeSessionCount).toBe(2)

    // Logout s1 only
    const logoutRes = await fetch(`${restartedStatus.url}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: s1.cookieHeader, [REMOTE_WEB_CSRF_HEADER]: '1', Origin: restartedStatus.url! },
    })
    expect(logoutRes.status).toBe(200)
    expect((await fetch(`${restartedStatus.url}/api/bots`, { headers: { Cookie: s1.cookieHeader } })).status).toBe(401)
    expect((await fetch(`${restartedStatus.url}/api/bots`, { headers: { Cookie: s2.cookieHeader } })).status).toBe(200)

    // Sign out all kills s2 but keeps API key valid
    await restarted.api.signOutAll()
    expect((await fetch(`${restartedStatus.url}/api/bots`, { headers: { Cookie: s2.cookieHeader } })).status).toBe(401)
    const s3 = await loginClient(restartedStatus.url!, apiKey)
    expect(s3.res.status).toBe(200)

    // Key rotation invalidates s3 and old key
    const rotated = await restarted.api.generateApiKey()
    expect((await fetch(`${restartedStatus.url}/api/bots`, { headers: { Cookie: s3.cookieHeader } })).status).toBe(401)
    expect((await loginClient(restartedStatus.url!, apiKey)).res.status).toBe(401)
    const s4 = await loginClient(restartedStatus.url!, rotated.apiKey)
    expect(s4.res.status).toBe(200)

    // Key revocation invalidates s4 and rotated key
    await restarted.api.revokeApiKey()
    expect((await fetch(`${restartedStatus.url}/api/bots`, { headers: { Cookie: s4.cookieHeader } })).status).toBe(401)
    expect((await loginClient(restartedStatus.url!, rotated.apiKey)).res.status).toBe(401)
  })

  test('enforces CSRF protection, zero CORS headers, strict security headers, body limits, and auth gate', async () => {
    const { server, status } = await setupServer()
    const { apiKey } = await server.api.generateApiKey()
    const { cookieHeader } = await loginClient(status.url!, apiKey)

    // Security headers on HTML and API
    const htmlRes = await fetch(`${status.url}/`)
    expect(htmlRes.status).toBe(200)
    expect(htmlRes.headers.get('content-security-policy')).toContain("default-src 'self'")
    expect(htmlRes.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
    expect(htmlRes.headers.get('x-content-type-options')).toBe('nosniff')
    expect(htmlRes.headers.get('referrer-policy')).toBe('no-referrer')
    expect(htmlRes.headers.get('x-frame-options')).toBe('DENY')
    expect(htmlRes.headers.get('permissions-policy')).toContain('camera=()')
    expect(htmlRes.headers.get('access-control-allow-origin')).toBeNull()
    expect(htmlRes.headers.get('cache-control')).toContain('no-cache')

    // Hashed asset gets immutable cache
    const assetRes = await fetch(`${status.url}/assets/app-123.js`)
    expect(assetRes.status).toBe(200)
    expect(assetRes.headers.get('cache-control')).toContain('immutable')

    // SPA fallback on /b/helper, never on /api/unknown
    const spaRes = await fetch(`${status.url}/b/helper`)
    expect(spaRes.status).toBe(200)
    expect(await spaRes.text()).toContain('SPA')

    const api404 = await fetch(`${status.url}/api/does-not-exist`, { headers: { Cookie: cookieHeader } })
    expect(api404.status).toBe(404)
    expect(api404.headers.get('cache-control')).toBe('no-store')
    expect(api404.headers.get('content-type')).toContain('application/json')

    // Unauthenticated API endpoints return 401
    for (const ep of ['/api/bots', '/api/bots/helper', '/api/events', '/api/bots/helper/attachments']) {
      const res = await fetch(`${status.url}${ep}`)
      expect(res.status).toBe(401)
    }

    // OPTIONS rejected with no CORS headers
    const optRes = await fetch(`${status.url}/api/bots`, { method: 'OPTIONS' })
    expect(optRes.status).toBe(405)
    expect(optRes.headers.get('access-control-allow-origin')).toBeNull()

    // Cross-origin Origin rejected
    const badOrigin = await fetch(`${status.url}/api/bots/helper/read`, {
      method: 'POST',
      headers: { Cookie: cookieHeader, Origin: 'https://evil.example', [REMOTE_WEB_CSRF_HEADER]: '1' },
    })
    expect(badOrigin.status).toBe(403)

    // Cross-site Sec-Fetch-Site rejected
    const badFetchSite = await fetch(`${status.url}/api/bots/helper/read`, {
      method: 'POST',
      headers: { Cookie: cookieHeader, 'Sec-Fetch-Site': 'cross-site', [REMOTE_WEB_CSRF_HEADER]: '1' },
    })
    expect(badFetchSite.status).toBe(403)

    // Simple form POST without JSON or custom header rejected
    const formCsrf = await fetch(`${status.url}/api/bots/helper/read`, {
      method: 'POST',
      headers: { Cookie: cookieHeader, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'a=1',
    })
    expect(formCsrf.status).toBe(403)

    // Malformed JSON -> 400
    const badJson = await fetch(`${status.url}/api/bots`, {
      method: 'POST',
      headers: { Cookie: cookieHeader, 'Content-Type': 'application/json', Origin: status.url! },
      body: '{invalid',
    })
    expect(badJson.status).toBe(400)

    // Oversized login body -> 413
    const hugeLogin = await fetch(`${status.url}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: status.url! },
      body: JSON.stringify({ apiKey: 'x'.repeat(10_000) }),
    })
    expect(hugeLogin.status).toBe(413)

    // Static path traversal rejected (sent raw via http.request to bypass client-side URL normalization)
    const traversalStatus = await new Promise<number>((resolve, reject) => {
      const target = new URL(status.url!)
      const req = http.request(
        { host: target.hostname, port: Number(target.port), path: '/%2e%2e/profile/remote-access.json', method: 'GET' },
        (res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        },
      )
      req.on('error', reject)
      req.end()
    })
    expect(traversalStatus).toBe(403)
  })

  test('maps all Bots REST routes cleanly and strips all local paths and secrets from DTOs and errors', async () => {
    const { server, status, bots } = await setupServer()
    const { apiKey } = await server.api.generateApiKey()
    const { cookieHeader } = await loginClient(status.url!, apiKey)

    const headers = {
      Cookie: cookieHeader,
      'Content-Type': 'application/json',
      [REMOTE_WEB_CSRF_HEADER]: '1',
      Origin: status.url!,
    }

    // List bots + MCP summaries (no homeDir, no quarantinePath, no MCP secrets)
    const listRes = await fetch(`${status.url}/api/bots`, { headers: { Cookie: cookieHeader } })
    expect(listRes.status).toBe(200)
    const listText = await listRes.text()
    expect(listText).not.toContain('homeDir')
    expect(listText).not.toContain('quarantinePath')
    expect(listText).not.toContain('/Users/alice')
    expect(listText).not.toContain('super-secret')
    const listJson = JSON.parse(listText) as { bots: Array<{ hasSession: boolean }>; mcpServers: Array<{ name: string }> }
    expect(listJson.bots[0]?.hasSession).toBe(true)
    expect(listJson.mcpServers[0]?.name).toBe('docs')

    // Open bot detail (no storedPath, no originalPath, no homeDir)
    const detailRes = await fetch(`${status.url}/api/bots/helper`, { headers: { Cookie: cookieHeader } })
    expect(detailRes.status).toBe(200)
    const detailText = await detailRes.text()
    expect(detailText).not.toContain('storedPath')
    expect(detailText).not.toContain('originalPath')
    expect(detailText).not.toContain('homeDir')
    expect(detailText).not.toContain('/Users/alice')
    expect(detailText).toContain('/api/bots/helper/attachments/att-png/content')

    // Create, update, pin, read, prompt, abort, compact, model, reasoning, settings, answer, queued steer/remove, delete
    const createRes = await fetch(`${status.url}/api/bots`, { method: 'POST', headers, body: JSON.stringify({ name: 'New', about: 'Hi' }) })
    expect(createRes.status).toBe(201)
    expect(await createRes.json()).toMatchObject({ name: 'New', about: 'Hi' })
    const patchRes = await fetch(`${status.url}/api/bots/helper`, { method: 'PATCH', headers, body: JSON.stringify({ name: 'Helper 2', about: 'Updated about' }) })
    expect(patchRes.status).toBe(200)
    expect(await patchRes.json()).toMatchObject({ name: 'Helper 2', about: 'Updated about' })
    expect((await fetch(`${status.url}/api/bots/helper`, { method: 'PATCH', headers, body: JSON.stringify({ about: 123 }) })).status).toBe(400)
    expect((await fetch(`${status.url}/api/bots/helper/pin`, { method: 'POST', headers, body: JSON.stringify({ pinned: true }) })).status).toBe(200)
    expect((await fetch(`${status.url}/api/bots/helper/read`, { method: 'POST', headers })).status).toBe(200)
    expect((await fetch(`${status.url}/api/bots/helper/prompt`, { method: 'POST', headers, body: JSON.stringify({ text: 'Hello' }) })).status).toBe(200)
    expect((await fetch(`${status.url}/api/bots/helper/abort`, { method: 'POST', headers })).status).toBe(200)
    expect((await fetch(`${status.url}/api/bots/helper/compact`, { method: 'POST', headers, body: JSON.stringify({ customInstructions: 'Keep facts' }) })).status).toBe(200)
    expect((await fetch(`${status.url}/api/bots/helper/model`, { method: 'POST', headers, body: JSON.stringify({ model: { provider: 'openai', id: 'gpt-4o' } }) })).status).toBe(200)
    expect((await fetch(`${status.url}/api/bots/helper/reasoning`, { method: 'POST', headers, body: JSON.stringify({ effort: 'high' }) })).status).toBe(200)
    expect((await fetch(`${status.url}/api/bots/helper/settings`, { method: 'PATCH', headers, body: JSON.stringify({ showThinkingAndTools: true }) })).status).toBe(200)
    expect((await fetch(`${status.url}/api/bots/helper/answer`, { method: 'POST', headers, body: JSON.stringify({ requestId: 'req-1', answer: 'once' }) })).status).toBe(200)
    expect((await fetch(`${status.url}/api/bots/helper/queued/q-1/steer`, { method: 'POST', headers })).status).toBe(200)
    expect((await fetch(`${status.url}/api/bots/helper/queued/q-1`, { method: 'DELETE', headers })).status).toBe(200)
    expect((await fetch(`${status.url}/api/bots/helper/attachments`, { headers: { Cookie: cookieHeader } })).status).toBe(200)
    expect((await fetch(`${status.url}/api/bots/helper/attachments/att-png`, { headers: { Cookie: cookieHeader } })).status).toBe(200)
    expect((await fetch(`${status.url}/api/bots/helper/attachments/att-png`, { method: 'DELETE', headers })).status).toBe(200)
    expect((await fetch(`${status.url}/api/bots/helper/knowledge?kind=rule&query=concise`, { headers: { Cookie: cookieHeader } })).status).toBe(200)
    expect((await fetch(`${status.url}/api/bots/helper/knowledge/skills`, { method: 'POST', headers, body: JSON.stringify({ name: 'deploy', description: '  Deploy\n\tsteps  ', content: '1. Build' }) })).status).toBe(200)
    expect(bots.saveSkill).toHaveBeenCalledWith(
      'helper',
      expect.objectContaining({ name: 'deploy', description: 'Deploy steps', content: '1. Build' }),
    )
    const richDesc = `Rich deploy workflow: ${'r'.repeat(600 - 22)}`
    expect(
      (
        await fetch(`${status.url}/api/bots/helper/knowledge/skills`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ name: 'deploy-rich', description: `  ${richDesc}\n`, content: '1. Build' }),
        })
      ).status,
    ).toBe(200)
    expect(bots.saveSkill).toHaveBeenCalledWith(
      'helper',
      expect.objectContaining({ name: 'deploy-rich', description: richDesc, content: '1. Build' }),
    )
    const exact1000Desc = 'z'.repeat(1_000)
    expect(
      (
        await fetch(`${status.url}/api/bots/helper/knowledge/skills`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ name: 'deploy-1000', description: `  ${exact1000Desc}\t`, content: '1. Build' }),
        })
      ).status,
    ).toBe(200)
    const overLimitSkillRes = await fetch(`${status.url}/api/bots/helper/knowledge/skills`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'too-long', description: 'x'.repeat(1_001), content: '1. Build' }),
    })
    expect(overLimitSkillRes.status).toBe(400)
    expect(((await overLimitSkillRes.json()) as { error: string }).error).toContain('1000')
    const controlCharSkillRes = await fetch(`${status.url}/api/bots/helper/knowledge/skills`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'bad-ctrl', description: 'bad\u0007desc', content: '1. Build' }),
    })
    expect(controlCharSkillRes.status).toBe(400)
    expect(((await controlCharSkillRes.json()) as { error: string }).error).toMatch(/control/i)
    expect((await fetch(`${status.url}/api/bots/helper/knowledge/1`, { method: 'DELETE', headers })).status).toBe(200)
    expect((await fetch(`${status.url}/api/bots/helper/pins`, { headers: { Cookie: cookieHeader } })).status).toBe(200)
    expect((await fetch(`${status.url}/api/bots/helper/pins`, { method: 'POST', headers, body: JSON.stringify({ messageId: 10, pinned: true }) })).status).toBe(200)
    expect((await fetch(`${status.url}/api/bots/helper/messages/search?q=Important`, { headers: { Cookie: cookieHeader } })).status).toBe(200)
    expect((await fetch(`${status.url}/api/bots/helper`, { method: 'DELETE', headers })).status).toBe(200)

    expect(bots.create).toHaveBeenCalledTimes(1)
    expect(bots.update).toHaveBeenCalledTimes(2)
    expect(bots.setPinned).toHaveBeenCalledWith('helper', true)
    expect(bots.prompt).toHaveBeenCalledWith('helper', 'Hello', {})
    expect(bots.answer).toHaveBeenCalledWith('req-1', 'once')
    expect(bots.steerQueued).toHaveBeenCalledWith('helper', 'q-1')
    expect(bots.removeQueued).toHaveBeenCalledWith('helper', 'q-1')
    expect(bots.setMessagePinned).toHaveBeenCalledWith('helper', 10, true)
    expect(bots.searchMessages).toHaveBeenCalledWith('helper', { query: 'Important' })

    // Error sanitization strips stack traces & local paths
    const sanitized = sanitizeErrorForWeb(new Error('ENOENT: /Users/alice/secret/file.txt\n    at internal.ts:42:10'))
    expect(sanitized).not.toContain('/Users/alice')
    expect(sanitized).not.toContain('at internal.ts')
  })

  test('handles attachment uploads with failure cleanup and hardened MIME/Content-Disposition downloads', async () => {
    const { dataDir, server, status, bots } = await setupServer()
    const { apiKey } = await server.api.generateApiKey()
    const { cookieHeader } = await loginClient(status.url!, apiKey)

    // 1. Safe inline PNG vs forced download
    const pngInline = await fetch(`${status.url}/api/bots/helper/attachments/att-png/content`, {
      headers: { Cookie: cookieHeader },
    })
    expect(pngInline.status).toBe(200)
    expect(pngInline.headers.get('content-type')).toBe('image/png')
    expect(pngInline.headers.get('content-disposition')).toContain('inline')
    expect(pngInline.headers.get('content-security-policy')).toBe('sandbox')

    const pngDownload = await fetch(`${status.url}/api/bots/helper/attachments/att-png/content?download=1`, {
      headers: { Cookie: cookieHeader },
    })
    expect(pngDownload.status).toBe(200)
    expect(pngDownload.headers.get('content-disposition')).toContain('attachment')

    // 2. Dangerous SVG and HTML are NEVER served inline and forced to octet-stream + attachment + sandbox
    for (const id of ['att-svg', 'att-html']) {
      const res = await fetch(`${status.url}/api/bots/helper/attachments/${id}/content`, {
        headers: { Cookie: cookieHeader },
      })
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toBe('application/octet-stream')
      expect(res.headers.get('content-disposition')).toContain('attachment')
      expect(res.headers.get('content-security-policy')).toBe('sandbox')
    }

    // 3. Upload staging & cleanup on prompt failure
    const uploadRes = await fetch(`${status.url}/api/bots/helper/attachments/upload`, {
      method: 'POST',
      headers: {
        Cookie: cookieHeader,
        [REMOTE_WEB_CSRF_HEADER]: '1',
        Origin: status.url!,
        'X-Filename': encodeURIComponent('../evil/../notes.txt'),
        'Content-Type': 'text/plain',
      },
      body: 'hello remote upload',
    })
    expect(uploadRes.status).toBe(201)
    const uploaded = (await uploadRes.json()) as { uploadId: string; name: string }
    expect(uploaded.name).toBe('notes.txt')
    const stagedDir = path.join(dataDir, '.remote-web-staging', uploaded.uploadId)
    expect(existsSync(stagedDir)).toBe(true)

    // Force bots.prompt to fail and confirm staged upload is cleaned up anyway
    vi.mocked(bots.prompt).mockRejectedValueOnce(new Error('Prompt failed'))
    const promptFail = await fetch(`${status.url}/api/bots/helper/prompt`, {
      method: 'POST',
      headers: {
        Cookie: cookieHeader,
        'Content-Type': 'application/json',
        Origin: status.url!,
      },
      body: JSON.stringify({ text: 'with file', uploadIds: [uploaded.uploadId] }),
    })
    expect(promptFail.status).toBe(500)
    expect(existsSync(stagedDir)).toBe(false)
  })

  test('streams sanitized SSE events and closes SSE connections on signOutAll', async () => {
    const { server, status, eventBus, botHomeDir } = await setupServer({ sseHeartbeatMs: 500 })
    const { apiKey } = await server.api.generateApiKey()
    const { cookieHeader } = await loginClient(status.url!, apiKey)

    const controller = new AbortController()
    const sseRes = await fetch(`${status.url}/api/events`, {
      headers: { Cookie: cookieHeader },
      signal: controller.signal,
    })
    expect(sseRes.status).toBe(200)
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream')

    const reader = sseRes.body!.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    const readUntil = async (needle: string): Promise<string> => {
      const deadline = Date.now() + 3000
      while (Date.now() < deadline) {
        if (buffer.includes(needle)) return buffer
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
      }
      return buffer
    }

    await readUntil(': connected')

    eventBus.publish('bot.list', { bots: [makeBotSummary({ homeDir: botHomeDir })] })
    const chunk = await readUntil('event: bots:list')
    expect(chunk).toContain('event: bots:list')
    expect(chunk).not.toContain('homeDir')
    expect(chunk).not.toContain(botHomeDir)

    // Sign out all terminates the SSE stream promptly
    await server.api.signOutAll()
    let closed = false
    for (let i = 0; i < 10; i++) {
      const { done } = await reader.read()
      if (done) {
        closed = true
        break
      }
    }
    expect(closed).toBe(true)
    controller.abort()
  })

  test('surfaces clear bind error when port is already in use and shuts down cleanly', async () => {
    const blocker = http.createServer((_req, res) => res.end('busy'))
    await new Promise<void>((resolve) => blocker.listen(0, REMOTE_WEB_HOST, () => resolve()))
    cleanups.push(() => new Promise<void>((resolve) => blocker.close(() => resolve())))
    const occupiedPort = (blocker.address() as { port: number }).port

    const { server } = await setupServer({ enableOnStart: false })
    const failed = await server.applySettings({ enabled: true, port: occupiedPort })
    expect(failed.running).toBe(false)
    expect(failed.error).toContain(`Port ${occupiedPort} is already in use`)

    const stopped = await server.applySettings({ enabled: false, port: occupiedPort })
    expect(stopped.running).toBe(false)
    expect(stopped.error).toBeNull()
  })

  test('serves PWA manifest, service worker, and icons with required MIME, cache, and strict security headers', async () => {
    const { status, webDistDir } = await setupServer()
    await fs.mkdir(path.join(webDistDir, 'icons'), { recursive: true })
    await fs.writeFile(
      path.join(webDistDir, 'manifest.webmanifest'),
      JSON.stringify({ id: '/', name: 'OpenGit Bots', start_url: '/', scope: '/', display: 'standalone' }),
      'utf8',
    )
    await fs.writeFile(path.join(webDistDir, 'sw.js'), 'self.addEventListener("fetch", () => {});', 'utf8')
    await fs.writeFile(
      path.join(webDistDir, 'icons', 'icon-192.png'),
      Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'),
    )

    const assertStrictSecurityHeaders = (res: Response) => {
      const csp = res.headers.get('content-security-policy') ?? ''
      expect(csp).toContain("default-src 'self'")
      expect(csp).toContain("script-src 'self'")
      expect(csp).toContain("style-src 'self'")
      expect(csp).not.toContain('unsafe-inline')
      expect(res.headers.get('x-content-type-options')).toBe('nosniff')
      expect(res.headers.get('x-frame-options')).toBe('DENY')
      expect(res.headers.get('referrer-policy')).toBe('no-referrer')
      expect(res.headers.get('access-control-allow-origin')).toBeNull()
    }

    const manifestRes = await fetch(`${status.url}/manifest.webmanifest`)
    expect(manifestRes.status).toBe(200)
    expect(manifestRes.headers.get('content-type')).toBe('application/manifest+json; charset=utf-8')
    expect(manifestRes.headers.get('cache-control')).toContain('no-cache')
    assertStrictSecurityHeaders(manifestRes)
    expect((await manifestRes.json()).display).toBe('standalone')

    const swRes = await fetch(`${status.url}/sw.js`)
    expect(swRes.status).toBe(200)
    expect(swRes.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
    expect(swRes.headers.get('cache-control')).toBe('no-cache, no-store, must-revalidate')
    assertStrictSecurityHeaders(swRes)

    const iconRes = await fetch(`${status.url}/icons/icon-192.png`)
    expect(iconRes.status).toBe(200)
    expect(iconRes.headers.get('content-type')).toBe('image/png')
    assertStrictSecurityHeaders(iconRes)

    const assetRes = await fetch(`${status.url}/assets/app-123.js`)
    expect(assetRes.status).toBe(200)
    expect(assetRes.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
    expect(assetRes.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
    assertStrictSecurityHeaders(assetRes)

    // Missing icon file returns 404 rather than SPA index.html
    const missingIcon = await fetch(`${status.url}/icons/missing.png`)
    expect(missingIcon.status).toBe(404)

    // Path traversal under /icons/ is rejected
    const iconTraversal = await new Promise<number>((resolve, reject) => {
      const target = new URL(status.url!)
      const req = http.request(
        { host: target.hostname, port: Number(target.port), path: '/icons/%2e%2e/%2e%2e/profile/remote-access.json', method: 'GET' },
        (res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        },
      )
      req.on('error', reject)
      req.end()
    })
    expect([403, 404]).toContain(iconTraversal)
  })

  test('authenticated bot-group HTTP routes validate inputs, enforce CSRF/auth, sanitize DTOs, and relay SSE bots:list with groups', async () => {
    const { server, status, bots, eventBus } = await setupServer()
    const { apiKey } = await server.api.generateApiKey()

    // Unauthenticated group mutation is rejected with 401
    const unauth = await fetch(`${status.url}/api/bot-groups`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', [REMOTE_WEB_CSRF_HEADER]: '1' },
      body: JSON.stringify({ name: 'Ops' }),
    })
    expect(unauth.status).toBe(401)

    const { cookieHeader: cookie } = await loginClient(status.url!, apiKey)
    const authHeaders = {
      Cookie: cookie,
      'Content-Type': 'application/json',
      [REMOTE_WEB_CSRF_HEADER]: '1',
    }

    // GET /api/bots includes groups and builtinGroupCollapsed alongside sanitized bots
    const listRes = await fetch(`${status.url}/api/bots`, { headers: { Cookie: cookie } })
    expect(listRes.status).toBe(200)
    const listBody = (await listRes.json()) as {
      bots: Array<{ groupId: string | null; homeDir?: string }>
      groups: Array<{ id: string; name: string }>
      builtinGroupCollapsed: { pinned: boolean; ungrouped: boolean }
    }
    expect(listBody.groups).toEqual([expect.objectContaining({ id: 'grp-work', name: 'Work' })])
    expect(listBody.builtinGroupCollapsed).toEqual({ pinned: false, ungrouped: false })
    expect(listBody.bots[0].groupId).toBeNull()
    expect(listBody.bots[0].homeDir).toBeUndefined()

    // Create section
    const createRes = await fetch(`${status.url}/api/bot-groups`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ name: 'Research' }),
    })
    expect(createRes.status).toBe(201)
    expect(bots.createGroup).toHaveBeenCalledWith('Research')

    // Reject non-string name
    const badCreate = await fetch(`${status.url}/api/bot-groups`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ name: 123 }),
    })
    expect(badCreate.status).toBe(400)

    // Rename & collapse custom section
    const patchRes = await fetch(`${status.url}/api/bot-groups/grp-work`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ name: 'Engineering', collapsed: true }),
    })
    expect(patchRes.status).toBe(200)
    expect(bots.renameGroup).toHaveBeenCalledWith('grp-work', 'Engineering')
    expect(bots.setGroupCollapsed).toHaveBeenCalledWith('grp-work', true)

    // Collapse built-in pinned/ungrouped allowed, rename/delete rejected
    const collapsePinned = await fetch(`${status.url}/api/bot-groups/pinned`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ collapsed: true }),
    })
    expect(collapsePinned.status).toBe(200)
    expect(bots.setGroupCollapsed).toHaveBeenCalledWith('pinned', true)

    const renamePinned = await fetch(`${status.url}/api/bot-groups/pinned`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ name: 'Nope' }),
    })
    expect(renamePinned.status).toBe(400)

    const deleteUngrouped = await fetch(`${status.url}/api/bot-groups/ungrouped`, {
      method: 'DELETE',
      headers: { Cookie: cookie, [REMOTE_WEB_CSRF_HEADER]: '1' },
    })
    expect(deleteUngrouped.status).toBe(400)

    // Reorder custom sections
    const reorderRes = await fetch(`${status.url}/api/bot-groups/reorder`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ orderedIds: ['grp-created', 'grp-work'] }),
    })
    expect(reorderRes.status).toBe(200)
    expect(bots.reorderGroups).toHaveBeenCalledWith(['grp-created', 'grp-work'])

    const badReorder = await fetch(`${status.url}/api/bot-groups/reorder`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ orderedIds: [42] }),
    })
    expect(badReorder.status).toBe(400)

    // Delete custom section
    const delRes = await fetch(`${status.url}/api/bot-groups/grp-work`, {
      method: 'DELETE',
      headers: { Cookie: cookie, [REMOTE_WEB_CSRF_HEADER]: '1' },
    })
    expect(delRes.status).toBe(200)
    expect(bots.deleteGroup).toHaveBeenCalledWith('grp-work')

    // Assign bot to section with atomic unpin
    const moveRes = await fetch(`${status.url}/api/bots/helper/group`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ groupId: 'grp-created', unpin: true }),
    })
    expect(moveRes.status).toBe(200)
    expect(bots.setBotGroup).toHaveBeenCalledWith('helper', 'grp-created', { unpin: true })
    const movedBody = (await moveRes.json()) as { groupId: string | null; homeDir?: string }
    expect(movedBody.groupId).toBe('grp-created')
    expect(movedBody.homeDir).toBeUndefined()

    // Invalid bot group payload -> 400
    const badMove = await fetch(`${status.url}/api/bots/helper/group`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ groupId: 99 }),
    })
    expect(badMove.status).toBe(400)

    // SSE bots:list relays groups & builtinGroupCollapsed
    const controller = new AbortController()
    const sseRes = await fetch(`${status.url}/api/events`, {
      headers: { Cookie: cookie },
      signal: controller.signal,
    })
    expect(sseRes.status).toBe(200)
    const reader = sseRes.body!.getReader()
    const decoder = new TextDecoder()
    await reader.read() // ': connected\n\n'

    eventBus.publish('bot.list', {
      bots: [makeBotSummary({ groupId: 'grp-created' })],
      groups: [
        {
          id: 'grp-created',
          name: 'Research',
          position: 0,
          collapsed: true,
          createdAt: 1,
          updatedAt: 2,
        },
      ],
      builtinGroupCollapsed: { pinned: true, ungrouped: false },
    })

    let buffer = ''
    while (!buffer.includes('event: bots:list')) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
    }
    controller.abort()
    expect(buffer).toContain('"groups":[{"id":"grp-created","name":"Research"')
    expect(buffer).toContain('"builtinGroupCollapsed":{"pinned":true,"ungrouped":false}')
    expect(buffer).toContain('"groupId":"grp-created"')
    expect(buffer).not.toContain('Application Support')
  })

  test('serves authenticated bot avatar GET/HEAD/POST/DELETE with validation, caching, headers, SSE appearance sync, and strict CSP', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-remote-avatar-unit-'))
    const webDist = path.join(dir, 'web-dist')
    await fs.mkdir(webDist, { recursive: true })
    await fs.writeFile(path.join(webDist, 'index.html'), '<!doctype html><html><body>SPA</body></html>', 'utf8')
    const botHome = path.join(dir, 'bots', 'helper')
    const avatarDir = path.join(botHome, 'avatar')
    await fs.mkdir(avatarDir, { recursive: true })

    // Minimal valid 2x2 RGBA PNG
    const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const crcTable = new Uint32Array(256)
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      crcTable[n] = c >>> 0
    }
    const makeChunk = (type: string, data: Buffer) => {
      const out = Buffer.alloc(12 + data.length)
      out.writeUInt32BE(data.length, 0)
      Buffer.from(type, 'ascii').copy(out, 4)
      data.copy(out, 8)
      let c = 0xffffffff
      for (let i = 4; i < 8 + data.length; i++) c = crcTable[(c ^ out[i]) & 0xff] ^ (c >>> 8)
      out.writeUInt32BE((c ^ 0xffffffff) >>> 0, 8 + data.length)
      return out
    }
    const ihdr = Buffer.from([0, 0, 0, 2, 0, 0, 0, 2, 8, 6, 0, 0, 0])
    const rawScan = Buffer.from([0, 255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 0, 255, 255, 255, 255, 255, 255])
    const validPng = Buffer.concat([pngSig, makeChunk('IHDR', ihdr), makeChunk('IDAT', deflateSync(rawScan)), makeChunk('IEND', Buffer.alloc(0))])

    const version = 'abcdef0123456789abcdef01'
    let currentBot = makeBotSummary({
      homeDir: botHome,
      avatarKind: 'image',
      avatarColor: 'purple',
      avatarEmoji: '🦊',
      avatarImageVersion: version,
    })
    await fs.writeFile(path.join(avatarDir, `avatar-${version}.png`), validPng)

    const { bots } = makeMockBots(botHome)
    bots.list = vi.fn(async () => ({
      bots: [currentBot],
      groups: [],
      builtinGroupCollapsed: { pinned: false, ungrouped: false },
      defaultModel: SAMPLE_MODEL,
      defaultReasoningEffort: 'medium' as const,
      models: [SAMPLE_MODEL],
      degraded: null,
    }))
    bots.setAvatarImage = vi.fn(async (_id, input) => {
      const buf = Buffer.from(input.bytes)
      if (buf.toString('utf8', 0, 4) === '<svg') {
        throw new Error('SVG images are not supported for bot avatars.')
      }
      const nextVersion = 'fedcba9876543210fedcba98'
      await fs.writeFile(path.join(avatarDir, `avatar-${nextVersion}.png`), validPng)
      currentBot = { ...currentBot, avatarKind: 'image', avatarImageVersion: nextVersion }
      return currentBot
    })
    bots.removeAvatarImage = vi.fn(async () => {
      currentBot = { ...currentBot, avatarKind: 'emoji', avatarImageVersion: null }
      return currentBot
    })

    const eventBus = createEventBus({ validatePayloads: false })
    const handle = createRemoteWebServer({
      dataDir: () => dir,
      bots,
      getBotHomeDir: () => botHome,
      eventBus,
      webDistDir: webDist,
      initialSettings: { enabled: true, port: 0 },
      allowEphemeralPort: true,
    })
    cleanups.push(async () => {
      await handle.close()
      eventBus.dispose()
      await fs.rm(dir, { recursive: true, force: true })
    })
    const { apiKey } = await handle.api.generateApiKey()
    const status = await handle.start()
    expect(status.running).toBe(true)

    // Unauthenticated avatar access -> 401
    expect((await fetch(`${status.url}/api/bots/helper/avatar?v=${version}`)).status).toBe(401)
    expect(
      (
        await fetch(`${status.url}/api/bots/helper/avatar`, {
          method: 'POST',
          headers: { [REMOTE_WEB_CSRF_HEADER]: '1', 'Content-Type': 'image/png' },
          body: validPng,
        })
      ).status,
    ).toBe(401)

    const loginRes = await fetch(`${status.url}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey }),
    })
    const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]

    // Strict CSP unchanged on HTML page
    const indexRes = await fetch(`${status.url}/`, { headers: { Cookie: cookie } })
    const csp = indexRes.headers.get('content-security-policy') ?? ''
    expect(csp).toContain("style-src 'self'")
    expect(csp).toContain("img-src 'self' data: blob:")

    // Authenticated GET with matching version -> 200 + immutable cache + nosniff + sandbox CSP
    const avatarRes = await fetch(`${status.url}/api/bots/helper/avatar?v=${version}`, {
      headers: { Cookie: cookie },
    })
    expect(avatarRes.status).toBe(200)
    expect(avatarRes.headers.get('content-type')).toBe('image/png')
    expect(avatarRes.headers.get('x-content-type-options')).toBe('nosniff')
    expect(avatarRes.headers.get('content-security-policy')).toBe('sandbox')
    expect(avatarRes.headers.get('cache-control')).toContain('immutable')
    expect((await avatarRes.arrayBuffer()).byteLength).toBe(validPng.byteLength)

    // Stale/wrong version -> 404
    const staleRes = await fetch(`${status.url}/api/bots/helper/avatar?v=000000000000000000000000`, {
      headers: { Cookie: cookie },
    })
    expect(staleRes.status).toBe(404)

    // POST without CSRF header -> 403
    const noCsrf = await fetch(`${status.url}/api/bots/helper/avatar`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'image/png' },
      body: validPng,
    })
    expect(noCsrf.status).toBe(403)

    // POST invalid SVG -> 400
    const svgRes = await fetch(`${status.url}/api/bots/helper/avatar`, {
      method: 'POST',
      headers: { Cookie: cookie, [REMOTE_WEB_CSRF_HEADER]: '1', 'Content-Type': 'image/svg+xml' },
      body: '<svg xmlns="http://www.w3.org/2000/svg"/>',
    })
    expect(svgRes.status).toBe(400)

    // POST valid PNG -> 200 sanitized DTO with new version & no local paths/base64
    const uploadRes = await fetch(`${status.url}/api/bots/helper/avatar`, {
      method: 'POST',
      headers: { Cookie: cookie, [REMOTE_WEB_CSRF_HEADER]: '1', 'Content-Type': 'image/png', 'X-Filename': 'avatar.png' },
      body: validPng,
    })
    expect(uploadRes.status).toBe(200)
    const uploadedDto = (await uploadRes.json()) as {
      avatarKind: string
      avatarColor: string
      avatarEmoji: string
      avatarImageVersion: string | null
      homeDir?: string
    }
    expect(uploadedDto.avatarKind).toBe('image')
    expect(uploadedDto.avatarImageVersion).toBe('fedcba9876543210fedcba98')
    expect(uploadedDto.homeDir).toBeUndefined()
    expect(JSON.stringify(uploadedDto)).not.toContain(dir)
    expect(JSON.stringify(uploadedDto)).not.toContain('data:image/')

    // PATCH invalid appearance color/emoji -> 400
    const badPatch = await fetch(`${status.url}/api/bots/helper`, {
      method: 'PATCH',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ avatarColor: 'invalid-color' }),
    })
    expect(badPatch.status).toBe(400)

    const badEmojiPatch = await fetch(`${status.url}/api/bots/helper`, {
      method: 'PATCH',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ avatarEmoji: 'not-one-emoji' }),
    })
    expect(badEmojiPatch.status).toBe(400)

    // DELETE avatar -> 200 reverting to emoji + retaining color
    const delRes = await fetch(`${status.url}/api/bots/helper/avatar`, {
      method: 'DELETE',
      headers: { Cookie: cookie, [REMOTE_WEB_CSRF_HEADER]: '1' },
    })
    expect(delRes.status).toBe(200)
    const deletedDto = (await delRes.json()) as { avatarKind: string; avatarColor: string; avatarEmoji: string; avatarImageVersion: string | null }
    expect(deletedDto.avatarKind).toBe('emoji')
    expect(deletedDto.avatarColor).toBe('purple')
    expect(deletedDto.avatarEmoji).toBe('🦊')
    expect(deletedDto.avatarImageVersion).toBeNull()

    // SSE bots:list includes appearance fields and zero local paths
    const controller = new AbortController()
    const sseRes = await fetch(`${status.url}/api/events`, {
      headers: { Cookie: cookie },
      signal: controller.signal,
    })
    const reader = sseRes.body!.getReader()
    const decoder = new TextDecoder()
    await reader.read()

    eventBus.publish('bot.list', {
      bots: [currentBot],
      groups: [],
      builtinGroupCollapsed: { pinned: false, ungrouped: false },
    })

    let buffer = ''
    while (!buffer.includes('event: bots:list')) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
    }
    controller.abort()
    expect(buffer).toContain('"avatarKind":"emoji"')
    expect(buffer).toContain('"avatarColor":"purple"')
    expect(buffer).toContain('"avatarEmoji":"🦊"')
    expect(buffer).not.toContain(botHome)
  })

  test('serves read-only bot-owned workflows over HTTP/SSE, scopes out other bots/system/workspace workflows, scrubs local paths, and rejects mutations with 405', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-rw-workflows-unit-'))
    const botHome = path.join(dir, 'bots', 'helper')
    const otherHome = path.join(dir, 'bots', 'other')
    const webDist = path.join(dir, 'web')
    await fs.mkdir(botHome, { recursive: true })
    await fs.mkdir(otherHome, { recursive: true })
    await fs.mkdir(webDist, { recursive: true })
    await fs.writeFile(path.join(webDist, 'index.html'), '<!doctype html><html><body>ok</body></html>')

    const eventBus = createEventBus({ validatePayloads: false })
    const helperBot = makeBotSummary({ id: 'helper', name: 'Helper', homeDir: botHome })
    const otherBot = makeBotSummary({ id: 'other', name: 'Other', homeDir: otherHome })

    const ownedWf = {
      id: 'wf-helper-1',
      name: 'Release Notes',
      description: 'Summarizes commits for /Users/alice/secret-repo',
      enabled: false,
      authorKind: 'bot' as const,
      authorBotId: 'helper',
      ownerBotId: 'helper',
      ownerBotName: 'Helper',
      runAsBotId: 'helper',
      sourceMessageId: null,
      currentRevision: 2,
      code: 'return { ok: true };',
      permissions: ['opengit-read:*'],
      createdAt: 1000,
      updatedAt: 2000,
    }
    const otherWf = {
      ...ownedWf,
      id: 'wf-other-1',
      name: 'Other Bot Secret Flow',
      authorBotId: 'other',
      ownerBotId: 'other',
      ownerBotName: 'Other',
      runAsBotId: 'other',
    }
    const systemWf = {
      ...ownedWf,
      id: 'system.assign-issue-to-agent',
      name: 'Assign to Agent',
      authorKind: 'system' as const,
      authorBotId: null,
      ownerBotId: null,
      ownerBotName: null,
      runAsBotId: null,
      enabled: true,
    }
    const workspaceWf = {
      ...ownedWf,
      id: 'wf-workspace-1',
      name: 'Legacy Workspace Flow',
      authorKind: 'user' as const,
      authorBotId: null,
      ownerBotId: null,
      ownerBotName: null,
      runAsBotId: 'helper',
      enabled: true,
    }
    const allWorkflows = [ownedWf, otherWf, systemWf, workspaceWf]

    const ownedRun = {
      id: 'run-helper-1',
      workflowId: ownedWf.id,
      workflowName: ownedWf.name,
      revision: 2,
      codeSnapshot: ownedWf.code,
      permissionsSnapshot: ownedWf.permissions,
      runAsBotId: 'helper',
      status: 'succeeded' as const,
      input: { repoPath: '/Users/alice/secret-repo', tag: 'v1.0' },
      output: { summary: 'Done in /Users/alice/secret-repo' },
      error: null,
      trigger: { kind: 'bot' as const, actorBotId: 'helper' },
      waitState: null,
      createdAt: 2100,
      startedAt: 2101,
      finishedAt: 2150,
      updatedAt: 2150,
    }
    const ownedSteps = [
      {
        runId: ownedRun.id,
        seq: 1,
        name: 'collect',
        kind: 'step' as const,
        status: 'succeeded' as const,
        toolName: null,
        argsSummary: 'reading /Users/alice/secret-repo',
        result: { repoPath: '/Users/alice/secret-repo', count: 3 },
        error: null,
        attempts: 1,
        startedAt: 2101,
        finishedAt: 2140,
      },
    ]

    const { bots: botsStub } = makeMockBots(botHome)
    botsStub.list = vi.fn(async () => ({
      bots: [helperBot, otherBot],
      groups: [],
      builtinGroupCollapsed: { pinned: false, ungrouped: false },
      defaultModel: SAMPLE_MODEL,
      defaultReasoningEffort: 'medium' as const,
      models: [SAMPLE_MODEL],
      degraded: null,
    }))

    const workflowsStub = {
      list: async (opts?: { ownerBotId?: string | null }) =>
        opts?.ownerBotId !== undefined
          ? allWorkflows.filter((w) => w.ownerBotId === opts.ownerBotId)
          : allWorkflows,
      get: async (id: string) => allWorkflows.find((w) => w.id === id) ?? null,
      listActions: async () => [
        {
          id: 'act-1',
          name: 'Draft Notes',
          description: 'Action description',
          icon: null,
          placement: 'issue.context-menu' as const,
          workflowId: ownedWf.id,
          enabled: false,
          order: 10,
          authorKind: 'bot' as const,
          authorBotId: 'helper',
          createdAt: 1500,
          updatedAt: 1500,
        },
      ],
      listRuns: async (opts?: { workflowId?: string; ownerBotId?: string }) => {
        if (opts?.workflowId) return opts.workflowId === ownedWf.id ? [ownedRun] : []
        if (opts?.ownerBotId) return opts.ownerBotId === 'helper' ? [ownedRun] : []
        return [ownedRun]
      },
      getRun: async (runId: string) =>
        runId === ownedRun.id ? { run: ownedRun, steps: ownedSteps, workflow: ownedWf } : null,
    }

    const server = createRemoteWebServer({
      dataDir: () => dir,
      bots: botsStub,
      getBotHomeDir: (id) => (id === 'helper' ? botHome : id === 'other' ? otherHome : null),
      workflows: workflowsStub,
      eventBus,
      webDistDir: webDist,
      initialSettings: { enabled: true, port: 0 },
      allowEphemeralPort: true,
    })
    cleanups.push(async () => {
      await server.close()
      eventBus.dispose()
      await fs.rm(dir, { recursive: true, force: true })
    })
    const status = await server.start()
    const { apiKey } = await server.api.generateApiKey()

    // Unauthenticated -> 401
    const unauth = await fetch(`${status.url}/api/bots/helper/workflows`)
    expect(unauth.status).toBe(401)

    const loginRes = await fetch(`${status.url}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey }),
    })
    const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]

    // List returns ONLY helper's owned workflows (not other, system, or workspace)
    const listRes = await fetch(`${status.url}/api/bots/helper/workflows`, { headers: { Cookie: cookie } })
    expect(listRes.status).toBe(200)
    const listBody = (await listRes.json()) as { workflows: Array<{ id: string; description: string; ownerBotName: string; lastRun: { status: string } | null; actionsCount: number }> }
    expect(listBody.workflows.map((w) => w.id)).toEqual(['wf-helper-1'])
    expect(listBody.workflows[0]?.ownerBotName).toBe('Helper')
    expect(listBody.workflows[0]?.lastRun?.status).toBe('succeeded')
    expect(listBody.workflows[0]?.actionsCount).toBe(1)
    expect(listBody.workflows[0]?.description).not.toContain('/Users/alice')

    // Detail returns code/actions/runs for owned workflow, 404 for other-bot/system/workspace
    const detailRes = await fetch(`${status.url}/api/bots/helper/workflows/wf-helper-1`, { headers: { Cookie: cookie } })
    expect(detailRes.status).toBe(200)
    const detailBody = (await detailRes.json()) as { workflow: { code: string }; actions: Array<{ name: string }>; runs: Array<{ id: string }> }
    expect(detailBody.workflow.code).toContain('return { ok: true };')
    expect(detailBody.actions.map((a) => a.name)).toEqual(['Draft Notes'])
    expect(detailBody.runs.map((r) => r.id)).toEqual(['run-helper-1'])

    expect((await fetch(`${status.url}/api/bots/helper/workflows/wf-other-1`, { headers: { Cookie: cookie } })).status).toBe(404)
    expect((await fetch(`${status.url}/api/bots/helper/workflows/system.assign-issue-to-agent`, { headers: { Cookie: cookie } })).status).toBe(404)
    expect((await fetch(`${status.url}/api/bots/helper/workflows/wf-workspace-1`, { headers: { Cookie: cookie } })).status).toBe(404)

    // Run detail sanitizes local paths and strips repoPath
    const runRes = await fetch(`${status.url}/api/bots/helper/workflows/wf-helper-1/runs/run-helper-1`, {
      headers: { Cookie: cookie },
    })
    expect(runRes.status).toBe(200)
    const runBody = (await runRes.json()) as { run: { input: Record<string, unknown>; output: Record<string, unknown> }; steps: Array<{ result: Record<string, unknown> }> }
    expect(runBody.run.input.repoPath).toBeUndefined()
    expect(JSON.stringify(runBody)).not.toContain('/Users/alice/secret-repo')
    expect(runBody.steps[0]?.result.count).toBe(3)

    // Cross-bot run detail -> 404
    expect((await fetch(`${status.url}/api/bots/other/workflows/wf-helper-1/runs/run-helper-1`, { headers: { Cookie: cookie } })).status).toBe(404)

    // All mutating HTTP methods are rejected with 405 Allow: GET
    for (const [method, urlPath] of [
      ['POST', '/api/bots/helper/workflows'],
      ['PATCH', '/api/bots/helper/workflows/wf-helper-1'],
      ['DELETE', '/api/bots/helper/workflows/wf-helper-1'],
      ['POST', '/api/bots/helper/workflows/wf-helper-1/run'],
    ] as const) {
      const mutRes = await fetch(`${status.url}${urlPath}`, {
        method,
        headers: { Cookie: cookie, [REMOTE_WEB_CSRF_HEADER]: '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
      expect(mutRes.status).toBe(405)
      expect(mutRes.headers.get('allow')).toBe('GET')
    }

    // SSE broadcasts bots:workflows ONLY for owned workflows (never system/workspace)
    const controller = new AbortController()
    const sseRes = await fetch(`${status.url}/api/events`, {
      headers: { Cookie: cookie },
      signal: controller.signal,
    })
    const reader = sseRes.body!.getReader()
    const decoder = new TextDecoder()
    await reader.read()

    eventBus.publish('workflows.changed', { kind: 'workflows', workflowId: 'system.assign-issue-to-agent', ownerBotId: null, at: 3000 })
    eventBus.publish('workflows.changed', { kind: 'run', workflowId: 'wf-helper-1', runId: 'run-helper-1', status: 'succeeded', ownerBotId: 'helper', at: 3001 })

    let buffer = ''
    while (!buffer.includes('event: bots:workflows')) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
    }
    controller.abort()
    expect(buffer).toContain('"botId":"helper"')
    expect(buffer).toContain('"workflowId":"wf-helper-1"')
    expect(buffer).not.toContain('system.assign-issue-to-agent')
  })

  test('exposes POST /api/bots/:botId/new-conversation with sanitized response and broadcasts bots:conversation-cleared over SSE', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-rw-new-conv-unit-'))
    const webDist = path.join(dir, 'web')
    await fs.mkdir(webDist, { recursive: true })
    await fs.writeFile(path.join(webDist, 'index.html'), '<!doctype html><html><body>ok</body></html>')
    const eventBus = createEventBus({ validatePayloads: false })
    const { bots, mcp } = makeMockBots(path.join(dir, 'bots', 'helper'))
    bots.newConversation = vi.fn(async (botId: string) => ({
      botId,
      clearedAt: 1_700_000_099_000,
      deletedMessages: 4,
      deletedPins: 1,
      deletedAttachments: 2,
      purgedQueued: 1,
      previousPiSessionFile: '/Users/alice/secret/chat-history.jsonl',
      previousCliSessionId: null,
    }))

    const srv = createRemoteWebServer({
      dataDir: () => dir,
      bots,
      mcp,
      eventBus,
      webDistDir: webDist,
      initialSettings: { enabled: true, port: 0 },
      allowEphemeralPort: true,
    })

    try {
      const status = await srv.start()
      const { apiKey: key } = await srv.api.generateApiKey()
      const loginRes = await fetch(`${status.url}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKey: key }),
      })
      const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]

      const getRes = await fetch(`${status.url}/api/bots/helper/new-conversation`, {
        method: 'GET',
        headers: { Cookie: cookie },
      })
      expect(getRes.status).toBe(405)

      const postRes = await fetch(`${status.url}/api/bots/helper/new-conversation`, {
        method: 'POST',
        headers: { Cookie: cookie, [REMOTE_WEB_CSRF_HEADER]: '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
      expect(postRes.status).toBe(200)
      const body = (await postRes.json()) as Record<string, unknown>
      expect(body.botId).toBe('helper')
      expect(body.deletedMessages).toBe(4)
      expect(body.deletedPins).toBe(1)
      expect(body.deletedAttachments).toBe(2)
      expect(body.purgedQueued).toBe(1)
      expect(body.previousPiSessionFile).toBe('chat-history.jsonl')
      expect(JSON.stringify(body)).not.toContain('/Users/alice')

      // SSE broadcast for bot.conversationCleared -> bots:conversation-cleared
      const controller = new AbortController()
      const sseRes = await fetch(`${status.url}/api/events`, {
        headers: { Cookie: cookie },
        signal: controller.signal,
      })
      const reader = sseRes.body!.getReader()
      const decoder = new TextDecoder()
      await reader.read()

      eventBus.publish('bot.conversationCleared', {
        botId: 'helper',
        clearedAt: 1_700_000_099_000,
        deletedMessages: 4,
        deletedPins: 1,
        deletedAttachments: 2,
        purgedQueued: 1,
      })

      let buffer = ''
      while (!buffer.includes('event: bots:conversation-cleared')) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
      }
      controller.abort()
      expect(buffer).toContain('"botId":"helper"')
      expect(buffer).toContain('"deletedMessages":4')
      expect(buffer).toContain('"purgedQueued":1')
    } finally {
      await srv.close()
      eventBus.dispose()
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  test('exposes sanitized GET /api/bots/:id/channel, supports sub-bot detail/PATCH/prompt/delete, and rejects top-level-only sub-bot mutations (#185)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-remote-subbot-unit-'))
    const webDist = path.join(dir, 'dist')
    await fs.mkdir(webDist, { recursive: true })
    await fs.writeFile(path.join(webDist, 'index.html'), '<!doctype html><html><body>ok</body></html>')
    const eventBus = createEventBus()

    const { bots, mcp } = makeMockBots(path.join(dir, 'bots', 'helper'))
    const subSummary = makeBotSummary({
      id: 'sub-worker',
      name: 'Sub Worker',
      parentBotId: 'helper',
      homeDir: '/Users/alice/Library/Application Support/opengit/bots/sub-worker',
      groupId: null,
      pinned: false,
    })

    bots.list = vi.fn(async () => ({
      bots: [makeBotSummary({ homeDir: path.join(dir, 'bots', 'helper') }), subSummary],
      groups: [],
      builtinGroupCollapsed: { pinned: false, ungrouped: false },
      models: [SAMPLE_MODEL],
      defaultModel: SAMPLE_MODEL,
      defaultReasoningEffort: 'medium' as const,
    }))
    bots.open = vi.fn(async (botId: string): Promise<BotDetail> => ({
      bot: botId === 'sub-worker' ? subSummary : makeBotSummary({ homeDir: path.join(dir, 'bots', 'helper') }),
      transcript: EMPTY_TRANSCRIPT,
      model: SAMPLE_MODEL,
      reasoningEffort: 'medium',
      models: [SAMPLE_MODEL],
    }))
    bots.update = vi.fn(async (botId, patch) => ({
      ...(botId === 'sub-worker' ? subSummary : makeBotSummary({ homeDir: path.join(dir, 'bots', 'helper') })),
      ...(patch.name ? { name: patch.name } : {}),
      ...(patch.about !== undefined ? { about: patch.about } : {}),
    }))
    bots.setPinned = vi.fn(async (botId) => {
      if (botId === 'sub-worker') throw new Error('Sub-bots cannot be pinned.')
      return makeBotSummary()
    })
    bots.setBotGroup = vi.fn(async (botId) => {
      if (botId === 'sub-worker') throw new Error('Sub-bots cannot be assigned to sections.')
      return makeBotSummary()
    })
    bots.getTeam = vi.fn(async (botId) => {
      if (botId === 'sub-worker') throw new Error('Only top-level bots lead a team.')
      return {
        teamId: 'helper',
        leaderBotId: 'helper',
        participants: [
          {
            botId: 'helper',
            name: 'Helper',
            role: 'leader' as const,
            status: 'idle' as const,
            busy: false,
            compacting: false,
            waitingApproval: false,
            queuedCount: 0,
            avatarKind: 'emoji' as const,
            avatarColor: 'blue',
            avatarEmoji: '🤖',
            avatarImageVersion: null,
            highWaterMark: 2,
            leftAt: null,
          },
          {
            botId: 'sub-worker',
            name: 'Sub Worker',
            role: 'member' as const,
            status: 'idle' as const,
            busy: false,
            compacting: false,
            waitingApproval: false,
            queuedCount: 0,
            avatarKind: 'emoji' as const,
            avatarColor: 'green',
            avatarEmoji: '🦊',
            avatarImageVersion: null,
            highWaterMark: 2,
            leftAt: null,
          },
        ],
        events: [
          {
            teamId: 'helper',
            seq: 2,
            type: 'message.posted' as const,
            actorBotId: 'helper',
            at: 1_700_000_005_000,
            payload: {
              senderBotId: 'helper',
              senderNameAtSend: 'Helper',
              recipientBotId: 'sub-worker',
              mentions: [{ botId: 'sub-worker', nameAtSend: 'Sub Worker' }],
              text: 'Check /Users/alice/private/report.md please',
            },
          },
        ],
        hasMore: false,
        oldestSeq: 2,
        newestSeq: 2,
        latestSeq: 2,
        totalEvents: 1,
      }
    })

    const srv = createRemoteWebServer({
      dataDir: () => dir,
      bots,
      mcp,
      eventBus,
      webDistDir: webDist,
      initialSettings: { enabled: true, port: 0 },
      allowEphemeralPort: true,
    })

    try {
      const status = await srv.start()
      const { apiKey: key } = await srv.api.generateApiKey()
      const loginRes = await fetch(`${status.url}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKey: key }),
      })
      const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]
      const csrfHeaders = { Cookie: cookie, [REMOTE_WEB_CSRF_HEADER]: '1', 'Content-Type': 'application/json' }

      // GET /api/bots/helper/team returns sanitized team detail
      const teamRes = await fetch(`${status.url}/api/bots/helper/team?filter=messages&limit=25`, {
        headers: { Cookie: cookie },
      })
      expect(teamRes.status).toBe(200)
      const teamBody = (await teamRes.json()) as { teamId: string; participants: Array<{ botId: string }>; events: unknown[] }
      expect(teamBody.teamId).toBe('helper')
      expect(teamBody.participants.map((p) => p.botId)).toEqual(['helper', 'sub-worker'])
      expect(JSON.stringify(teamBody)).not.toContain('/Users/alice')

      // Invalid filter / beforeSeq -> 400; non-GET -> 405; sub-bot team -> 400
      expect((await fetch(`${status.url}/api/bots/helper/team?filter=bogus`, { headers: { Cookie: cookie } })).status).toBe(400)
      expect((await fetch(`${status.url}/api/bots/helper/team?beforeSeq=0`, { headers: { Cookie: cookie } })).status).toBe(400)
      expect((await fetch(`${status.url}/api/bots/helper/team`, { method: 'POST', headers: csrfHeaders, body: '{}' })).status).toBe(405)
      expect((await fetch(`${status.url}/api/bots/sub-worker/team`, { headers: { Cookie: cookie } })).status).toBe(400)

      // Sub-bot detail + sanitized DTO
      const detailRes = await fetch(`${status.url}/api/bots/sub-worker`, { headers: { Cookie: cookie } })
      expect(detailRes.status).toBe(200)
      const detailBody = (await detailRes.json()) as { bot: Record<string, unknown> }
      expect(detailBody.bot.parentBotId).toBe('helper')
      expect(detailBody.bot.homeDir).toBeUndefined()

      // Sub-bot PATCH succeeds for name/about, rejects parentBotId/groupId/pinned
      const patchOk = await fetch(`${status.url}/api/bots/sub-worker`, {
        method: 'PATCH',
        headers: csrfHeaders,
        body: JSON.stringify({ name: 'Renamed Sub', about: 'New role' }),
      })
      expect(patchOk.status).toBe(200)
      expect(((await patchOk.json()) as { name: string }).name).toBe('Renamed Sub')

      for (const badPatch of [{ parentBotId: null }, { groupId: 'grp-1' }, { pinned: true }]) {
        const res = await fetch(`${status.url}/api/bots/sub-worker`, {
          method: 'PATCH',
          headers: csrfHeaders,
          body: JSON.stringify(badPatch),
        })
        expect(res.status).toBe(400)
      }

      // Pin & group endpoints reject sub-bots with 400
      expect(
        (await fetch(`${status.url}/api/bots/sub-worker/pin`, { method: 'POST', headers: csrfHeaders, body: JSON.stringify({ pinned: true }) })).status,
      ).toBe(400)
      expect(
        (await fetch(`${status.url}/api/bots/sub-worker/group`, { method: 'POST', headers: csrfHeaders, body: JSON.stringify({ groupId: 'grp-1' }) })).status,
      ).toBe(400)

      // Direct prompt to sub-bot works
      const promptRes = await fetch(`${status.url}/api/bots/sub-worker/prompt`, {
        method: 'POST',
        headers: csrfHeaders,
        body: JSON.stringify({ text: 'Hello sub-bot' }),
      })
      expect(promptRes.status).toBe(200)
    } finally {
      await srv.close()
      eventBus.dispose()
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  test('serves messageCollapseMaxLines in GET /api/bots and broadcasts live deduplicated bots:settings SSE updates (#242)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-remote-collapse-unit-'))
    const webDist = path.join(dir, 'dist')
    await fs.mkdir(webDist, { recursive: true })
    await fs.writeFile(path.join(webDist, 'index.html'), '<!doctype html><html><body>ok</body></html>')
    const eventBus = createEventBus()
    let currentCollapseMaxLines = 18
    const { bots: botsStub, mcp } = makeMockBots(path.join(dir, 'bots', 'helper'))

    const srv = createRemoteWebServer({
      dataDir: () => dir,
      bots: botsStub,
      mcp,
      getMessageCollapseMaxLines: () => currentCollapseMaxLines,
      eventBus,
      webDistDir: webDist,
      initialSettings: { enabled: true, port: 0 },
      allowEphemeralPort: true,
    })

    try {
      const status = await srv.start()
      const { apiKey: key } = await srv.api.generateApiKey()
      const loginRes = await fetch(`${status.url}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKey: key }),
      })
      const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]

      // Initial GET /api/bots includes messageCollapseMaxLines
      const listRes = await fetch(`${status.url}/api/bots`, { headers: { Cookie: cookie } })
      expect(listRes.status).toBe(200)
      const listBody = (await listRes.json()) as { messageCollapseMaxLines: number }
      expect(listBody.messageCollapseMaxLines).toBe(18)

      // Connect SSE and verify live bots:settings broadcasts on bot.settings / settings.changed with deduplication
      const controller = new AbortController()
      const sseRes = await fetch(`${status.url}/api/events`, {
        headers: { Cookie: cookie, Accept: 'text/event-stream' },
        signal: controller.signal,
      })
      expect(sseRes.status).toBe(200)
      const reader = sseRes.body!.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      const readUntil = async (needle: string): Promise<string> => {
        const deadline = Date.now() + 4000
        while (!buffer.includes(needle) && Date.now() < deadline) {
          const chunk = await reader.read()
          if (chunk.done) break
          buffer += decoder.decode(chunk.value, { stream: true })
        }
        return buffer
      }

      await readUntil(': connected')

      currentCollapseMaxLines = 0
      eventBus.publish('bot.settings', { messageCollapseMaxLines: 0 })
      // Duplicate publish with same value must be deduped
      eventBus.publish('bot.settings', { messageCollapseMaxLines: 0 })
      await readUntil('"messageCollapseMaxLines":0')

      currentCollapseMaxLines = 42
      eventBus.publish('bot.settings', { messageCollapseMaxLines: 42 })
      await readUntil('"messageCollapseMaxLines":42')

      controller.abort()

      const settingsFrames = buffer
        .split('\n\n')
        .filter((frame) => frame.startsWith('event: bots:settings'))
      expect(settingsFrames).toEqual([
        'event: bots:settings\ndata: {"messageCollapseMaxLines":0}',
        'event: bots:settings\ndata: {"messageCollapseMaxLines":42}',
      ])

      // Subsequent GET /api/bots reflects updated value
      const listRes2 = await fetch(`${status.url}/api/bots`, { headers: { Cookie: cookie } })
      const listBody2 = (await listRes2.json()) as { messageCollapseMaxLines: number }
      expect(listBody2.messageCollapseMaxLines).toBe(42)
    } finally {
      await srv.close()
      eventBus.dispose()
      await fs.rm(dir, { recursive: true, force: true })
    }
  })
})
