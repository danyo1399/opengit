import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAiApi } from '../src/main/ai'
import { createPiBackend } from '../src/main/piBackend'
import { createFileModelsStore } from '../src/main/piModelsStore'
import { DEFAULT_SETTINGS } from '../src/shared/settings'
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

    const events: AiCatalogChangedEvent[] = []
    const backend1 = createPiBackend({
      agentDir: () => agentDir,
      initialSettings: ai,
      catalogBaseUrl: server.url,
      onCatalogChanged: (event) => events.push(event),
    })
    cleanups.push(async () => backend1.shutdown())

    // Before refresh, bundled models exist and remote-only model does not.
    const beforeModels = await backend1.listAvailableModels()
    expect(beforeModels.length).toBeGreaterThan(0)
    expect(beforeModels.some((m) => m.id === 'claude-catalog-v1')).toBe(false)

    // Refresh pulls the newer catalog through Pi's ModelRuntime.
    const status = await backend1.refreshModelCatalog!({ force: false })
    expect(status.state).toBe('ready')
    expect(status.refreshing).toBe(false)
    expect(status.error).toBeNull()
    expect(status.hasCachedCatalog).toBe(true)
    expect(status.lastSuccessAt).toBeTypeOf('number')
    expect(events.some((e) => e.status.state === 'refreshing')).toBe(true)
    expect(events.some((e) => e.status.state === 'ready' && e.catalogChanged)).toBe(true)

    const afterModels = await backend1.listAvailableModels()
    expect(afterModels.some((m) => m.provider === 'anthropic' && m.id === 'claude-catalog-v1')).toBe(true)
    const afterCatalog = await backend1.listCatalogProviders()
    expect(afterCatalog.find((p) => p.id === 'anthropic')?.models.some((m) => m.id === 'claude-catalog-v1')).toBe(true)

    // Persisted strictly inside OpenGit's profile agent-runtime, never ~/.pi/agent.
    const storeFile = path.join(agentDir, 'models-store.json')
    const rawCache = await fs.readFile(storeFile, 'utf8')
    expect(rawCache).toContain('claude-catalog-v1')
    await expect(fs.access(path.join(fakeHome, '.pi', 'agent', 'models-store.json'))).rejects.toThrow()

    // Shut down backend1 and stop the catalog server to simulate an offline restart.
    backend1.shutdown()
    await server.close()
    process.env.PI_OFFLINE = '1'

    const backend2 = createPiBackend({
      agentDir: () => agentDir,
      initialSettings: ai,
      catalogBaseUrl: server.url,
    })
    cleanups.push(async () => backend2.shutdown())

    // Offline startup restores the cached built-in model immediately.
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
    expect((await backend.listAvailableModels()).some((m) => m.id === 'claude-v1')).toBe(true)

    // Within freshness window, non-forced refresh skips the network request.
    mode = 'v2'
    await backend.refreshModelCatalog!({ force: false })
    expect(server.requests.filter((r) => r.providerId === 'anthropic')).toHaveLength(1)
    expect((await backend.listAvailableModels()).some((m) => m.id === 'claude-v1')).toBe(true)

    // Manual forced refresh bypasses freshness window, sends If-None-Match, and loads v2.
    const forcedStatus = await backend.refreshModelCatalog!({ force: true })
    expect(forcedStatus.state).toBe('ready')
    const anthropicReqs = server.requests.filter((r) => r.providerId === 'anthropic')
    expect(anthropicReqs).toHaveLength(2)
    expect(anthropicReqs[1].ifNoneMatch).toBe('"v1"')
    const v2Models = await backend.listAvailableModels()
    expect(v2Models.some((m) => m.id === 'claude-v2')).toBe(true)
    expect(v2Models.some((m) => m.id === 'claude-v1')).toBe(false)

    // 304 Not Modified keeps v2 active and stays healthy.
    mode = '304'
    const revalidatedStatus = await backend.refreshModelCatalog!({ force: true })
    expect(revalidatedStatus.state).toBe('ready')
    expect((await backend.listAvailableModels()).some((m) => m.id === 'claude-v2')).toBe(true)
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
      catalogRefreshTimeoutMs: 250,
    })
    cleanups.push(async () => backend.shutdown())

    // Seed successful cached catalog first.
    const okStatus = await backend.refreshModelCatalog!({ force: true })
    expect(okStatus.state).toBe('ready')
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

    const backend = createPiBackend({
      agentDir: () => agentDir,
      initialSettings: ai,
      catalogBaseUrl: catalogServer.url,
    })
    cleanups.push(async () => backend.shutdown())

    const status = await backend.refreshModelCatalog!({ force: true })
    expect(status.state).toBe('ready')

    // Only the configured built-in provider was refreshed — never ambient env openai or custom local-ollama.
    expect(catalogServer.requests.map((r) => r.providerId)).toEqual(['anthropic'])

    const models = await backend.listAvailableModels()
    const freshModel = models.find((m) => m.provider === 'anthropic' && m.id === 'claude-fresh-override')
    const customUnderBuiltin = models.find((m) => m.provider === 'anthropic' && m.id === 'my-custom-claude')
    const customEndpointModel = models.find((m) => m.provider === 'local-ollama' && m.id === 'llama3.2')

    expect(freshModel).toBeDefined()
    expect(freshModel?.providerName).toBe('My Anthropic Proxy')
    expect(customUnderBuiltin).toBeDefined()
    expect(customUnderBuiltin?.name).toBe('My Custom Claude')
    expect(customUnderBuiltin?.reasoningLevels).toContain('xhigh')
    expect(customEndpointModel).toBeDefined()

    // Unmodified built-in catalog snapshot exposes the refreshed built-in model without leaking user-added models or proxy baseUrl.
    const catalogProviders = await backend.listCatalogProviders()
    const anthropicCatalog = catalogProviders.find((p) => p.id === 'anthropic')
    expect(anthropicCatalog?.models.some((m) => m.id === 'claude-fresh-override')).toBe(true)
    expect(anthropicCatalog?.models.some((m) => m.id === 'my-custom-claude')).toBe(false)
    expect(anthropicCatalog?.defaultBaseUrl).not.toBe(proxyUrl)

    // Requests to BOTH the refreshed built-in model and user-added model still route through the user's proxy baseUrl and custom headers.
    const api = createAiApi({
      backend,
      loadSettings: async () => ({ ...DEFAULT_SETTINGS, ai }),
      saveSettings: async () => {},
    })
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
    expect((await backend.listAvailableModels()).some((m) => m.id === 'claude-after-sync')).toBe(true)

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
    expect(models2.some((m) => m.provider === 'anthropic' && m.id === 'claude-retried-after-provider-sync')).toBe(true)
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
    expect((await backend.listAvailableModels()).some((m) => m.id === 'claude-overlap-v1')).toBe(true)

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

    // Both openai AND forced anthropic v2 (bypassing freshness window!) must be present.
    const models = await backend.listAvailableModels()
    expect(models.some((m) => m.provider === 'openai' && m.id === 'gpt-overlap-v1')).toBe(true)
    expect(models.some((m) => m.provider === 'anthropic' && m.id === 'claude-overlap-v2')).toBe(true)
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
