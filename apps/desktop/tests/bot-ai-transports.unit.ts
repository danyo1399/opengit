import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionFactory,
} from '@earendil-works/pi-coding-agent'
import { createPiBackend } from '../src/main/piBackend'
import { BotAiHttpCaptureRecorder, createSessionModelRuntime, isCacheWarmingExecution, type BotAiHttpCaptureTarget } from '../src/main/botAiHeaders'
import type { AiExchangeCaptureRecord } from '../src/main/aiBackend'
import {
  captureSink,
  codexToken,
  settingsFor,
  startBedrockServer,
  startCodexWebSocketServer,
  startGoogleServer,
  startWarmServer,
} from './botAiTransportFixtures'

const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

async function temporaryDirectory(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-ai-transports-e2e-'))
  cleanups.push(() => fs.rm(directory, { recursive: true, force: true }))
  return directory
}

describe('bot AI provider transport diagnostics', () => {
  test('captures allowlisted response headers from a real Google 2xx fetch', async () => {
    const google = await startGoogleServer()
    cleanups.push(() => google.close())
    const directory = await temporaryDirectory()
    const backend = createPiBackend({
      agentDir: () => directory,
      initialSettings: settingsFor({
        id: 'google-local',
        name: 'Google local',
        kind: 'custom',
        enabled: true,
        api: 'google-generative-ai' as never,
        baseUrl: google.url,
        apiKey: 'test-google-key',
        models: [{ id: 'gemini-test', name: 'Gemini test', images: false }],
      }),
    })
    const records: AiExchangeCaptureRecord[] = []
    try {
      await backend.complete({
        system: 'You are a test assistant.',
        prompt: 'Say hello',
        model: { provider: 'google-local', id: 'gemini-test' },
        trace: { source: 'image_description', sink: captureSink(records) },
      })
      expect(records).toHaveLength(1)
      expect(records[0]?.httpHeaders?.attempts[0]).toMatchObject({
        requestHeaders: expect.objectContaining({ 'content-type': expect.any(String) }),
        responseHeaders: expect.objectContaining({
          'x-request-id': 'google-response-id',
          'x-cache': 'HIT',
        }),
      })
      expect(records[0]?.httpHeaders?.attempts[0]?.responseHeaders).not.toHaveProperty('authorization')
      expect(google.requests.length).toBeGreaterThan(0)
    } finally {
      backend.shutdown()
    }
  })

  test('degrades WebSocket request capture without changing the provider exchange', async () => {
    const socketServer = await startCodexWebSocketServer()
    cleanups.push(() => socketServer.close())
    const directory = await temporaryDirectory()
    const authPath = path.join(directory, 'auth.json')
    await fs.writeFile(authPath, JSON.stringify({ 'codex-local': { type: 'api_key', key: codexToken() } }))
    const runtime = await ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false })
    cleanups.push(() => runtime.dispose())
    runtime.registerProvider('codex-local', {
      name: 'Codex local',
      baseUrl: socketServer.url,
      api: 'openai-codex-responses',
      apiKey: codexToken(),
      models: [{
        id: 'codex-test',
        name: 'Codex test',
        type: 'chat',
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128_000,
        maxTokens: 8_192,
        reasoning: false,
      }],
    } as never)
    const model = runtime.getModel('codex-local', 'codex-test')
    if (!model) throw new Error('Codex test model was not registered')
    const target: BotAiHttpCaptureTarget = { httpStatuses: [], httpHeaders: null }
    const recorder = new BotAiHttpCaptureRecorder(target, true)
    const proxy = createSessionModelRuntime(runtime, {
      transformRequest: (_model, _context, options) => ({
        options: {
          ...options,
          fetch: recorder.wrapFetch(options?.fetch ?? globalThis.fetch),
          onResponse: recorder.wrapOnResponse(options?.onResponse),
        },
      }),
    })
    const message = await proxy.streamSimple(
      model,
      {
        systemPrompt: 'You are a test assistant.',
        messages: [{ role: 'user', content: 'Say hello', timestamp: Date.now() }],
      },
      {
        apiKey: codexToken(),
        transport: 'websocket',
        maxRetries: 0,
      },
    ).result()
    expect(message.content).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'text', text: 'WebSocket OK' })]))
    expect(socketServer.requests).toHaveLength(1)
    expect(socketServer.requests[0]?.headers['session-id']).toBeTruthy()
    expect(target.httpStatuses).toEqual([])
    expect(target.httpHeaders).toEqual({ version: 1, attempts: [], unavailable: true })
  })

  test('keeps the real idle CacheWarmer out of bot capture without changing its options', async () => {
    const warm = await startWarmServer()
    cleanups.push(() => warm.close())
    const baseUrl = `${warm.url}/v1`
    const directory = await temporaryDirectory()
    const authPath = path.join(directory, 'auth.json')
    await fs.writeFile(authPath, JSON.stringify({ 'warm-local': { type: 'api_key', key: 'warm-test-key' } }))
    const runtime = await ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false })
    cleanups.push(() => runtime.dispose())
    runtime.registerProvider('warm-local', {
      name: 'Warm local',
      baseUrl,
      api: 'openai-completions',
      apiKey: 'warm-test-key',
      models: [{
        id: 'warm-test',
        name: 'Warm test',
        type: 'chat',
        input: ['text'],
        cost: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128_000,
        maxTokens: 8_192,
        reasoning: false,
        // Let the visible turn settle before the SDK's first idle refresh.
        promptCache: { short: 11 },
      }],
    } as never)
    const model = runtime.getModel('warm-local', 'warm-test')
    if (!model) throw new Error('Warm test model was not registered')
    const transformedOptions: unknown[] = []
    let botExchanges = 0
    let botCaptureHookCalls = 0
    let warmHookInIsolation = false
    const captureExtension: ExtensionFactory = (agentExt) => {
      agentExt.on('before_provider_request', () => {
        if (isCacheWarmingExecution()) warmHookInIsolation = true
        else botCaptureHookCalls++
        return undefined
      })
    }
    const proxy = createSessionModelRuntime(runtime, {
      transformRequest: (_model, _context, options) => {
        botExchanges++
        transformedOptions.push(options)
        return { options }
      },
    })
    const settingsManager = SettingsManager.inMemory({ cacheWarming: 'idle', defaultTools: [] })
    expect(settingsManager.getCacheWarmingMode()).toBe('idle')
    const resourceLoader = new DefaultResourceLoader({
      cwd: directory,
      agentDir: directory,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [{ name: 'test-capture-scope', factory: captureExtension, hidden: true }],
      systemPrompt: 'You are a test assistant.',
      packageCommandOutput: 'capture',
    })
    await resourceLoader.reload()
    const { session } = await createAgentSession({
      cwd: directory,
      agentDir: directory,
      modelRuntime: proxy,
      model,
      settingsManager,
      resourceLoader,
      sessionManager: SessionManager.inMemory(directory),
      noTools: 'all',
    })
    try {
      await session.prompt('Warm this cache')
      const deadline = Date.now() + 10_000
      while (warm.requests.length < 2 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      expect(warm.requests.length).toBeGreaterThanOrEqual(2)
      expect(warm.requests.some((body) => body.max_tokens === 1 || body.max_completion_tokens === 1)).toBe(true)
      expect(botExchanges).toBe(1)
      expect(transformedOptions).toHaveLength(1)
      expect(transformedOptions[0]).not.toMatchObject({ disableContinuation: true, maxTokens: 1 })
      expect(warmHookInIsolation).toBe(true)
      expect(botCaptureHookCalls).toBe(1)
    } finally {
      session.dispose()
    }
  })

  test('degrades Bedrock request capture without losing onResponse headers', async () => {
    const bedrock = await startBedrockServer()
    cleanups.push(() => bedrock.close())
    const directory = await temporaryDirectory()
    const previousSkipAuth = process.env.AWS_BEDROCK_SKIP_AUTH
    const previousForceHttp1 = process.env.AWS_BEDROCK_FORCE_HTTP1
    process.env.AWS_BEDROCK_SKIP_AUTH = '1'
    process.env.AWS_BEDROCK_FORCE_HTTP1 = '1'
    cleanups.push(() => {
      if (previousSkipAuth === undefined) delete process.env.AWS_BEDROCK_SKIP_AUTH
      else process.env.AWS_BEDROCK_SKIP_AUTH = previousSkipAuth
      if (previousForceHttp1 === undefined) delete process.env.AWS_BEDROCK_FORCE_HTTP1
      else process.env.AWS_BEDROCK_FORCE_HTTP1 = previousForceHttp1
    })
    const backend = createPiBackend({
      agentDir: () => directory,
      initialSettings: settingsFor({
        id: 'bedrock-local',
        name: 'Bedrock local',
        kind: 'custom',
        enabled: true,
        api: 'bedrock-converse-stream' as never,
        baseUrl: bedrock.url,
        apiKey: '',
        models: [{ id: 'anthropic.test-model-v1:0', name: 'Bedrock test', images: false }],
      }),
    })
    const records: AiExchangeCaptureRecord[] = []
    try {
      await expect(backend.complete({
        system: 'You are a test assistant.',
        prompt: 'Say hello',
        model: { provider: 'bedrock-local', id: 'anthropic.test-model-v1:0' },
        trace: { source: 'image_description', sink: captureSink(records) },
      })).rejects.toThrow()
      expect(records).toHaveLength(1)
      expect(records[0]?.httpHeaders?.attempts[0]?.requestHeaders).toBeNull()
      expect(records[0]?.httpHeaders?.attempts[0]?.responseHeaders).toMatchObject({
        'x-request-id': 'bedrock-response-id',
        'x-cache': 'MISS',
      })
      expect(records[0]?.httpHeaders?.attempts[0]?.transport).toBe('onResponse')
    } finally {
      backend.shutdown()
    }
  })
})
