import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAiApi } from '../src/main/ai'
import { createPiBackend } from '../src/main/piBackend'
import { createFileModelsStore } from '../src/main/piModelsStore'
import { DEFAULT_SETTINGS, mergeSettings, normalizeAiSettings } from '../src/shared/settings'
import type { AiCatalogChangedEvent, AiSettings } from '../src/shared/types'

const cleanups: (() => Promise<void>)[] = []
const ORIGINAL_PI_OFFLINE = process.env.PI_OFFLINE

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  if (ORIGINAL_PI_OFFLINE === undefined) delete process.env.PI_OFFLINE
  else process.env.PI_OFFLINE = ORIGINAL_PI_OFFLINE
})

interface StandInCatalogModel {
  id: string
  name: string
  api: string
  provider: string
  baseUrl: string
  reasoning: boolean
  input: ('text' | 'image')[]
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number }
  contextWindow: number
  maxTokens: number
}

function makeAnthropicCatalogModel(id: string, name: string): StandInCatalogModel {
  return {
    id,
    name,
    api: 'anthropic-messages',
    provider: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    reasoning: true,
    input: ['text', 'image'],
    cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    contextWindow: 200_000,
    maxTokens: 16_384,
  }
}

function makeOpenAiCatalogModel(id: string, name: string): StandInCatalogModel {
  return {
    id,
    name,
    api: 'openai-responses',
    provider: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    reasoning: true,
    input: ['text', 'image'],
    cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 16_384,
  }
}

interface CatalogRequestRecord {
  providerId: string
  url: string
  ifNoneMatch?: string
}

async function startStandInCatalogServer(
  handler: (
    providerId: string,
    req: IncomingMessage,
    res: ServerResponse,
  ) => void | Promise<void>,
): Promise<{ url: string; requests: CatalogRequestRecord[]; close: () => Promise<void> }> {
  const requests: CatalogRequestRecord[] = []
  const server = createServer((req, res) => {
    const url = req.url ?? '/'
    const match = /^\/api\/models\/providers\/([^/?]+)/.exec(url)
    const providerId = match ? decodeURIComponent(match[1]) : ''
    requests.push({
      providerId,
      url,
      ...(typeof req.headers['if-none-match'] === 'string' ? { ifNoneMatch: req.headers['if-none-match'] } : {}),
    })
    void Promise.resolve(handler(providerId, req, res)).catch(() => {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  const close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections?.()
      server.close(() => resolve())
    })
  cleanups.push(close)
  return { url: `http://127.0.0.1:${port}`, requests, close }
}

async function startMockAnthropicEndpoint(
  onRequest: (body: Record<string, unknown>, headers: IncomingMessage['headers']) => { text: string },
): Promise<string> {
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => {
      const body = JSON.parse(raw || '{}') as Record<string, unknown>
      const { text } = onRequest(body, req.headers)
      const sse = [
        `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: body.model ?? 'claude', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`,
        `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })}\n\n`,
        `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
        `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } })}\n\n`,
        `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
      ].join('')
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(sse)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
  return `http://127.0.0.1:${port}`
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

const FUTURE_LAST_MODIFIED = 'Wed, 31 Dec 2099 00:00:00 GMT'

describe('OpenGit persistent Pi ModelsStore', () => {
  it('persists entries atomically inside agent-runtime, handles concurrent writes, and tolerates corrupt files', async () => {
    const agentDir = await makeTempDir('opengit-models-store-')
    const storePath = path.join(agentDir, 'models-store.json')
    const store = createFileModelsStore(() => storePath)

    // Missing file degrades cleanly to empty.
    expect(await store.read('anthropic')).toBeUndefined()
    expect(await store.inspectSummary()).toEqual({
      hasCachedCatalog: false,
      lastSuccessAt: null,
      providerIds: [],
    })

    // Concurrent writes for multiple providers do not clobber each other.
    await Promise.all([
      store.write('anthropic', {
        models: [makeAnthropicCatalogModel('claude-a', 'Claude A') as unknown as Record<string, unknown>],
        lastModified: Date.parse(FUTURE_LAST_MODIFIED),
        checkedAt: 1_700_000_000_000,
        etag: '"a1"',
        source: 'https://catalog.example.test',
      }),
      store.write('openai', {
        models: [{ id: 'gpt-future', provider: 'openai' }],
        lastModified: Date.parse(FUTURE_LAST_MODIFIED),
        checkedAt: 1_700_000_005_000,
        etag: '"o1"',
      }),
    ])

    const entries = await fs.readdir(agentDir)
    expect(entries).toEqual(['models-store.json'])

    const anthropic = await store.read('anthropic')
    const openai = await store.read('openai')
    expect(anthropic?.models).toHaveLength(1)
    expect(anthropic?.etag).toBe('"a1"')
    expect(anthropic?.source).toBe('https://catalog.example.test')
    expect(openai?.models).toHaveLength(1)
    expect(openai?.source).toBeUndefined()

    expect(await store.inspectSummary()).toEqual({
      hasCachedCatalog: true,
      lastSuccessAt: 1_700_000_005_000,
      providerIds: ['anthropic', 'openai'],
    })

    // Failed empty entries (no models and no lastModified) are not treated as usable cached catalogs.
    await store.delete('anthropic')
    await store.delete('openai')
    await store.write('anthropic', { models: [], checkedAt: 1_700_000_010_000 })
    expect(await store.inspectSummary()).toEqual({
      hasCachedCatalog: false,
      lastSuccessAt: null,
      providerIds: [],
    })

    // Corrupt JSON file degrades gracefully without throwing.
    await fs.writeFile(storePath, '{not valid json', 'utf8')
    expect(await store.read('anthropic')).toBeUndefined()
    expect(await store.inspectSummary()).toEqual({
      hasCachedCatalog: false,
      lastSuccessAt: null,
      providerIds: [],
    })
  })
})

describe('Pi SDK built-in model catalog refresh with cached fallback', () => {
  it('refreshes built-in models via ModelRuntime, persists in profile agent-runtime, and survives offline restart', async () => {
    delete process.env.PI_OFFLINE
    const profileDir = await makeTempDir('opengit-profile-catalog-')
    const agentDir = path.join(profileDir, 'agent-runtime')
    const fakeHome = await makeTempDir('opengit-fake-home-')
    const prevHome = process.env.HOME
    const prevPiDir = process.env.PI_CODING_AGENT_DIR
    process.env.HOME = fakeHome
    delete process.env.PI_CODING_AGENT_DIR
    cleanups.push(async () => {
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
      if (prevPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR
      else process.env.PI_CODING_AGENT_DIR = prevPiDir
    })

    const server = await startStandInCatalogServer((providerId, _req, res) => {
      if (providerId === 'anthropic') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'last-modified': FUTURE_LAST_MODIFIED,
          etag: '"v1"',
        })
        res.end(JSON.stringify([makeAnthropicCatalogModel('claude-catalog-v1', 'Claude Catalog V1')]))
        return
      }
      res.writeHead(404)
      res.end()
    })

    const ai: AiSettings = {
      providers: [
        {
          id: 'anthropic',
          name: 'Anthropic',
          kind: 'builtin',
          enabled: true,
          apiKey: 'sk-ant-test',
          models: [],
        },
      ],
      defaultModel: null,
      chatModel: null,
    }

    let persistedAi: AiSettings = ai
    let settingsQueue: Promise<void> = Promise.resolve()
    const settingsFile = path.join(profileDir, 'settings.json')
    const writePersistedAi = async (next: AiSettings): Promise<void> => {
      persistedAi = next
      await fs.mkdir(profileDir, { recursive: true })
      await fs.writeFile(settingsFile, `${JSON.stringify({ ai: next }, null, 2)}\n`, 'utf8')
    }
    const persistCatalogSettings = (mutate: (latest: AiSettings) => AiSettings | null): Promise<AiSettings> => {
      const run = settingsQueue.then(async () => {
        const next = mutate(persistedAi)
        if (!next) return persistedAi
        const merged = mergeSettings({ ...DEFAULT_SETTINGS, ai: persistedAi }, { ai: next }).ai
        await writePersistedAi(merged)
        return merged
      })
      settingsQueue = run.then(
        () => undefined,
        () => undefined,
      )
      return run
    }

    const events: AiCatalogChangedEvent[] = []
    const backend1 = createPiBackend({
      agentDir: () => agentDir,
      initialSettings: ai,
      catalogBaseUrl: server.url,
      persistCatalogSettings,
      readLatestSettings: async () => persistedAi,
      onCatalogChanged: (event) => events.push(event),
    })
    cleanups.push(async () => backend1.shutdown())

    // Before refresh, bundled models exist (seeded enabled on rollout) and remote-only model does not.
    const beforeModels = await backend1.listAvailableModels()
    expect(beforeModels.length).toBeGreaterThan(0)
    expect(beforeModels.some((m) => m.id === 'claude-catalog-v1')).toBe(false)
    expect(persistedAi.knownBuiltinModels?.length).toBeGreaterThan(0)
    expect(persistedAi.disabledModels).toBeUndefined()

    // Refresh pulls the newer catalog through Pi's ModelRuntime.
    const status = await backend1.refreshModelCatalog!({ force: false })
    expect(status.state).toBe('ready')
    expect(status.refreshing).toBe(false)
    expect(status.error).toBeNull()
    expect(status.hasCachedCatalog).toBe(true)
    expect(status.lastSuccessAt).toBeTypeOf('number')
    expect(events.some((e) => e.status.state === 'refreshing')).toBe(true)
    expect(events.some((e) => e.status.state === 'ready' && e.catalogChanged)).toBe(true)

    // Newly discovered built-in model is auto-disabled by default: excluded from selectable lists,
    // visible as disabled in the management list, and persisted in knownBuiltinModels + disabledModels.
    expect((await backend1.listAvailableModels()).some((m) => m.id === 'claude-catalog-v1')).toBe(false)
    expect((await backend1.listChatModels()).some((m) => m.id === 'claude-catalog-v1')).toBe(false)
    const afterManageable = await backend1.listManageableModels!()
    expect(afterManageable.find((m) => m.provider === 'anthropic' && m.id === 'claude-catalog-v1')).toMatchObject({
      disabled: true,
      isBuiltinCatalog: true,
    })
    expect(persistedAi.knownBuiltinModels).toContain('anthropic/claude-catalog-v1')
    expect(persistedAi.disabledModels).toContain('anthropic/claude-catalog-v1')

    const afterCatalog = await backend1.listCatalogProviders()
    expect(afterCatalog.find((p) => p.id === 'anthropic')?.models.some((m) => m.id === 'claude-catalog-v1')).toBe(true)

    // Explicitly enabling the model makes it selectable immediately and persists across offline restart.
    const enabledAi = mergeSettings(
      { ...DEFAULT_SETTINGS, ai: persistedAi },
      { ai: { disabledModels: (persistedAi.disabledModels ?? []).filter((k) => k !== 'anthropic/claude-catalog-v1') } },
    ).ai
    await writePersistedAi(enabledAi)
    await backend1.syncSettings(enabledAi)
    expect((await backend1.listAvailableModels()).some((m) => m.provider === 'anthropic' && m.id === 'claude-catalog-v1')).toBe(true)

    // Persisted strictly inside OpenGit's profile agent-runtime, never ~/.pi/agent.
    const storeFile = path.join(agentDir, 'models-store.json')
    const rawCache = await fs.readFile(storeFile, 'utf8')
    expect(rawCache).toContain('claude-catalog-v1')
    await expect(fs.access(path.join(fakeHome, '.pi', 'agent', 'models-store.json'))).rejects.toThrow()

    // Shut down backend1 and stop the catalog server to simulate an offline restart.
    backend1.shutdown()
    await server.close()
    process.env.PI_OFFLINE = '1'

    const reloadedDiskAi = normalizeAiSettings((JSON.parse(await fs.readFile(settingsFile, 'utf8')) as { ai: unknown }).ai)
    const backend2 = createPiBackend({
      agentDir: () => agentDir,
      initialSettings: reloadedDiskAi,
      catalogBaseUrl: server.url,
    })
    cleanups.push(async () => backend2.shutdown())

    // Offline startup restores the cached built-in model immediately and keeps it enabled.
    const offlineModels = await backend2.listAvailableModels()
    expect(offlineModels.some((m) => m.provider === 'anthropic' && m.id === 'claude-catalog-v1')).toBe(true)
    const offlineCatalog = await backend2.listCatalogProviders()
    expect(offlineCatalog.find((p) => p.id === 'anthropic')?.models.some((m) => m.id === 'claude-catalog-v1')).toBe(true)
    const offlineStatus = await backend2.getCatalogRefreshStatus!()
    expect(offlineStatus.hasCachedCatalog).toBe(true)
    expect(offlineStatus.lastSuccessAt).toBeTypeOf('number')
  })

  it('manual refresh forces a new catalog check even within Pi freshness window and handles 304 revalidation', async () => {
    delete process.env.PI_OFFLINE
    const agentDir = await makeTempDir('opengit-catalog-manual-')
    let mode: 'v1' | 'v2' | '304' = 'v1'

    const server = await startStandInCatalogServer((providerId, req, res) => {
      if (providerId !== 'anthropic') {
        res.writeHead(404)
        res.end()
        return
      }
      if (mode === '304' && req.headers['if-none-match'] === '"v2"') {
        res.writeHead(304, { etag: '"v2"' })
        res.end()
        return
      }
      if (mode === 'v1') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'last-modified': FUTURE_LAST_MODIFIED,
          etag: '"v1"',
        })
        res.end(JSON.stringify([makeAnthropicCatalogModel('claude-v1', 'Claude V1')]))
        return
      }
      res.writeHead(200, {
        'content-type': 'application/json',
        'last-modified': FUTURE_LAST_MODIFIED,
        etag: '"v2"',
      })
      res.end(JSON.stringify([makeAnthropicCatalogModel('claude-v2', 'Claude V2')]))
    })

    const backend = createPiBackend({
      agentDir: () => agentDir,
      initialSettings: {
        providers: [
          {
            id: 'anthropic',
            name: 'Anthropic',
            kind: 'builtin',
            enabled: true,
            apiKey: 'sk-ant-test',
            models: [],
          },
        ],
        defaultModel: null,
        chatModel: null,
      },
      catalogBaseUrl: server.url,
    })
    cleanups.push(async () => backend.shutdown())

    await backend.refreshModelCatalog!({ force: false })
    expect(server.requests.filter((r) => r.providerId === 'anthropic')).toHaveLength(1)
    expect((await backend.listAvailableModels()).some((m) => m.id === 'claude-v1')).toBe(false)
    expect((await backend.listManageableModels!()).find((m) => m.id === 'claude-v1')).toMatchObject({
      disabled: true,
      isBuiltinCatalog: true,
    })

    // Within freshness window, non-forced refresh skips the network request.
    mode = 'v2'
    await backend.refreshModelCatalog!({ force: false })
    expect(server.requests.filter((r) => r.providerId === 'anthropic')).toHaveLength(1)
    expect((await backend.listManageableModels!()).some((m) => m.id === 'claude-v1')).toBe(true)

    // Manual forced refresh bypasses freshness window, sends If-None-Match, and loads v2 (auto-disabled).
    const forcedStatus = await backend.refreshModelCatalog!({ force: true })
    expect(forcedStatus.state).toBe('ready')
    const anthropicReqs = server.requests.filter((r) => r.providerId === 'anthropic')
    expect(anthropicReqs).toHaveLength(2)
    expect(anthropicReqs[1].ifNoneMatch).toBe('"v1"')
    const v2Manageable = await backend.listManageableModels!()
    expect(v2Manageable.find((m) => m.id === 'claude-v2')).toMatchObject({
      disabled: true,
      isBuiltinCatalog: true,
    })
    expect(v2Manageable.some((m) => m.id === 'claude-v1')).toBe(false)
    expect((await backend.listAvailableModels()).some((m) => m.id === 'claude-v2')).toBe(false)

    // 304 Not Modified keeps v2 present in catalog and stays healthy.
    mode = '304'
    const revalidatedStatus = await backend.refreshModelCatalog!({ force: true })
    expect(revalidatedStatus.state).toBe('ready')
    expect((await backend.listManageableModels!()).some((m) => m.id === 'claude-v2')).toBe(true)
  })

  it('retains the previous cached catalog and reports non-blocking errors on HTTP failure, timeout, and unreachable server', async () => {
    delete process.env.PI_OFFLINE
    const agentDir = await makeTempDir('opengit-catalog-fail-')
    let mode: 'ok' | 'http500' | 'hang' = 'ok'

    const server = await startStandInCatalogServer((providerId, _req, res) => {
      if (providerId !== 'anthropic') {
        res.writeHead(404)
        res.end()
        return
      }
      if (mode === 'ok') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'last-modified': FUTURE_LAST_MODIFIED,
          etag: '"ok-1"',
        })
        res.end(JSON.stringify([makeAnthropicCatalogModel('claude-cached-ok', 'Claude Cached OK')]))
        return
      }
      if (mode === 'http500') {
        res.writeHead(500, { 'content-type': 'text/plain' })
        res.end('Internal server error')
        return
      }
      // 'hang': intentionally never ends to exercise timeout bounding.
    })

    // Seed successful cached catalog first, then enable the newly discovered model.
    let failTestAi: AiSettings = {
      providers: [
        {
          id: 'anthropic',
          name: 'Anthropic',
          kind: 'builtin',
          enabled: true,
          apiKey: 'sk-ant-test',
          models: [],
        },
      ],
      defaultModel: null,
      chatModel: null,
    }
    const backend = createPiBackend({
      agentDir: () => agentDir,
      initialSettings: failTestAi,
      catalogBaseUrl: server.url,
      catalogRefreshTimeoutMs: 250,
      persistCatalogSettings: async (mutate) => {
        const next = mutate(failTestAi)
        if (next) failTestAi = next
        return failTestAi
      },
      readLatestSettings: async () => failTestAi,
    })
    cleanups.push(async () => backend.shutdown())

    const okStatus = await backend.refreshModelCatalog!({ force: true })
    expect(okStatus.state).toBe('ready')
    expect((await backend.listAvailableModels()).some((m) => m.id === 'claude-cached-ok')).toBe(false)
    expect((await backend.listManageableModels!()).find((m) => m.id === 'claude-cached-ok')?.disabled).toBe(true)
    // User enables claude-cached-ok so it is usable across subsequent failure/timeout/restart fallbacks.
    failTestAi = { ...failTestAi, disabledModels: undefined }
    await backend.syncSettings(failTestAi)
    expect((await backend.listAvailableModels()).some((m) => m.id === 'claude-cached-ok')).toBe(true)

    // 1. HTTP 500 leaves cached model usable and reports a non-blocking error.
    mode = 'http500'
    const errStatus = await backend.refreshModelCatalog!({ force: true })
    expect(errStatus.state).toBe('error')
    expect(errStatus.refreshing).toBe(false)
    expect(errStatus.hasCachedCatalog).toBe(true)
    expect(errStatus.error).toMatch(/Anthropic/i)
    expect(errStatus.providerErrors?.[0]?.providerId).toBe('anthropic')
    expect((await backend.listAvailableModels()).some((m) => m.id === 'claude-cached-ok')).toBe(true)

    // 2. Timeout bounds the request and leaves cached model usable.
    mode = 'hang'
    const started = Date.now()
    const timeoutStatus = await backend.refreshModelCatalog!({ force: true, timeoutMs: 250 })
    expect(Date.now() - started).toBeLessThan(3_000)
    expect(timeoutStatus.state).toBe('error')
    expect(timeoutStatus.error).toMatch(/timed out/i)
    expect(timeoutStatus.hasCachedCatalog).toBe(true)
    expect((await backend.listAvailableModels()).some((m) => m.id === 'claude-cached-ok')).toBe(true)

    // 3. Unreachable server (closed port) leaves cached model usable on a fresh restart too.
    await server.close()
    const backendAfterRestart = createPiBackend({
      agentDir: () => agentDir,
      initialSettings: failTestAi,
      catalogBaseUrl: server.url,
      catalogRefreshTimeoutMs: 1_500,
    })
    cleanups.push(async () => backendAfterRestart.shutdown())

    const unreachableStatus = await backendAfterRestart.refreshModelCatalog!({ force: true })
    expect(unreachableStatus.state).toBe('error')
    expect(unreachableStatus.hasCachedCatalog).toBe(true)
    expect((await backendAfterRestart.listAvailableModels()).some((m) => m.id === 'claude-cached-ok')).toBe(true)
  })

  it('preserves user provider overrides, user-added models, custom providers, and ignores ambient env keys', async () => {
    delete process.env.PI_OFFLINE
    const prevOpenAiKey = process.env.OPENAI_API_KEY
    process.env.OPENAI_API_KEY = 'sk-ambient-openai-should-never-refresh'
    cleanups.push(async () => {
      if (prevOpenAiKey === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = prevOpenAiKey
    })

    const agentDir = await makeTempDir('opengit-catalog-overrides-')
    const observedHeaders: IncomingMessage['headers'][] = []
    const observedModels: unknown[] = []
    const proxyUrl = await startMockAnthropicEndpoint((body, headers) => {
      observedHeaders.push(headers)
      observedModels.push(body.model)
      return { text: 'OK' }
    })

    const catalogServer = await startStandInCatalogServer((providerId, _req, res) => {
      if (providerId === 'anthropic') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'last-modified': FUTURE_LAST_MODIFIED,
          etag: '"override-v1"',
        })
        res.end(JSON.stringify([makeAnthropicCatalogModel('claude-fresh-override', 'Claude Fresh Override')]))
        return
      }
      res.writeHead(404)
      res.end()
    })

    const ai: AiSettings = {
      providers: [
        {
          id: 'anthropic',
          name: 'My Anthropic Proxy',
          kind: 'builtin',
          enabled: true,
          baseUrl: proxyUrl,
          apiKey: 'sk-ant-proxy',
          headers: { 'X-Team': 'opengit-override' },
          models: [
            {
              id: 'my-custom-claude',
              name: 'My Custom Claude',
              images: true,
              reasoning: true,
              reasoningLevels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'],
            },
          ],
        },
        {
          id: 'local-ollama',
          name: 'Local Ollama',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: 'http://127.0.0.1:11434/v1',
          apiKey: '',
          models: [{ id: 'llama3.2', name: 'Llama 3.2', images: false }],
        },
      ],
      defaultModel: { provider: 'anthropic', id: 'my-custom-claude' },
      chatModel: null,
    }

    let currentAi = ai
    const backend = createPiBackend({
      agentDir: () => agentDir,
      initialSettings: currentAi,
      catalogBaseUrl: catalogServer.url,
      persistCatalogSettings: async (mutate) => {
        const next = mutate(currentAi)
        if (next) currentAi = next
        return currentAi
      },
      readLatestSettings: async () => currentAi,
    })
    cleanups.push(async () => backend.shutdown())

    const status = await backend.refreshModelCatalog!({ force: true })
    expect(status.state).toBe('ready')

    // Only the configured built-in provider was refreshed — never ambient env openai or custom local-ollama.
    expect(catalogServer.requests.map((r) => r.providerId)).toEqual(['anthropic'])

    // User-added model under built-in provider and custom endpoint model stay enabled immediately,
    // while newly discovered built-in model is auto-disabled until explicitly enabled.
    const availableBeforeEnable = await backend.listAvailableModels()
    expect(availableBeforeEnable.some((m) => m.provider === 'anthropic' && m.id === 'claude-fresh-override')).toBe(false)
    const customUnderBuiltin = availableBeforeEnable.find((m) => m.provider === 'anthropic' && m.id === 'my-custom-claude')
    const customEndpointModel = availableBeforeEnable.find((m) => m.provider === 'local-ollama' && m.id === 'llama3.2')
    expect(customUnderBuiltin).toBeDefined()
    expect(customUnderBuiltin?.name).toBe('My Custom Claude')
    expect(customUnderBuiltin?.reasoningLevels).toContain('xhigh')
    expect(customEndpointModel).toBeDefined()

    const manageable = await backend.listManageableModels!()
    const freshManaged = manageable.find((m) => m.provider === 'anthropic' && m.id === 'claude-fresh-override')
    expect(freshManaged).toMatchObject({
      providerName: 'My Anthropic Proxy',
      disabled: true,
      isBuiltinCatalog: true,
    })
    expect(manageable.find((m) => m.id === 'my-custom-claude')).toMatchObject({
      disabled: false,
      isBuiltinCatalog: false,
    })
    expect(manageable.find((m) => m.id === 'llama3.2')).toMatchObject({
      disabled: false,
      isBuiltinCatalog: false,
    })

    // Unmodified built-in catalog snapshot exposes the refreshed built-in model without leaking user-added models or proxy baseUrl.
    const catalogProviders = await backend.listCatalogProviders()
    const anthropicCatalog = catalogProviders.find((p) => p.id === 'anthropic')
    expect(anthropicCatalog?.models.some((m) => m.id === 'claude-fresh-override')).toBe(true)
    expect(anthropicCatalog?.models.some((m) => m.id === 'my-custom-claude')).toBe(false)
    expect(anthropicCatalog?.defaultBaseUrl).not.toBe(proxyUrl)

    const api = createAiApi({
      backend,
      loadSettings: async () => ({ ...DEFAULT_SETTINGS, ai: currentAi }),
      saveSettings: async () => {},
    })
    // Testing a disabled model explicitly fails cleanly; enabling it restores access via the proxy & headers.
    expect(await api.test({ provider: 'anthropic', id: 'claude-fresh-override' })).toMatchObject({
      ok: false,
      message: expect.stringMatching(/disabled/i),
    })
    currentAi = {
      ...currentAi,
      disabledModels: (currentAi.disabledModels ?? []).filter((k) => k !== 'anthropic/claude-fresh-override'),
    }
    await backend.syncSettings(currentAi)

    // Requests to BOTH the enabled refreshed built-in model and user-added model still route through the user's proxy baseUrl and custom headers.
    expect(await api.test({ provider: 'anthropic', id: 'claude-fresh-override' })).toMatchObject({ ok: true })
    expect(await api.test({ provider: 'anthropic', id: 'my-custom-claude' })).toMatchObject({ ok: true })
    expect(observedModels).toEqual(['claude-fresh-override', 'my-custom-claude'])
    expect(observedHeaders[0]?.['x-team']).toBe('opengit-override')
    expect(observedHeaders[1]?.['x-team']).toBe('opengit-override')
  })

  it('aborts an in-flight catalog refresh cleanly when the backend shuts down', async () => {
    delete process.env.PI_OFFLINE
    const agentDir = await makeTempDir('opengit-catalog-shutdown-')
    let receivedRequest!: () => void
    const requestSeen = new Promise<void>((resolve) => {
      receivedRequest = resolve
    })

    const server = await startStandInCatalogServer((providerId) => {
      if (providerId === 'anthropic') receivedRequest()
      // Never respond so shutdown must abort it.
    })

    const backend = createPiBackend({
      agentDir: () => agentDir,
      initialSettings: {
        providers: [
          {
            id: 'anthropic',
            name: 'Anthropic',
            kind: 'builtin',
            enabled: true,
            apiKey: 'sk-ant-test',
            models: [],
          },
        ],
        defaultModel: null,
        chatModel: null,
      },
      catalogBaseUrl: server.url,
      catalogRefreshTimeoutMs: 30_000,
    })

    const refreshPromise = backend.refreshModelCatalog!({ force: true })
    await requestSeen
    const started = Date.now()
    backend.shutdown()
    await refreshPromise
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  it('does not silently cancel or falsely report ready when syncSettings runs during an in-flight refresh', async () => {
    delete process.env.PI_OFFLINE
    const agentDir = await makeTempDir('opengit-catalog-concurrent-sync-')

    let anthropicAttempt = 0
    let firstAttemptStarted!: () => void
    const firstAttemptSeen = new Promise<void>((resolve) => {
      firstAttemptStarted = resolve
    })
    let releaseFirstAttempt!: () => void
    const firstAttemptGate = new Promise<void>((resolve) => {
      releaseFirstAttempt = resolve
    })

    const server = await startStandInCatalogServer(async (providerId, _req, res) => {
      if (providerId !== 'anthropic') {
        res.writeHead(404)
        res.end()
        return
      }
      anthropicAttempt++
      const attempt = anthropicAttempt
      if (attempt === 1) {
        firstAttemptStarted()
        await firstAttemptGate
      }
      if (res.writableEnded || res.destroyed) return
      res.writeHead(200, {
        'content-type': 'application/json',
        'last-modified': FUTURE_LAST_MODIFIED,
        etag: `"sync-v${attempt}"`,
      })
      res.end(JSON.stringify([makeAnthropicCatalogModel('claude-after-sync', 'Claude After Sync')]))
    })

    const initialAi: AiSettings = {
      providers: [
        {
          id: 'anthropic',
          name: 'Anthropic',
          kind: 'builtin',
          enabled: true,
          apiKey: 'sk-ant-test',
          models: [],
        },
      ],
      defaultModel: null,
      chatModel: null,
    }

    const backend = createPiBackend({
      agentDir: () => agentDir,
      initialSettings: initialAi,
      catalogBaseUrl: server.url,
      catalogRefreshTimeoutMs: 5_000,
    })
    cleanups.push(async () => backend.shutdown())

    // Case 1: Non-provider settings sync mid-flight does not interrupt the in-flight refresh at all.
    const refresh1Promise = backend.refreshModelCatalog!({ force: true })
    await firstAttemptSeen
    await backend.syncSettings({
      ...initialAi,
      reasoningEffort: 'high',
      chatDisabledModels: ['anthropic/claude-after-sync'],
    })
    releaseFirstAttempt()
    const status1 = await refresh1Promise
    expect(status1.state).toBe('ready')
    expect(anthropicAttempt).toBe(1)
    expect((await backend.listManageableModels!()).find((m) => m.id === 'claude-after-sync')).toMatchObject({
      disabled: true,
      isBuiltinCatalog: true,
    })
    expect((await backend.listAvailableModels()).some((m) => m.id === 'claude-after-sync')).toBe(false)

    // Case 2: Provider-mutating syncSettings mid-flight triggers applySettingsToRuntime (which
    // supersedes Pi's in-flight refresh), so refreshModelCatalog detects the interruption and
    // retries within the timeout budget instead of falsely reporting ready with stale models.
    let providerSyncAttempt = 0
    let secondStarted!: () => void
    const secondSeen = new Promise<void>((resolve) => {
      secondStarted = resolve
    })
    let releaseSecond!: () => void
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve
    })

    const server2 = await startStandInCatalogServer(async (providerId, _req, res) => {
      if (providerId !== 'anthropic') {
        res.writeHead(404)
        res.end()
        return
      }
      providerSyncAttempt++
      const attempt = providerSyncAttempt
      if (attempt === 1) {
        secondStarted()
        await secondGate
      }
      if (res.writableEnded || res.destroyed) return
      res.writeHead(200, {
        'content-type': 'application/json',
        'last-modified': FUTURE_LAST_MODIFIED,
        etag: `"provider-sync-v${attempt}"`,
      })
      res.end(JSON.stringify([makeAnthropicCatalogModel('claude-retried-after-provider-sync', 'Claude Retried')]))
    })

    const agentDir2 = await makeTempDir('opengit-catalog-provider-sync-')
    const backend2 = createPiBackend({
      agentDir: () => agentDir2,
      initialSettings: initialAi,
      catalogBaseUrl: server2.url,
      catalogRefreshTimeoutMs: 5_000,
    })
    cleanups.push(async () => backend2.shutdown())

    const refresh2Promise = backend2.refreshModelCatalog!({ force: true })
    await secondSeen

    // Mutate providers mid-flight (add a custom provider + add a custom model under anthropic).
    await backend2.syncSettings({
      ...initialAi,
      providers: [
        {
          ...initialAi.providers[0],
          models: [{ id: 'my-midflight-model', name: 'My Midflight Model', images: true }],
        },
        {
          id: 'local-midflight',
          name: 'Local Midflight',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: 'http://127.0.0.1:11434/v1',
          apiKey: '',
          models: [{ id: 'llama-midflight' }],
        },
      ],
    })
    releaseSecond()

    const status2 = await refresh2Promise
    expect(status2.state).toBe('ready')
    expect(status2.error).toBeNull()
    expect(providerSyncAttempt).toBeGreaterThanOrEqual(2)
    const models2 = await backend2.listAvailableModels()
    const manageable2 = await backend2.listManageableModels!()
    expect(manageable2.find((m) => m.provider === 'anthropic' && m.id === 'claude-retried-after-provider-sync')).toMatchObject({
      disabled: true,
      isBuiltinCatalog: true,
    })
    expect(models2.some((m) => m.provider === 'anthropic' && m.id === 'claude-retried-after-provider-sync')).toBe(false)
    expect(models2.some((m) => m.provider === 'anthropic' && m.id === 'my-midflight-model')).toBe(true)
    expect(models2.some((m) => m.provider === 'local-midflight' && m.id === 'llama-midflight')).toBe(true)
  })

  it('merges superseded providers and preserves force semantics when refreshes overlap', async () => {
    delete process.env.PI_OFFLINE
    const agentDir = await makeTempDir('opengit-catalog-overlap-')

    let anthropicVersion = 1
    let holdFirstForcedAnthropic = false
    let forcedAnthropicStarted!: () => void
    const forcedAnthropicSeen = new Promise<void>((resolve) => {
      forcedAnthropicStarted = resolve
    })
    let releaseForcedAnthropic!: () => void
    const forcedAnthropicGate = new Promise<void>((resolve) => {
      releaseForcedAnthropic = resolve
    })

    const server = await startStandInCatalogServer(async (providerId, _req, res) => {
      if (providerId === 'anthropic') {
        if (holdFirstForcedAnthropic) {
          holdFirstForcedAnthropic = false
          forcedAnthropicStarted()
          await forcedAnthropicGate
          if (res.writableEnded || res.destroyed) return
        }
        const id = anthropicVersion === 1 ? 'claude-overlap-v1' : 'claude-overlap-v2'
        res.writeHead(200, {
          'content-type': 'application/json',
          'last-modified': FUTURE_LAST_MODIFIED,
          etag: `"ant-v${anthropicVersion}"`,
        })
        res.end(JSON.stringify([makeAnthropicCatalogModel(id, `Claude Overlap V${anthropicVersion}`)]))
        return
      }
      if (providerId === 'openai') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'last-modified': FUTURE_LAST_MODIFIED,
          etag: '"oai-v1"',
        })
        res.end(JSON.stringify([makeOpenAiCatalogModel('gpt-overlap-v1', 'GPT Overlap V1')]))
        return
      }
      res.writeHead(404)
      res.end()
    })

    const initialAi: AiSettings = {
      providers: [
        {
          id: 'anthropic',
          name: 'Anthropic',
          kind: 'builtin',
          enabled: true,
          apiKey: 'sk-ant-test',
          models: [],
        },
      ],
      defaultModel: null,
      chatModel: null,
    }

    const backend = createPiBackend({
      agentDir: () => agentDir,
      initialSettings: initialAi,
      catalogBaseUrl: server.url,
      catalogRefreshTimeoutMs: 5_000,
    })
    cleanups.push(async () => backend.shutdown())

    // Seed anthropic v1 so it is inside Pi's 4-hour freshness window.
    await backend.refreshModelCatalog!({ force: false })
    expect((await backend.listManageableModels!()).find((m) => m.id === 'claude-overlap-v1')).toMatchObject({
      disabled: true,
      isBuiltinCatalog: true,
    })

    // Advance anthropic to v2 and start a forced refresh for anthropic (held open on the server).
    anthropicVersion = 2
    holdFirstForcedAnthropic = true
    const forcedAnthropicPromise = backend.refreshModelCatalog!({ force: true, providers: ['anthropic'] })
    await forcedAnthropicSeen

    // While the forced anthropic refresh is in flight, enable openai and trigger a non-forced
    // refresh scoped only to openai (simulating adding a second built-in provider mid-refresh).
    await backend.syncSettings({
      ...initialAi,
      providers: [
        ...initialAi.providers,
        {
          id: 'openai',
          name: 'OpenAI',
          kind: 'builtin',
          enabled: true,
          apiKey: 'sk-openai-test',
          models: [],
        },
      ],
    })
    const openaiOverlapPromise = backend.refreshModelCatalog!({ force: false, providers: ['openai'] })
    releaseForcedAnthropic()

    const [statusA, statusB] = await Promise.all([forcedAnthropicPromise, openaiOverlapPromise])
    expect(statusA.state).toBe('ready')
    expect(statusB.state).toBe('ready')

    // Both openai AND forced anthropic v2 (bypassing freshness window!) must be captured in the catalog (auto-disabled).
    const manageable = await backend.listManageableModels!()
    expect(manageable.find((m) => m.provider === 'openai' && m.id === 'gpt-overlap-v1')).toMatchObject({
      disabled: true,
      isBuiltinCatalog: true,
    })
    expect(manageable.find((m) => m.provider === 'anthropic' && m.id === 'claude-overlap-v2')).toMatchObject({
      disabled: true,
      isBuiltinCatalog: true,
    })
  })

  it('disposes the underlying Pi ModelRuntime when the backend shuts down', async () => {
    const { ModelRuntime } = await import('@earendil-works/pi-coding-agent')
    const disposeSpy = vi.spyOn(ModelRuntime.prototype, 'dispose')
    cleanups.push(async () => {
      disposeSpy.mockRestore()
    })

    const agentDir = await makeTempDir('opengit-runtime-dispose-')
    const backend = createPiBackend({
      agentDir: () => agentDir,
      initialSettings: {
        providers: [],
        defaultModel: null,
        chatModel: null,
      },
    })

    await backend.listCatalogProviders()
    expect(disposeSpy).not.toHaveBeenCalled()

    backend.shutdown()
    expect(disposeSpy).toHaveBeenCalledTimes(1)

    // Subsequent shutdown calls are safe no-ops.
    backend.shutdown()
    expect(disposeSpy).toHaveBeenCalledTimes(1)
  })
})

describe('Auto-disable newly discovered Pi catalog models (#252)', () => {
  function createSettingsHarness(profileDir: string, initialAi: AiSettings) {
    let state: AiSettings = initialAi
    let queue: Promise<void> = Promise.resolve()
    const filePath = path.join(profileDir, 'settings.json')

    const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
      const run = queue.then(fn, fn)
      queue = run.then(
        () => undefined,
        () => undefined,
      )
      return run
    }

    const write = async (next: AiSettings): Promise<AiSettings> => {
      state = next
      await fs.mkdir(profileDir, { recursive: true })
      await fs.writeFile(filePath, `${JSON.stringify({ ai: next }, null, 2)}\n`, 'utf8')
      return next
    }

    return {
      filePath,
      get: () => state,
      persistCatalogSettings: (mutate: (latest: AiSettings) => AiSettings | null) =>
        enqueue(async () => {
          const next = mutate(state)
          if (!next) return state
          const merged = mergeSettings({ ...DEFAULT_SETTINGS, ai: state }, { ai: next }).ai
          return write(merged)
        }),
      updateUserAi: (patch: Partial<AiSettings>) =>
        enqueue(async () => {
          const merged = mergeSettings({ ...DEFAULT_SETTINGS, ai: state }, { ai: patch }).ai
          return write(merged)
        }),
      readLatestSettings: async () => state,
      reloadFromDisk: async () => {
        const raw = JSON.parse(await fs.readFile(filePath, 'utf8')) as { ai: unknown }
        return normalizeAiSettings(raw.ai)
      },
    }
  }

  it('seeds existing built-in models enabled on rollout and preserves empty initialized baselines [] across reload', async () => {
    process.env.PI_OFFLINE = '1'

    // 1. Existing profile with pre-cached built-in model and knownBuiltinModels === undefined.
    const profileDir = await makeTempDir('opengit-rollout-builtin-')
    const agentDir = path.join(profileDir, 'agent-runtime')
    const store = createFileModelsStore(() => path.join(agentDir, 'models-store.json'))
    await store.write('anthropic', {
      models: [makeAnthropicCatalogModel('claude-preexisting-cached', 'Claude Preexisting Cached') as unknown as Record<string, unknown>],
      lastModified: Date.parse(FUTURE_LAST_MODIFIED),
      checkedAt: Date.now(),
      etag: '"pre"',
    })

    const settings = createSettingsHarness(profileDir, {
      providers: [{ id: 'anthropic', name: 'Anthropic', kind: 'builtin', enabled: true, apiKey: 'sk-ant', models: [] }],
      defaultModel: null,
      chatModel: null,
    })

    const backend = createPiBackend({
      agentDir: () => agentDir,
      initialSettings: settings.get(),
      persistCatalogSettings: settings.persistCatalogSettings,
      readLatestSettings: settings.readLatestSettings,
    })
    cleanups.push(async () => backend.shutdown())

    const available = await backend.listAvailableModels()
    expect(available.some((m) => m.provider === 'anthropic' && m.id === 'claude-preexisting-cached')).toBe(true)
    const onDisk = await settings.reloadFromDisk()
    expect(onDisk.knownBuiltinModels).toContain('anthropic/claude-preexisting-cached')
    expect(onDisk.disabledModels).toBeUndefined()

    // 2. Profile with NO built-in providers seeds knownBuiltinModels: [] and preserves [] across reload.
    const emptyProfileDir = await makeTempDir('opengit-rollout-empty-')
    const emptySettings = createSettingsHarness(emptyProfileDir, {
      providers: [],
      defaultModel: null,
      chatModel: null,
    })
    const emptyBackend = createPiBackend({
      agentDir: () => path.join(emptyProfileDir, 'agent-runtime'),
      initialSettings: emptySettings.get(),
      persistCatalogSettings: emptySettings.persistCatalogSettings,
      readLatestSettings: emptySettings.readLatestSettings,
    })
    cleanups.push(async () => emptyBackend.shutdown())

    expect(await emptyBackend.listAvailableModels()).toEqual([])
    const reloadedEmpty = await emptySettings.reloadFromDisk()
    expect(reloadedEmpty.knownBuiltinModels).toEqual([])
    expect(reloadedEmpty.disabledModels).toBeUndefined()
  })

  it('auto-disables newly appearing built-in models on offline bundled/cached SDK upgrade and persists across restarts', async () => {
    process.env.PI_OFFLINE = '1'
    const profileDir = await makeTempDir('opengit-offline-upgrade-')
    const agentDir = path.join(profileDir, 'agent-runtime')
    const store = createFileModelsStore(() => path.join(agentDir, 'models-store.json'))

    // Simulate a newer SDK/cached catalog introducing `claude-sdk-upgrade-new` alongside already-known `claude-sdk-old`.
    await store.write('anthropic', {
      models: [
        makeAnthropicCatalogModel('claude-sdk-old', 'Claude SDK Old') as unknown as Record<string, unknown>,
        makeAnthropicCatalogModel('claude-sdk-upgrade-new', 'Claude SDK Upgrade New') as unknown as Record<string, unknown>,
      ],
      lastModified: Date.parse(FUTURE_LAST_MODIFIED),
      checkedAt: Date.now(),
      etag: '"upgrade"',
    })

    const settings = createSettingsHarness(profileDir, {
      providers: [{ id: 'anthropic', name: 'Anthropic', kind: 'builtin', enabled: true, apiKey: 'sk-ant', models: [] }],
      defaultModel: null,
      chatModel: null,
      knownBuiltinModels: ['anthropic/claude-sdk-old'],
    })

    const backend = createPiBackend({
      agentDir: () => agentDir,
      initialSettings: settings.get(),
      persistCatalogSettings: settings.persistCatalogSettings,
      readLatestSettings: settings.readLatestSettings,
    })
    cleanups.push(async () => backend.shutdown())

    const available = await backend.listAvailableModels()
    expect(available.some((m) => m.id === 'claude-sdk-old')).toBe(true)
    expect(available.some((m) => m.id === 'claude-sdk-upgrade-new')).toBe(false)

    const manageable = await backend.listManageableModels!()
    expect(manageable.find((m) => m.id === 'claude-sdk-old')).toMatchObject({ disabled: false, isBuiltinCatalog: true })
    expect(manageable.find((m) => m.id === 'claude-sdk-upgrade-new')).toMatchObject({ disabled: true, isBuiltinCatalog: true })

    const persisted = await settings.reloadFromDisk()
    // Both newly appearing cached and bundled built-in models absent from the pre-upgrade baseline are auto-disabled.
    expect(persisted.knownBuiltinModels).toContain('anthropic/claude-sdk-old')
    expect(persisted.knownBuiltinModels).toContain('anthropic/claude-sdk-upgrade-new')
    expect(persisted.disabledModels).toContain('anthropic/claude-sdk-upgrade-new')
    expect(persisted.disabledModels).not.toContain('anthropic/claude-sdk-old')

    // Offline restart preserves the auto-disabled state.
    backend.shutdown()
    const backend2 = createPiBackend({
      agentDir: () => agentDir,
      initialSettings: persisted,
    })
    cleanups.push(async () => backend2.shutdown())
    expect((await backend2.listAvailableModels()).some((m) => m.id === 'claude-sdk-upgrade-new')).toBe(false)
    expect((await backend2.listAvailableModels()).some((m) => m.id === 'claude-sdk-old')).toBe(true)
    expect((await backend2.listManageableModels!()).find((m) => m.id === 'claude-sdk-upgrade-new')?.disabled).toBe(true)
  })

  it('seeds a first-time built-in provider enabled and only auto-disables models discovered subsequently', async () => {
    delete process.env.PI_OFFLINE
    const profileDir = await makeTempDir('opengit-first-provider-')
    const agentDir = path.join(profileDir, 'agent-runtime')

    const server = await startStandInCatalogServer((providerId, _req, res) => {
      if (providerId === 'anthropic') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'last-modified': FUTURE_LAST_MODIFIED,
          etag: '"first-ant-v2"',
        })
        res.end(JSON.stringify([makeAnthropicCatalogModel('claude-discovered-later', 'Claude Discovered Later')]))
        return
      }
      res.writeHead(404)
      res.end()
    })

    // Start with an initialized empty baseline (no built-in providers yet).
    const settings = createSettingsHarness(profileDir, {
      providers: [],
      defaultModel: null,
      chatModel: null,
      knownBuiltinModels: [],
    })

    const backend = createPiBackend({
      agentDir: () => agentDir,
      initialSettings: settings.get(),
      catalogBaseUrl: server.url,
      persistCatalogSettings: settings.persistCatalogSettings,
      readLatestSettings: settings.readLatestSettings,
    })
    cleanups.push(async () => backend.shutdown())

    await backend.listAvailableModels()
    expect(settings.get().knownBuiltinModels).toEqual([])

    // User adds Anthropic for the first time -> its initial bundled models are seeded ENABLED.
    const addedAnthropic = await settings.updateUserAi({
      providers: [{ id: 'anthropic', name: 'Anthropic', kind: 'builtin', enabled: true, apiKey: 'sk-ant', models: [] }],
    })
    await backend.syncSettings(addedAnthropic)

    const initialModels = await backend.listAvailableModels()
    expect(initialModels.length).toBeGreaterThan(0)
    expect(settings.get().knownBuiltinModels!.some((k) => k.startsWith('anthropic/'))).toBe(true)
    expect(settings.get().disabledModels).toBeUndefined()

    // Subsequent catalog refresh discovers `claude-discovered-later` -> auto-disabled!
    const status = await backend.refreshModelCatalog!({ force: true })
    expect(status.state).toBe('ready')
    expect((await backend.listAvailableModels()).some((m) => m.id === 'claude-discovered-later')).toBe(false)
    expect((await backend.listManageableModels!()).find((m) => m.id === 'claude-discovered-later')).toMatchObject({
      disabled: true,
      isBuiltinCatalog: true,
    })
    expect(settings.get().disabledModels).toEqual(['anthropic/claude-discovered-later'])
  })

  it('never transiently exposes newly discovered models as enabled during refresh persistence (zero-flash)', async () => {
    delete process.env.PI_OFFLINE
    const profileDir = await makeTempDir('opengit-zero-flash-')
    const agentDir = path.join(profileDir, 'agent-runtime')

    const server = await startStandInCatalogServer((providerId, _req, res) => {
      if (providerId === 'anthropic') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'last-modified': FUTURE_LAST_MODIFIED,
          etag: '"zf-v1"',
        })
        res.end(
          JSON.stringify([
            makeAnthropicCatalogModel('claude-existing-zf', 'Claude Existing ZF'),
            makeAnthropicCatalogModel('claude-zero-flash-new', 'Claude Zero Flash New'),
          ]),
        )
        return
      }
      res.writeHead(404)
      res.end()
    })

    const settings = createSettingsHarness(profileDir, {
      providers: [{ id: 'anthropic', name: 'Anthropic', kind: 'builtin', enabled: true, apiKey: 'sk-ant', models: [] }],
      defaultModel: null,
      chatModel: null,
      knownBuiltinModels: ['anthropic/claude-existing-zf'],
    })

    let holdPersist = false
    let persistEntered!: () => void
    const persistSeen = new Promise<void>((resolve) => {
      persistEntered = resolve
    })
    let releasePersist!: () => void
    const persistGate = new Promise<void>((resolve) => {
      releasePersist = resolve
    })

    let catalogEventObservedDisabled = false
    const backend = createPiBackend({
      agentDir: () => agentDir,
      initialSettings: settings.get(),
      catalogBaseUrl: server.url,
      persistCatalogSettings: async (mutate) => {
        if (holdPersist) {
          holdPersist = false
          persistEntered()
          await persistGate
        }
        return settings.persistCatalogSettings(mutate)
      },
      readLatestSettings: settings.readLatestSettings,
      onCatalogChanged: (event) => {
        if (event.catalogChanged) {
          catalogEventObservedDisabled = Boolean(settings.get().disabledModels?.includes('anthropic/claude-zero-flash-new'))
        }
      },
    })
    cleanups.push(async () => backend.shutdown())

    // Prime runtime so only the upcoming refresh triggers persistence.
    await backend.listAvailableModels()
    holdPersist = true

    const sawTransientEnabled: boolean[] = []
    const refreshPromise = backend.refreshModelCatalog!({ force: true })

    // Poll while refresh HTTP response is arriving and while persistCatalogSettings is blocked.
    let polling = true
    const poller = (async () => {
      while (polling) {
        const models = await backend.listAvailableModels()
        if (models.some((m) => m.id === 'claude-zero-flash-new')) {
          sawTransientEnabled.push(true)
        }
        await new Promise((r) => setTimeout(r, 5))
      }
    })()

    await persistSeen
    // Even while persistCatalogSettings is paused mid-refresh, releasing lets completion proceed.
    releasePersist()
    const status = await refreshPromise
    polling = false
    await poller

    expect(status.state).toBe('ready')
    expect(sawTransientEnabled).toEqual([])
    expect(catalogEventObservedDisabled).toBe(true)
    expect((await backend.listAvailableModels()).some((m) => m.id === 'claude-zero-flash-new')).toBe(false)
    expect((await backend.listManageableModels!()).find((m) => m.id === 'claude-zero-flash-new')?.disabled).toBe(true)
  })

  it('preserves reappearance stability, user-enabled stability, independent chatDisabledModels, and concurrent user toggles', async () => {
    delete process.env.PI_OFFLINE
    const profileDir = await makeTempDir('opengit-reappear-concurrent-')
    const agentDir = path.join(profileDir, 'agent-runtime')

    let phase: 'v1' | 'v2_drop' | 'v3_reappear' | 'v4_concurrent' = 'v1'
    let holdV4 = false
    let v4Started!: () => void
    const v4Seen = new Promise<void>((resolve) => {
      v4Started = resolve
    })
    let releaseV4!: () => void
    const v4Gate = new Promise<void>((resolve) => {
      releaseV4 = resolve
    })

    const server = await startStandInCatalogServer(async (providerId, _req, res) => {
      if (providerId !== 'anthropic') {
        res.writeHead(404)
        res.end()
        return
      }
      if (phase === 'v4_concurrent' && holdV4) {
        holdV4 = false
        v4Started()
        await v4Gate
      }
      const models =
        phase === 'v1'
          ? [makeAnthropicCatalogModel('claude-a', 'Claude A'), makeAnthropicCatalogModel('claude-b', 'Claude B')]
          : phase === 'v2_drop'
            ? [makeAnthropicCatalogModel('claude-a', 'Claude A')]
            : phase === 'v3_reappear'
              ? [makeAnthropicCatalogModel('claude-a', 'Claude A'), makeAnthropicCatalogModel('claude-b', 'Claude B')]
              : [
                  makeAnthropicCatalogModel('claude-a', 'Claude A'),
                  makeAnthropicCatalogModel('claude-b', 'Claude B'),
                  makeAnthropicCatalogModel('claude-c-concurrent', 'Claude C Concurrent'),
                ]
      res.writeHead(200, {
        'content-type': 'application/json',
        'last-modified': FUTURE_LAST_MODIFIED,
        etag: `"${phase}"`,
      })
      res.end(JSON.stringify(models))
    })

    const settings = createSettingsHarness(profileDir, {
      providers: [{ id: 'anthropic', name: 'Anthropic', kind: 'builtin', enabled: true, apiKey: 'sk-ant', models: [] }],
      defaultModel: null,
      chatModel: null,
      knownBuiltinModels: ['anthropic/claude-a'],
      chatDisabledModels: ['anthropic/claude-a'],
    })

    const backend = createPiBackend({
      agentDir: () => agentDir,
      initialSettings: settings.get(),
      catalogBaseUrl: server.url,
      persistCatalogSettings: settings.persistCatalogSettings,
      readLatestSettings: settings.readLatestSettings,
    })
    cleanups.push(async () => backend.shutdown())

    // v1: claude-b is newly discovered and auto-disabled; chatDisabledModels on claude-a remains independent.
    await backend.refreshModelCatalog!({ force: true })
    expect((await backend.listAvailableModels()).map((m) => m.id)).toEqual(['claude-a'])
    expect((await backend.listChatModels()).map((m) => m.id)).toEqual([])
    expect(settings.get().disabledModels).toContain('anthropic/claude-b')
    expect(settings.get().disabledModels).not.toContain('anthropic/claude-a')
    expect(settings.get().chatDisabledModels).toEqual(['anthropic/claude-a'])

    // User enables claude-b (removing it from disabledModels).
    const afterEnable = await settings.updateUserAi({
      disabledModels: (settings.get().disabledModels ?? []).filter((k) => k !== 'anthropic/claude-b'),
    })
    await backend.syncSettings(afterEnable)
    expect((await backend.listAvailableModels()).map((m) => m.id)).toEqual(['claude-a', 'claude-b'])
    expect((await backend.listChatModels()).map((m) => m.id)).toEqual(['claude-b'])

    // v2: claude-b temporarily disappears from catalog -> key MUST remain in knownBuiltinModels.
    phase = 'v2_drop'
    await backend.refreshModelCatalog!({ force: true })
    expect(settings.get().knownBuiltinModels).toContain('anthropic/claude-b')

    // v3: claude-b reappears -> NOT treated as new or auto-disabled!
    phase = 'v3_reappear'
    await backend.refreshModelCatalog!({ force: true })
    expect(settings.get().disabledModels ?? []).not.toContain('anthropic/claude-b')
    expect((await backend.listAvailableModels()).map((m) => m.id)).toEqual(['claude-a', 'claude-b'])

    // v4: Concurrent user toggle (disabling claude-a) while catalog refresh discovers claude-c-concurrent.
    phase = 'v4_concurrent'
    holdV4 = true
    const v4Promise = backend.refreshModelCatalog!({ force: true })
    await v4Seen
    const userToggled = await settings.updateUserAi({
      disabledModels: [...(settings.get().disabledModels ?? []), 'anthropic/claude-a'],
    })
    await backend.syncSettings(userToggled)
    releaseV4()
    const v4Status = await v4Promise
    expect(v4Status.state).toBe('ready')

    // Neither user's disable of claude-a nor auto-disable of claude-c-concurrent was clobbered!
    expect(settings.get().disabledModels).toContain('anthropic/claude-a')
    expect(settings.get().disabledModels).toContain('anthropic/claude-c-concurrent')
    expect((await backend.listAvailableModels()).map((m) => m.id)).toEqual(['claude-b'])
  })

  it('degrades gracefully when persistence fails, when selected defaultModel is disabled, and in live chat sessions', async () => {
    delete process.env.PI_OFFLINE
    const profileDir = await makeTempDir('opengit-fallback-errors-')
    const agentDir = path.join(profileDir, 'agent-runtime')
    const cwd = await makeTempDir('opengit-fallback-cwd-')

    const server = await startStandInCatalogServer((providerId, _req, res) => {
      if (providerId === 'anthropic') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'last-modified': FUTURE_LAST_MODIFIED,
          etag: '"err-persist-v1"',
        })
        res.end(
          JSON.stringify([
            makeAnthropicCatalogModel('claude-primary', 'Claude Primary'),
            makeAnthropicCatalogModel('claude-fallback', 'Claude Fallback'),
            makeAnthropicCatalogModel('claude-new-on-disk-err', 'Claude New On Disk Err'),
          ]),
        )
        return
      }
      res.writeHead(404)
      res.end()
    })

    let failPersist = true
    let persistedAi: AiSettings = {
      providers: [{ id: 'anthropic', name: 'Anthropic', kind: 'builtin', enabled: true, apiKey: 'sk-ant', models: [] }],
      defaultModel: { provider: 'anthropic', id: 'claude-primary' },
      chatModel: null,
      knownBuiltinModels: ['anthropic/claude-primary', 'anthropic/claude-fallback'],
    }

    const backend = createPiBackend({
      agentDir: () => agentDir,
      initialSettings: persistedAi,
      catalogBaseUrl: server.url,
      persistCatalogSettings: async (mutate) => {
        if (failPersist) throw new Error('simulated settings write EACCES')
        const next = mutate(persistedAi)
        if (next) persistedAi = next
        return persistedAi
      },
      readLatestSettings: async () => persistedAi,
    })
    cleanups.push(async () => backend.shutdown())

    // Refresh survives persistence failure and still excludes newly discovered model in memory.
    const status = await backend.refreshModelCatalog!({ force: true })
    expect(status.state).toBe('ready')
    expect((await backend.listAvailableModels()).map((m) => m.id)).toEqual(['claude-primary', 'claude-fallback'])
    expect((await backend.listManageableModels!()).find((m) => m.id === 'claude-new-on-disk-err')?.disabled).toBe(true)

    // Start a live chat session on claude-primary.
    const session = await backend.createChatSession({
      cwd,
      preferredModel: { provider: 'anthropic', id: 'claude-primary' },
      beforeToolCall: async () => undefined,
    })
    cleanups.push(async () => session.dispose())
    expect(session.model?.id).toBe('claude-primary')

    // Reject switching live session to a globally disabled model.
    await expect(session.setModel('anthropic', 'claude-new-on-disk-err')).rejects.toThrow(/disabled/i)

    // Disabling defaultModel preserves the stored defaultModel reference while resolveModel falls back
    // and live idle sessions report activeModel === null then switch away on syncModel.
    failPersist = false
    persistedAi = {
      ...persistedAi,
      knownBuiltinModels: ['anthropic/claude-primary', 'anthropic/claude-fallback', 'anthropic/claude-new-on-disk-err'],
      disabledModels: ['anthropic/claude-primary', 'anthropic/claude-new-on-disk-err'],
    }
    await backend.syncSettings(persistedAi)

    // Stored defaultModel reference is untouched, yet resolveModel falls back to claude-fallback.
    expect(persistedAi.defaultModel).toEqual({ provider: 'anthropic', id: 'claude-primary' })
    expect((await backend.resolveModel())?.id).toBe('claude-fallback')
    // Live session no longer exposes globally disabled activeModel and switches away on syncModel().
    expect(session.model).toBeNull()
    expect(session.reasoningEffort).toBe('off')
    await session.syncModel(null)
    expect(session.model?.id).toBe('claude-fallback')
  })
})
