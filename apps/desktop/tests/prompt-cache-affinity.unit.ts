import { DatabaseSync } from 'node:sqlite'
import { createServer } from 'node:http'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@renderer/api/client', () => ({
  api: {},
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
  useAppEvent: () => {},
}))
import { createPiBackend } from '../src/main/piBackend'
import { sanitizeAffinityDiagnostics, sanitizeHttpDiagnostics } from '../src/main/botAiHeaders'
import {
  AFFINITY_SUPPRESSION_FILENAME,
  canonicalAffinitySuppressionKey,
  canonicalizeAffinityBaseUrl,
  classifyAffinityRejectionError,
  createAffinityFallbackStream,
  createAffinitySuppressionStore,
  mergePromptCacheAffinityCompat,
  REDACTED_AFFINITY_ERROR_TEXT,
  stripAffinityHeaders,
  withAffinityDisabledModel,
  withAffinityDisabledOptions,
  type AssistantStreamLike,
} from '../src/main/promptCacheAffinity'
import type { AiExchangeCaptureRecord, AiExchangeTraceSink } from '../src/main/aiBackend'
import {
  aiExchangeSummaryToActivityEntry,
  buildExchangeDownloadJson,
  type BotAiExchangeAffinityDiagnostics,
  type BotAiExchangeDetail,
} from '../src/shared/botAiExchanges'
import { prepareBotAiExchangeInsert } from '../src/main/botAiTrace'
import { openBotsDb } from '../src/main/botsDb'
import {
  activityLog,
  clearActivity,
  hydrateBotActivityEntries,
  recordActivity,
  recordActivityError,
  setActivityBroadcaster,
} from '../src/main/activity'
import { formatLine } from '../src/main/logFile'
import type { ActivityEntry } from '../src/shared/activity'
import { DEFAULT_SETTINGS } from '../src/shared/settings'
import { defaultBotSettings } from '../src/shared/bots'
import type { AiCatalogProvider, AiProviderConfig, AiSettings } from '../src/shared/types'
import { BotAiExchangeInspectorContent } from '../src/renderer/src/components/BotAiExchangeInspector'
import { ProviderCard, providerSupportsPromptCacheAffinity } from '../src/renderer/src/panels/AiPreferences'

const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

async function makeTempDir(prefix = 'opengit-affinity-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

interface CapturedHttpRequest {
  url: string
  headers: Record<string, string | string[] | undefined>
  body: Record<string, unknown>
}

function completionsSse(text: string): string {
  return [
    `data: ${JSON.stringify({
      id: 'chatcmpl-test',
      object: 'chat.completion.chunk',
      created: 0,
      model: 'stand-in',
      choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
    })}\n\n`,
    `data: ${JSON.stringify({
      id: 'chatcmpl-test',
      object: 'chat.completion.chunk',
      created: 0,
      model: 'stand-in',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
    })}\n\n`,
    'data: [DONE]\n\n',
  ].join('')
}

function responsesSse(text: string): string {
  return [
    `data: ${JSON.stringify({ type: 'response.created', response: { id: 'resp-test' } })}\n\n`,
    `data: ${JSON.stringify({
      type: 'response.output_item.added',
      output_index: 0,
      item: { type: 'message', id: 'msg-test', role: 'assistant', content: [] },
    })}\n\n`,
    `data: ${JSON.stringify({
      type: 'response.output_text.delta',
      output_index: 0,
      content_index: 0,
      item_id: 'msg-test',
      delta: text,
    })}\n\n`,
    `data: ${JSON.stringify({
      type: 'response.completed',
      response: {
        id: 'resp-test',
        status: 'completed',
        output: [
          {
            type: 'message',
            id: 'msg-test',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text }],
          },
        ],
        usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
      },
    })}\n\n`,
  ].join('')
}

async function startMockServer(
  handler: (
    req: CapturedHttpRequest,
    attempt: number,
  ) => { status?: number; contentType?: string; headers?: Record<string, string>; body: string },
): Promise<{ url: string; requests: CapturedHttpRequest[] }> {
  const requests: CapturedHttpRequest[] = []
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += String(chunk)
    })
    req.on('end', () => {
      const captured: CapturedHttpRequest = {
        url: req.url ?? '',
        headers: req.headers,
        body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
      }
      requests.push(captured)
      const result = handler(captured, requests.length)
      res.writeHead(result.status ?? 200, {
        'content-type': result.contentType ?? 'text/event-stream',
        ...(result.headers ?? {}),
      })
      res.end(result.body)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  cleanups.push(() => new Promise<void>((resolve) => {
    server.closeAllConnections()
    server.close(() => resolve())
  }))
  return { url: `http://127.0.0.1:${port}/v1`, requests }
}

function makeTraceSink(records: AiExchangeCaptureRecord[]): AiExchangeTraceSink {
  return {
    isEnabled: () => true,
    isFullCaptureEnabled: () => true,
    recordExchange: (record) => {
      records.push(record)
    },
  }
}

function makeAiSettings(provider: AiProviderConfig, modelId?: string): AiSettings {
  const id = modelId ?? provider.models[0]?.id ?? 'stand-in'
  return {
    ...DEFAULT_SETTINGS.ai,
    providers: [provider],
    defaultModel: { provider: provider.id, id },
    chatModel: { provider: provider.id, id },
  }
}

describe('prompt-cache affinity compat resolution and catalog capability', () => {
  it('merges per-model.api compat non-clobberingly and never adds OpenAI affinity keys to non-OpenAI APIs', () => {
    // Custom openai-completions auto defaults to OpenAI affinity, or OpenRouter when URL is openrouter.ai.
    expect(
      mergePromptCacheAffinityCompat({
        providerKind: 'custom',
        api: 'openai-completions',
        mode: 'auto',
        baseUrl: 'https://proxy.example.com/v1',
        existingCompat: { supportsStore: false, thinkingFormat: 'deepseek' },
      }),
    ).toEqual({
      supportsStore: false,
      thinkingFormat: 'deepseek',
      promptCacheKeyMode: 'enabled',
      sendSessionAffinityHeaders: true,
      sessionAffinityFormat: 'openai',
    })

    expect(
      mergePromptCacheAffinityCompat({
        providerKind: 'custom',
        api: 'openai-completions',
        mode: 'auto',
        baseUrl: 'https://openrouter.ai/api/v1',
        existingCompat: { supportsStore: true },
      }),
    ).toEqual({
      supportsStore: true,
      promptCacheKeyMode: 'enabled',
      sendSessionAffinityHeaders: true,
      sessionAffinityFormat: 'openrouter',
    })

    // Built-in auto preserves curated Pi catalog compat untouched.
    const builtinExisting = { sessionAffinityFormat: 'openai-nosession', supportsStrictMode: true }
    expect(
      mergePromptCacheAffinityCompat({
        providerKind: 'builtin',
        api: 'openai-responses',
        mode: 'auto',
        baseUrl: 'https://opencode.ai/v1',
        existingCompat: builtinExisting,
      }),
    ).toEqual(builtinExisting)

    // Explicit modes on openai-responses NEVER add sendSessionAffinityHeaders and preserve existing keys.
    const responsesOpenRouter = mergePromptCacheAffinityCompat({
      providerKind: 'builtin',
      api: 'openai-responses',
      mode: 'openrouter',
      existingCompat: { supportsDeveloperRole: true, supportsMidConvoSystemMessages: true },
    })
    expect(responsesOpenRouter).toEqual({
      supportsDeveloperRole: true,
      supportsMidConvoSystemMessages: true,
      promptCacheKeyMode: 'enabled',
      sessionAffinityFormat: 'openrouter',
    })
    expect(responsesOpenRouter).not.toHaveProperty('sendSessionAffinityHeaders')

    // Off disables body and header affinity on openai-completions, and promptCacheKeyMode on openai-responses.
    expect(
      mergePromptCacheAffinityCompat({
        providerKind: 'custom',
        api: 'openai-completions',
        mode: 'off',
        existingCompat: { supportsStore: false },
      }),
    ).toEqual({
      supportsStore: false,
      promptCacheKeyMode: 'disabled',
      sendSessionAffinityHeaders: false,
    })

    const responsesOff = mergePromptCacheAffinityCompat({
      providerKind: 'custom',
      api: 'openai-responses',
      mode: 'off',
      existingCompat: { supportsStrictMode: true },
    })
    expect(responsesOff).toEqual({
      supportsStrictMode: true,
      promptCacheKeyMode: 'disabled',
    })
    expect(responsesOff).not.toHaveProperty('sendSessionAffinityHeaders')

    // Native Anthropic, Google/Gemini, Bedrock, and Mistral never receive OpenAI affinity compat keys.
    for (const api of [
      'anthropic-messages',
      'google-generative-ai',
      'google-vertex',
      'bedrock-converse-stream',
      'mistral-conversations',
    ]) {
      const existing = api === 'anthropic-messages' ? { forceAdaptiveThinking: true } : { supportsStrictMode: true }
      for (const mode of ['auto', 'openai', 'openrouter', 'off'] as const) {
        const merged = mergePromptCacheAffinityCompat({
          providerKind: 'custom',
          api,
          mode,
          existingCompat: existing,
        })
        expect(merged).toEqual(existing)
        expect(merged).not.toHaveProperty('promptCacheKeyMode')
        expect(merged).not.toHaveProperty('sendSessionAffinityHeaders')
        expect(merged).not.toHaveProperty('sessionAffinityFormat')
      }
    }
  })

  it('exposes supportsPromptCacheAffinity capability from piBackend catalog without hardcoded renderer IDs', async () => {
    const dir = await makeTempDir()
    const backend = createPiBackend({ agentDir: () => dir, initialSettings: DEFAULT_SETTINGS.ai })
    cleanups.push(() => backend.shutdown())

    const catalog = await backend.listCatalogProviders()
    const byId = new Map(catalog.map((p) => [p.id, p]))

    expect(byId.get('openai')?.supportsPromptCacheAffinity).toBe(true)
    expect(byId.get('openrouter')?.supportsPromptCacheAffinity).toBe(true)
    expect(byId.get('groq')?.supportsPromptCacheAffinity).toBe(true)
    expect(byId.get('anthropic')?.supportsPromptCacheAffinity).toBe(false)
    expect(byId.get('google')?.supportsPromptCacheAffinity).toBe(false)
    expect(byId.get('amazon-bedrock')?.supportsPromptCacheAffinity).toBe(false)
    expect(byId.get('mistral')?.supportsPromptCacheAffinity).toBe(false)
  })

  it('strips affinity headers and disables model/options affinity while preserving custom headers', async () => {
    expect(
      stripAffinityHeaders({
        'X-Custom-Header': 'keep',
        'Session-Id': 'drop',
        session_id: 'drop',
        'x-session-affinity': 'drop',
        'x-client-request-id': 'drop',
        'X-Session-Id': 'drop',
      }),
    ).toEqual({ 'X-Custom-Header': 'keep' })

    const disabledOpts = withAffinityDisabledOptions({
      sessionId: 'sess-123',
      cacheRetention: 'short',
      headers: { 'X-Custom': 'yes', 'x-session-id': 'sess-123' },
      transformHeaders: (headers: Record<string, string | null>) => ({ ...headers, 'X-Chained': 'kept' }),
    })
    expect(disabledOpts.sessionId).toBeUndefined()
    expect(disabledOpts.cacheRetention).toBe('short')
    expect(disabledOpts.headers).toEqual({ 'X-Custom': 'yes' })

    const transformedHeaders = await disabledOpts.transformHeaders({
      'User-Agent': 'GitHubCopilotChat/0.35.0',
      'Editor-Version': 'vscode/1.107.0',
      'Editor-Plugin-Version': 'copilot-chat/0.35.0',
      'Copilot-Integration-Id': 'vscode-chat',
      'NVCF-POLL-SECONDS': '300',
      session_id: 'drop-1',
      'session-id': 'drop-2',
      'x-session-affinity': 'drop-3',
      'x-client-request-id': 'drop-4',
      'x-session-id': 'drop-5',
    })
    expect(transformedHeaders).toEqual({
      'User-Agent': 'GitHubCopilotChat/0.35.0',
      'Editor-Version': 'vscode/1.107.0',
      'Editor-Plugin-Version': 'copilot-chat/0.35.0',
      'Copilot-Integration-Id': 'vscode-chat',
      'NVCF-POLL-SECONDS': '300',
      'X-Chained': 'kept',
    })

    expect(
      withAffinityDisabledModel({
        api: 'openai-responses',
        compat: { supportsStrictMode: true },
        headers: { 'Copilot-Integration-Id': 'vscode-chat', 'x-session-id': 'drop' },
      }),
    ).toEqual({
      api: 'openai-responses',
      compat: { supportsStrictMode: true, promptCacheKeyMode: 'disabled' },
      headers: { 'Copilot-Integration-Id': 'vscode-chat' },
    })
    expect(withAffinityDisabledModel({ api: 'anthropic-messages', compat: { forceAdaptiveThinking: true } })).toEqual({
      api: 'anthropic-messages',
      compat: { forceAdaptiveThinking: true },
    })
  })
})

describe('strict affinity rejection classifier', () => {
  it('matches only HTTP 400/422 explicitly referencing one of the six affinity fields/headers', () => {
    const tokens = [
      'prompt_cache_key',
      'session_id',
      'session-id',
      'x-session-affinity',
      'x-client-request-id',
      'x-session-id',
    ]
    for (const token of tokens) {
      expect(
        classifyAffinityRejectionError({
          observedHttpStatus: 400,
          errorMessage: `400 Unknown parameter/header: ${token}`,
        }),
      ).toEqual({ httpStatus: 400, matchedToken: token })
      expect(
        classifyAffinityRejectionError({
          observedHttpStatus: 422,
          errorMessage: `422 Extra inputs are not permitted: "${token}"`,
        }),
      ).toEqual({ httpStatus: 422, matchedToken: token })
    }
  })

  it('rejects non-400/422 statuses, aborts, timeouts, and unrelated 400s', () => {
    for (const status of [200, 401, 403, 404, 408, 409, 429, 500, 502, 503]) {
      expect(
        classifyAffinityRejectionError({
          observedHttpStatus: status,
          errorMessage: `Error referencing prompt_cache_key and session_id`,
        }),
      ).toBeNull()
    }
    expect(
      classifyAffinityRejectionError({
        observedHttpStatus: 400,
        errorMessage: '400 Unknown parameter: temperature',
      }),
    ).toBeNull()
    expect(
      classifyAffinityRejectionError({
        observedHttpStatus: 400,
        errorMessage: '400 Invalid value for my_session_id_token',
      }),
    ).toBeNull()
    expect(
      classifyAffinityRejectionError({
        observedHttpStatus: 400,
        errorMessage: '400 Unknown parameter: prompt_cache_key',
        aborted: true,
      }),
    ).toBeNull()
    expect(
      classifyAffinityRejectionError({
        observedHttpStatus: null,
        errorMessage: 'Request timed out referencing prompt_cache_key',
      }),
    ).toBeNull()
    // Timeout/abort text must win even when HTTP 400/422 was observed.
    expect(
      classifyAffinityRejectionError({
        observedHttpStatus: 400,
        errorMessage: 'Request timed out while validating prompt_cache_key',
      }),
    ).toBeNull()
    expect(
      classifyAffinityRejectionError({
        observedHttpStatus: 422,
        errorMessage: 'Upstream timeout validating x-session-affinity',
      }),
    ).toBeNull()
    expect(
      classifyAffinityRejectionError({
        observedHttpStatus: 400,
        errorMessage: 'Request aborted while validating session_id',
      }),
    ).toBeNull()
  })
})

describe('end-to-end wire dispatch, off suppression, compaction/complete omission, and strict fallback', () => {
  it('sends OpenAI/OpenRouter affinity on custom openai-completions, suppresses on off, and omits on compaction & complete()', async () => {
    const server = await startMockServer((req) => {
      const serialized = JSON.stringify(req.body)
      if (serialized.includes('<conversation>') || serialized.includes('summarization')) {
        return { body: completionsSse('## Goal\nCompacted summary.') }
      }
      return { body: completionsSse('OK') }
    })
    const dir = await makeTempDir()
    const repoDir = await makeTempDir('opengit-affinity-repo-')

    // 1. Custom openai-completions with auto -> OpenAI format + prompt_cache_key
    const providerAuto: AiProviderConfig = {
      id: 'proxy',
      name: 'Proxy',
      kind: 'custom',
      enabled: true,
      api: 'openai-completions',
      baseUrl: server.url,
      apiKey: 'test-key',
      headers: { 'X-Custom-Keep': 'kept' },
      models: [{ id: 'm1', name: 'M1' }],
    }
    const backend = createPiBackend({ agentDir: () => dir, initialSettings: makeAiSettings(providerAuto) })
    cleanups.push(() => backend.shutdown())

    // One-shot complete() without a session must omit affinity metadata.
    const completeRecords: AiExchangeCaptureRecord[] = []
    await backend.complete({
      system: 'Helper',
      prompt: 'Describe image',
      model: { provider: 'proxy', id: 'm1' },
      trace: { source: 'image_description', sink: makeTraceSink(completeRecords) },
    })
    expect(server.requests).toHaveLength(1)
    expect(server.requests[0]?.body.prompt_cache_key).toBeUndefined()
    expect(server.requests[0]?.headers['session_id']).toBeUndefined()
    expect(server.requests[0]?.headers['x-session-affinity']).toBeUndefined()
    expect(server.requests[0]?.headers['x-client-request-id']).toBeUndefined()
    expect(server.requests[0]?.headers['x-session-id']).toBeUndefined()
    expect(completeRecords[0]?.httpHeaders?.affinity).toMatchObject({
      status: 'omitted',
      reason: 'no_session',
    })

    // Session chat turn sends OpenAI affinity metadata.
    const chatRecords: AiExchangeCaptureRecord[] = []
    const session = await backend.createChatSession({
      cwd: repoDir,
      sessionId: 'sess-chat-1',
      beforeToolCall: async () => undefined,
      traceSink: makeTraceSink(chatRecords),
    })
    cleanups.push(() => session.dispose())

    await session.prompt('Hello turn 1')
    expect(server.requests).toHaveLength(2)
    expect(server.requests[1]?.body.prompt_cache_key).toBeTruthy()
    expect(server.requests[1]?.headers['session_id']).toBeTruthy()
    expect(server.requests[1]?.headers['x-session-affinity']).toBeTruthy()
    expect(server.requests[1]?.headers['x-client-request-id']).toBeTruthy()
    expect(server.requests[1]?.headers['x-custom-keep']).toBe('kept')
    expect(chatRecords.at(-1)?.httpHeaders?.affinity).toMatchObject({
      status: 'sent',
      mode: 'auto',
      format: 'openai',
      promptCacheKeySent: true,
    })

    // Compaction must omit affinity metadata.
    await session.prompt('Hello turn 2')
    await session.compact?.()
    const compactReq = server.requests.at(-1)!
    expect(compactReq.body.prompt_cache_key).toBeUndefined()
    expect(compactReq.headers['session_id']).toBeUndefined()
    expect(compactReq.headers['session-id']).toBeUndefined()
    expect(compactReq.headers['x-session-affinity']).toBeUndefined()
    expect(compactReq.headers['x-client-request-id']).toBeUndefined()
    expect(compactReq.headers['x-session-id']).toBeUndefined()
    const compactRecord = chatRecords.find((r) => r.source === 'compaction')
    expect(compactRecord?.httpHeaders?.affinity).toMatchObject({
      status: 'omitted',
      reason: 'compaction',
    })

    // Switch to openrouter mode -> sends x-session-id and prompt_cache_key, not session_id/x-session-affinity.
    await backend.syncSettings(makeAiSettings({ ...providerAuto, promptCacheAffinity: 'openrouter' }))
    await session.syncModel({ provider: 'proxy', id: 'm1' })
    await session.prompt('Hello openrouter')
    const orReq = server.requests.at(-1)!
    expect(orReq.body.prompt_cache_key).toBeTruthy()
    expect(orReq.headers['x-session-id']).toBeTruthy()
    expect(orReq.headers['session_id']).toBeUndefined()
    expect(orReq.headers['x-session-affinity']).toBeUndefined()

    // Switch to off -> suppresses BOTH body prompt_cache_key and all affinity headers.
    await backend.syncSettings(makeAiSettings({ ...providerAuto, promptCacheAffinity: 'off' }))
    await session.syncModel({ provider: 'proxy', id: 'm1' })
    await session.prompt('Hello off')
    const offReq = server.requests.at(-1)!
    expect(offReq.body.prompt_cache_key).toBeUndefined()
    expect(offReq.headers['session_id']).toBeUndefined()
    expect(offReq.headers['session-id']).toBeUndefined()
    expect(offReq.headers['x-session-affinity']).toBeUndefined()
    expect(offReq.headers['x-client-request-id']).toBeUndefined()
    expect(offReq.headers['x-session-id']).toBeUndefined()
    expect(offReq.headers['x-custom-keep']).toBe('kept')
    expect(chatRecords.at(-1)?.httpHeaders?.affinity).toMatchObject({
      status: 'disabled',
      mode: 'off',
      reason: 'configured_off',
    })
  })

  it('genuinely suppresses both prompt_cache_key and session-affinity headers for openai-responses when off', async () => {
    const server = await startMockServer(() => ({ body: responsesSse('Responses OK') }))
    const dir = await makeTempDir()
    const repoDir = await makeTempDir('opengit-affinity-resp-repo-')

    const providerOn: AiProviderConfig = {
      id: 'resp-proxy',
      name: 'Responses Proxy',
      kind: 'custom',
      enabled: true,
      api: 'openai-responses',
      baseUrl: server.url,
      apiKey: 'test-key',
      headers: { 'X-Custom-Keep': 'resp-kept' },
      promptCacheAffinity: 'openai',
      models: [{ id: 'gpt-5-test', name: 'GPT-5 Test' }],
    }
    const backend = createPiBackend({ agentDir: () => dir, initialSettings: makeAiSettings(providerOn, 'gpt-5-test') })
    cleanups.push(() => backend.shutdown())

    const records: AiExchangeCaptureRecord[] = []
    const session = await backend.createChatSession({
      cwd: repoDir,
      sessionId: 'sess-resp-1',
      beforeToolCall: async () => undefined,
      traceSink: makeTraceSink(records),
    })
    cleanups.push(() => session.dispose())

    await session.prompt('With affinity')
    expect(server.requests).toHaveLength(1)
    expect(server.requests[0]?.body.prompt_cache_key).toBeTruthy()
    expect(server.requests[0]?.headers['session-id']).toBeTruthy()
    expect(server.requests[0]?.headers['x-client-request-id']).toBeTruthy()
    expect(server.requests[0]?.headers['x-custom-keep']).toBe('resp-kept')

    // Turn off affinity on openai-responses -> BOTH body key AND session-id/x-client-request-id headers must be gone!
    await backend.syncSettings(makeAiSettings({ ...providerOn, promptCacheAffinity: 'off' }, 'gpt-5-test'))
    await session.syncModel({ provider: 'resp-proxy', id: 'gpt-5-test' })
    await session.prompt('Without affinity')
    expect(server.requests).toHaveLength(2)
    expect(server.requests[1]?.body.prompt_cache_key).toBeUndefined()
    expect(server.requests[1]?.headers['session-id']).toBeUndefined()
    expect(server.requests[1]?.headers['session_id']).toBeUndefined()
    expect(server.requests[1]?.headers['x-client-request-id']).toBeUndefined()
    expect(server.requests[1]?.headers['x-session-affinity']).toBeUndefined()
    expect(server.requests[1]?.headers['x-session-id']).toBeUndefined()
    expect(server.requests[1]?.headers['x-custom-keep']).toBe('resp-kept')
    expect(records.at(-1)?.httpHeaders?.affinity).toMatchObject({
      status: 'disabled',
      mode: 'off',
      reason: 'configured_off',
    })
  })

  it('retries once on HTTP 400/422 affinity rejection, persists learned suppression, and skips affinity on subsequent requests and across restarts', async () => {
    const server = await startMockServer((req) => {
      if (req.body.prompt_cache_key !== undefined || req.headers['x-session-affinity']) {
        return {
          status: 400,
          contentType: 'application/json',
          headers: { 'x-request-id': 'req-400-affinity' },
          body: JSON.stringify({ error: { message: "Unknown parameter: 'prompt_cache_key'." } }),
        }
      }
      return {
        status: 200,
        headers: { 'x-request-id': 'req-200-retry' },
        body: completionsSse('Recovered OK'),
      }
    })
    const dir = await makeTempDir()
    const repoDir = await makeTempDir('opengit-affinity-fallback-')

    const provider: AiProviderConfig = {
      id: 'strict-proxy',
      name: 'Strict Proxy',
      kind: 'custom',
      enabled: true,
      api: 'openai-completions',
      baseUrl: server.url,
      apiKey: 'test-key',
      models: [{ id: 'strict-model', name: 'Strict Model' }],
    }

    const backend1 = createPiBackend({ agentDir: () => dir, initialSettings: makeAiSettings(provider, 'strict-model') })
    cleanups.push(() => backend1.shutdown())

    const records: AiExchangeCaptureRecord[] = []
    const session1 = await backend1.createChatSession({
      cwd: repoDir,
      sessionId: 'sess-fallback-1',
      beforeToolCall: async () => undefined,
      traceSink: makeTraceSink(records),
    })
    cleanups.push(() => session1.dispose())

    // Turn 1: Attempt 1 fails 400 -> retries once without affinity -> succeeds!
    await session1.prompt('First turn')
    expect(server.requests).toHaveLength(2)
    expect(server.requests[0]?.body.prompt_cache_key).toBeTruthy()
    expect(server.requests[1]?.body.prompt_cache_key).toBeUndefined()
    expect(server.requests[1]?.headers['session_id']).toBeUndefined()
    expect(server.requests[1]?.headers['x-session-affinity']).toBeUndefined()
    expect(server.requests[1]?.headers['x-client-request-id']).toBeUndefined()

    expect(records).toHaveLength(1)
    expect(records[0]?.status).toBe('ok')
    expect(records[0]?.httpStatuses.map((s) => s.status)).toEqual([400, 200])
    expect(records[0]?.httpHeaders?.attempts).toHaveLength(2)
    expect(records[0]?.httpHeaders?.affinity).toMatchObject({
      status: 'fallback_succeeded',
      mode: 'auto',
      reason: 'rejected_400',
      matchedToken: 'prompt_cache_key',
      rejectedStatus: 400,
      retriedWithoutAffinity: true,
      learnedSuppression: true,
    })

    // Verify <agentDir>/affinity-suppression.json was written on disk.
    const suppressionPath = path.join(dir, AFFINITY_SUPPRESSION_FILENAME)
    await expect.poll(async () => {
      try {
        const raw = await fs.readFile(suppressionPath, 'utf8')
        return JSON.parse(raw).entries.length
      } catch {
        return 0
      }
    }).toBe(1)

    // Turn 2: skips affinity automatically (only 1 HTTP request, no 400!).
    await session1.prompt('Second turn')
    expect(server.requests).toHaveLength(3)
    expect(server.requests[2]?.body.prompt_cache_key).toBeUndefined()
    expect(server.requests[2]?.headers['x-session-affinity']).toBeUndefined()
    expect(records).toHaveLength(2)
    expect(records[1]?.httpStatuses.map((s) => s.status)).toEqual([200])
    expect(records[1]?.httpHeaders?.affinity).toMatchObject({
      status: 'suppressed',
      reason: 'learned_suppression',
      matchedToken: 'prompt_cache_key',
      rejectedStatus: 400,
      learnedSuppression: true,
    })

    // Restart backend with same agentDir -> still skips affinity automatically!
    const backend2 = createPiBackend({ agentDir: () => dir, initialSettings: makeAiSettings(provider, 'strict-model') })
    cleanups.push(() => backend2.shutdown())
    const records2: AiExchangeCaptureRecord[] = []
    const session2 = await backend2.createChatSession({
      cwd: repoDir,
      sessionId: 'sess-fallback-2',
      beforeToolCall: async () => undefined,
      traceSink: makeTraceSink(records2),
    })
    cleanups.push(() => session2.dispose())

    await session2.prompt('After restart')
    expect(server.requests).toHaveLength(4)
    expect(server.requests[3]?.body.prompt_cache_key).toBeUndefined()
    expect(records2[0]?.httpHeaders?.affinity).toMatchObject({
      status: 'suppressed',
      reason: 'learned_suppression',
    })
  })

  it('never triggers affinity fallback on 401/403/404/429/500 or unrelated 400 even if body mentions affinity tokens', async () => {
    for (const testCase of [
      { status: 401, message: 'Unauthorized prompt_cache_key', useReadOnlyTask: false },
      { status: 403, message: 'Forbidden session_id', useReadOnlyTask: false },
      { status: 404, message: 'Not found x-session-affinity', useReadOnlyTask: false },
      { status: 400, message: 'Unknown parameter: temperature', useReadOnlyTask: false },
      { status: 429, message: 'Rate limited prompt_cache_key', useReadOnlyTask: true },
      { status: 500, message: 'Internal server error prompt_cache_key', useReadOnlyTask: true },
    ]) {
      const server = await startMockServer(() => ({
        status: testCase.status,
        contentType: 'application/json',
        body: JSON.stringify({ error: { message: testCase.message } }),
      }))
      const dir = await makeTempDir()
      const repoDir = await makeTempDir('opengit-affinity-noretry-')
      const provider: AiProviderConfig = {
        id: 'err-proxy',
        name: 'Err Proxy',
        kind: 'custom',
        enabled: true,
        api: 'openai-completions',
        baseUrl: server.url,
        apiKey: 'test-key',
        models: [{ id: 'm1', name: 'M1' }],
      }
      const backend = createPiBackend({ agentDir: () => dir, initialSettings: makeAiSettings(provider) })
      cleanups.push(() => backend.shutdown())

      if (testCase.useReadOnlyTask) {
        // runReadOnlyTask disables Pi SDK's built-in 429/500 retry policy so we verify
        // affinity fallback itself makes strictly 1 request and never strips affinity.
        await expect(
          backend.runReadOnlyTask({
            cwd: repoDir,
            system: 'System',
            prompt: 'Trigger error',
            model: { provider: 'err-proxy', id: 'm1' },
          }),
        ).rejects.toThrow()
      } else {
        const records: AiExchangeCaptureRecord[] = []
        const session = await backend.createChatSession({
          cwd: repoDir,
          sessionId: `sess-err-${testCase.status}`,
          beforeToolCall: async () => undefined,
          traceSink: makeTraceSink(records),
        })
        cleanups.push(() => session.dispose())
        await session.prompt('Trigger error')
        expect(records[0]?.httpHeaders?.affinity).toMatchObject({ status: 'sent' })
        expect(records[0]?.httpHeaders?.affinity?.retriedWithoutAffinity).toBeUndefined()
      }

      // Must have sent strictly 1 request (never retried by affinity fallback).
      expect(server.requests.length).toBe(1)
      expect(server.requests[0]?.body.prompt_cache_key).toBeTruthy()
      // Must NOT have persisted learned suppression.
      const exists = await fs
        .stat(path.join(dir, AFFINITY_SUPPRESSION_FILENAME))
        .then(() => true)
        .catch(() => false)
      expect(exists).toBe(false)
    }
  })

  it('retries at most once on HTTP 422 for openai-responses and records fallback_failed if Attempt 2 also fails', async () => {
    const server = await startMockServer((_req, attempt) => {
      if (attempt === 1) {
        return {
          status: 422,
          contentType: 'application/json',
          body: JSON.stringify({ error: { message: 'Unsupported header: session-id' } }),
        }
      }
      return {
        status: 400,
        contentType: 'application/json',
        body: JSON.stringify({ error: { message: 'Still rejected: prompt_cache_key' } }),
      }
    })
    const dir = await makeTempDir()
    const repoDir = await makeTempDir('opengit-affinity-422-')
    const provider: AiProviderConfig = {
      id: 'resp-fail',
      name: 'Responses Fail',
      kind: 'custom',
      enabled: true,
      api: 'openai-responses',
      baseUrl: server.url,
      apiKey: 'test-key',
      models: [{ id: 'gpt-5-fail', name: 'GPT-5 Fail' }],
    }
    const backend = createPiBackend({ agentDir: () => dir, initialSettings: makeAiSettings(provider, 'gpt-5-fail') })
    cleanups.push(() => backend.shutdown())

    const records: AiExchangeCaptureRecord[] = []
    const session = await backend.createChatSession({
      cwd: repoDir,
      sessionId: 'sess-422-1',
      beforeToolCall: async () => undefined,
      traceSink: makeTraceSink(records),
    })
    cleanups.push(() => session.dispose())

    await session.prompt('Trigger 422 then 400')
    expect(server.requests).toHaveLength(2)
    expect(server.requests[0]?.headers['session-id']).toBeTruthy()
    expect(server.requests[1]?.body.prompt_cache_key).toBeUndefined()
    expect(server.requests[1]?.headers['session-id']).toBeUndefined()
    expect(server.requests[1]?.headers['x-client-request-id']).toBeUndefined()
    expect(records).toHaveLength(1)
    expect(records[0]?.httpStatuses.map((s) => s.status)).toEqual([422, 400])
    expect(records[0]?.httpHeaders?.affinity).toMatchObject({
      status: 'fallback_failed',
      reason: 'rejected_422',
      matchedToken: 'session-id',
      rejectedStatus: 422,
      retriedWithoutAffinity: true,
      learnedSuppression: true,
    })
  })

  it('suppresses all five provider-level affinity headers on off, fallback retry, and learned suppression for openai-responses and openai-completions', async () => {
    const ALL_FIVE_PROVIDER_HEADERS: Record<string, string> = {
      session_id: 'prov-session-underscore',
      'session-id': 'prov-session-dash',
      'x-session-affinity': 'prov-affinity',
      'x-client-request-id': 'prov-client-req',
      'x-session-id': 'prov-openrouter-session',
      'X-Custom-Keep': 'custom-preserved',
    }
    const assertNoAffinityOnWire = (req: CapturedHttpRequest) => {
      expect(req.body.prompt_cache_key).toBeUndefined()
      expect(req.headers['session_id']).toBeUndefined()
      expect(req.headers['session-id']).toBeUndefined()
      expect(req.headers['x-session-affinity']).toBeUndefined()
      expect(req.headers['x-client-request-id']).toBeUndefined()
      expect(req.headers['x-session-id']).toBeUndefined()
      expect(req.headers['x-custom-keep']).toBe('custom-preserved')
    }

    for (const api of ['openai-responses', 'openai-completions'] as const) {
      // 1) Configured `off` must strip all five provider-level affinity headers and body key.
      const offServer = await startMockServer(() => ({
        body: api === 'openai-responses' ? responsesSse('OFF_OK') : completionsSse('OFF_OK'),
      }))
      const offDir = await makeTempDir()
      const offRepo = await makeTempDir('opengit-affinity-prov-off-')
      const offProvider: AiProviderConfig = {
        id: `prov-off-${api}`,
        name: 'Provider Off',
        kind: 'custom',
        enabled: true,
        api,
        baseUrl: offServer.url,
        apiKey: 'test-key',
        headers: ALL_FIVE_PROVIDER_HEADERS,
        promptCacheAffinity: 'off',
        models: [{ id: 'm1', name: 'M1' }],
      }
      const offBackend = createPiBackend({ agentDir: () => offDir, initialSettings: makeAiSettings(offProvider) })
      cleanups.push(() => offBackend.shutdown())
      const offSession = await offBackend.createChatSession({
        cwd: offRepo,
        sessionId: `sess-prov-off-${api}`,
        beforeToolCall: async () => undefined,
      })
      cleanups.push(() => offSession.dispose())

      await offSession.prompt('Test provider-level affinity header suppression when off')
      expect(offServer.requests).toHaveLength(1)
      assertNoAffinityOnWire(offServer.requests[0]!)

      // 2) Fallback retry AND subsequent learned suppression must also strip all five provider-level headers.
      const fbServer = await startMockServer((req) => {
        const hasAnyAffinityHeader =
          req.headers['session_id'] !== undefined ||
          req.headers['session-id'] !== undefined ||
          req.headers['x-session-affinity'] !== undefined ||
          req.headers['x-client-request-id'] !== undefined ||
          req.headers['x-session-id'] !== undefined
        if (req.body.prompt_cache_key !== undefined || hasAnyAffinityHeader) {
          return {
            status: 400,
            contentType: 'application/json',
            body: JSON.stringify({ error: { message: 'Unsupported header: x-session-affinity' } }),
          }
        }
        return {
          status: 200,
          body: api === 'openai-responses' ? responsesSse('FB_OK') : completionsSse('FB_OK'),
        }
      })
      const fbDir = await makeTempDir()
      const fbRepo = await makeTempDir('opengit-affinity-prov-fb-')
      const fbProvider: AiProviderConfig = {
        id: `prov-fb-${api}`,
        name: 'Provider Fallback',
        kind: 'custom',
        enabled: true,
        api,
        baseUrl: fbServer.url,
        apiKey: 'test-key',
        headers: ALL_FIVE_PROVIDER_HEADERS,
        models: [{ id: 'm1', name: 'M1' }],
      }
      const fbBackend = createPiBackend({ agentDir: () => fbDir, initialSettings: makeAiSettings(fbProvider) })
      cleanups.push(() => fbBackend.shutdown())
      const fbSession = await fbBackend.createChatSession({
        cwd: fbRepo,
        sessionId: `sess-prov-fb-${api}`,
        beforeToolCall: async () => undefined,
      })
      cleanups.push(() => fbSession.dispose())

      await fbSession.prompt('Turn 1 triggers fallback')
      expect(fbServer.requests).toHaveLength(2)
      assertNoAffinityOnWire(fbServer.requests[1]!)

      await fbSession.prompt('Turn 2 uses learned suppression')
      expect(fbServer.requests).toHaveLength(3)
      assertNoAffinityOnWire(fbServer.requests[2]!)
    }
  })

  it('preserves built-in model-level headers across explicit openai, openrouter, off, fallback retry, and learned suppression modes', async () => {
    const assertNoAffinityOnWire = (req: CapturedHttpRequest) => {
      expect(req.body.prompt_cache_key).toBeUndefined()
      expect(req.headers['session_id']).toBeUndefined()
      expect(req.headers['session-id']).toBeUndefined()
      expect(req.headers['x-session-affinity']).toBeUndefined()
      expect(req.headers['x-client-request-id']).toBeUndefined()
      expect(req.headers['x-session-id']).toBeUndefined()
    }

    const targets = [
      {
        providerId: 'github-copilot',
        modelPredicate: (id: string) => id.includes('gpt-4o') || id.includes('gpt-4.1') || id.includes('gpt-5'),
        requiredHeaders: ['user-agent', 'editor-version', 'editor-plugin-version', 'copilot-integration-id'],
      },
      {
        providerId: 'nvidia',
        modelPredicate: () => true,
        requiredHeaders: ['nvcf-poll-seconds'],
      },
    ] as const

    for (const target of targets) {
      let rejectAffinity = false
      const server = await startMockServer((req) => {
        const hasAnyAffinityHeader =
          req.headers['session_id'] !== undefined ||
          req.headers['session-id'] !== undefined ||
          req.headers['x-session-affinity'] !== undefined ||
          req.headers['x-client-request-id'] !== undefined ||
          req.headers['x-session-id'] !== undefined
        if (rejectAffinity && (req.body.prompt_cache_key !== undefined || hasAnyAffinityHeader)) {
          return {
            status: 400,
            contentType: 'application/json',
            body: JSON.stringify({ error: { message: "Unknown parameter: 'prompt_cache_key'." } }),
          }
        }
        const isResponses = req.url.includes('/responses')
        return {
          status: 200,
          body: isResponses ? responsesSse('BUILTIN_HDR_OK') : completionsSse('BUILTIN_HDR_OK'),
        }
      })

      const dir = await makeTempDir(`opengit-builtin-hdr-${target.providerId}-`)
      const repoDir = await makeTempDir(`opengit-builtin-hdr-repo-${target.providerId}-`)

      const probeBackend = createPiBackend({ agentDir: () => dir, initialSettings: DEFAULT_SETTINGS.ai })
      cleanups.push(() => probeBackend.shutdown())
      const catalog = await probeBackend.listCatalogProviders()
      const entry = catalog.find((p) => p.id === target.providerId)
      expect(entry, `catalog should include built-in provider ${target.providerId}`).toBeDefined()
      expect(entry?.supportsPromptCacheAffinity).toBe(true)
      const chosenModel = entry!.models.find((m) => target.modelPredicate(m.id)) ?? entry!.models[0]
      expect(chosenModel, `expected selectable model for ${target.providerId}`).toBeDefined()
      await probeBackend.shutdown()

      const makeBuiltinProvider = (mode: 'openai' | 'openrouter' | 'off'): AiProviderConfig => ({
        id: target.providerId,
        name: entry!.name,
        kind: 'builtin',
        enabled: true,
        apiKey: 'test-key',
        baseUrl: server.url,
        promptCacheAffinity: mode,
        models: [],
      })

      const backend = createPiBackend({
        agentDir: () => dir,
        initialSettings: makeAiSettings(makeBuiltinProvider('openai'), chosenModel!.id),
      })
      cleanups.push(() => backend.shutdown())

      const session = await backend.createChatSession({
        cwd: repoDir,
        sessionId: `sess-builtin-${target.providerId}`,
        beforeToolCall: async () => undefined,
      })
      cleanups.push(() => session.dispose())

      const assertBuiltinHeadersPresent = (req: CapturedHttpRequest, label: string) => {
        for (const headerName of target.requiredHeaders) {
          expect(req.headers[headerName], `${target.providerId} (${label}) must keep header ${headerName}`).toBeTruthy()
        }
      }

      // 1) Explicit `openai` mode: keeps built-in model headers and sends OpenAI affinity.
      await session.prompt('Explicit openai mode')
      expect(server.requests).toHaveLength(1)
      const openaiReq = server.requests[0]!
      assertBuiltinHeadersPresent(openaiReq, 'openai')
      expect(openaiReq.body.prompt_cache_key).toBeTruthy()
      expect(openaiReq.headers['x-client-request-id']).toBeTruthy()

      // 2) Explicit `openrouter` mode: keeps built-in model headers and sends OpenRouter affinity.
      await backend.syncSettings(makeAiSettings(makeBuiltinProvider('openrouter'), chosenModel!.id))
      await session.syncModel({ provider: target.providerId, id: chosenModel!.id })
      await session.prompt('Explicit openrouter mode')
      expect(server.requests).toHaveLength(2)
      const openrouterReq = server.requests[1]!
      assertBuiltinHeadersPresent(openrouterReq, 'openrouter')
      expect(openrouterReq.body.prompt_cache_key).toBeTruthy()
      expect(openrouterReq.headers['x-session-id']).toBeTruthy()

      // 3) Explicit `off` mode: keeps built-in model headers while stripping all affinity metadata.
      await backend.syncSettings(makeAiSettings(makeBuiltinProvider('off'), chosenModel!.id))
      await session.syncModel({ provider: target.providerId, id: chosenModel!.id })
      await session.prompt('Explicit off mode')
      expect(server.requests).toHaveLength(3)
      const offReq = server.requests[2]!
      assertBuiltinHeadersPresent(offReq, 'off')
      assertNoAffinityOnWire(offReq)

      // 4) Fallback retry + learned suppression: strips only affinity metadata, keeps built-in model headers.
      rejectAffinity = true
      await backend.syncSettings(makeAiSettings(makeBuiltinProvider('openai'), chosenModel!.id))
      await session.syncModel({ provider: target.providerId, id: chosenModel!.id })
      await session.prompt('Fallback trigger turn')
      expect(server.requests).toHaveLength(5)
      assertBuiltinHeadersPresent(server.requests[3]!, 'fallback-attempt-1')
      assertBuiltinHeadersPresent(server.requests[4]!, 'fallback-attempt-2')
      assertNoAffinityOnWire(server.requests[4]!)

      await session.prompt('Learned suppression turn')
      expect(server.requests).toHaveLength(6)
      assertBuiltinHeadersPresent(server.requests[5]!, 'learned-suppression')
      assertNoAffinityOnWire(server.requests[5]!)
    }
  })

  it('keeps $HOME, ${HOME}, embedded dollars, and leading ! literal on the wire for built-in model headers and provider headers', async () => {
    const previousHome = process.env.HOME
    const homeSentinel = '/leaked-home-sentinel'
    process.env.HOME = homeSentinel
    cleanups.push(() => {
      if (previousHome === undefined) delete process.env.HOME
      else process.env.HOME = previousHome
    })

    const literalModelHeaders: Record<string, string> = {
      'X-Model-Bare': '$HOME',
      'X-Model-Braced': '${HOME}',
      'X-Model-Embedded': 'pre-$HOME-${HOME}-$$-$!-post',
      'X-Model-Bang-Env': '!$HOME',
      'X-Model-Bang-Cmd': '!echo leaked-cmd',
    }
    const literalProviderHeaders: Record<string, string> = {
      'X-Provider-Bare': '$HOME',
      'X-Provider-Braced': '${HOME}',
      'X-Provider-Embedded': 'prov-$HOME-${HOME}-$$-$!-post',
      'X-Provider-Bang-Env': '!$HOME',
      'X-Provider-Bang-Cmd': '!echo leaked-prov-cmd',
    }

    const assertLiteralHeadersOnWire = (
      req: CapturedHttpRequest,
      expected: Record<string, string>,
      label: string,
    ) => {
      for (const [name, value] of Object.entries(expected)) {
        const observed = req.headers[name.toLowerCase()]
        expect(observed, `${label}: header ${name} must remain literal`).toBe(value)
        expect(String(observed), `${label}: header ${name} must not expand HOME`).not.toContain(homeSentinel)
        expect(String(observed), `${label}: header ${name} must not execute shell command`).not.toBe('leaked-cmd')
        expect(String(observed), `${label}: header ${name} must not execute provider shell command`).not.toBe(
          'leaked-prov-cmd',
        )
      }
    }

    const assertNoAffinityOnWire = (req: CapturedHttpRequest) => {
      expect(req.body.prompt_cache_key).toBeUndefined()
      expect(req.headers['session_id']).toBeUndefined()
      expect(req.headers['session-id']).toBeUndefined()
      expect(req.headers['x-session-affinity']).toBeUndefined()
      expect(req.headers['x-client-request-id']).toBeUndefined()
      expect(req.headers['x-session-id']).toBeUndefined()
    }

    // 1) Built-in model-level headers + built-in provider-level headers across openai, openrouter, off, fallback retry, and learned suppression.
    let rejectBuiltinAffinity = false
    const builtinServer = await startMockServer((req) => {
      const hasAnyAffinityHeader =
        req.headers['session_id'] !== undefined ||
        req.headers['session-id'] !== undefined ||
        req.headers['x-session-affinity'] !== undefined ||
        req.headers['x-client-request-id'] !== undefined ||
        req.headers['x-session-id'] !== undefined
      if (rejectBuiltinAffinity && (req.body.prompt_cache_key !== undefined || hasAnyAffinityHeader)) {
        return {
          status: 400,
          contentType: 'application/json',
          body: JSON.stringify({ error: { message: "Unknown parameter: 'prompt_cache_key'." } }),
        }
      }
      return { status: 200, body: completionsSse('LITERAL_BUILTIN_OK') }
    })

    const builtinDir = await makeTempDir('opengit-literal-builtin-')
    const builtinRepo = await makeTempDir('opengit-literal-builtin-repo-')
    // Seed a built-in `groq` catalog entry carrying literal $ / ! model-level headers.
    await fs.writeFile(
      path.join(builtinDir, 'models-store.json'),
      JSON.stringify({
        groq: {
          models: [
            {
              id: 'literal-hdr-model',
              name: 'Literal Header Model',
              provider: 'groq',
              type: 'chat',
              api: 'openai-completions',
              baseUrl: builtinServer.url,
              input: ['text'],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 128_000,
              maxTokens: 8_192,
              reasoning: false,
              headers: literalModelHeaders,
            },
          ],
          lastModified: 9_999_999_999_999,
          checkedAt: Date.now(),
        },
      }),
    )

    const makeBuiltinProvider = (mode: 'openai' | 'openrouter' | 'off'): AiProviderConfig => ({
      id: 'groq',
      name: 'Groq',
      kind: 'builtin',
      enabled: true,
      apiKey: 'test-key',
      baseUrl: builtinServer.url,
      headers: {
        ...literalProviderHeaders,
        'x-session-affinity': 'provider-affinity-to-strip',
      },
      promptCacheAffinity: mode,
      models: [],
    })

    const builtinBackend = createPiBackend({
      agentDir: () => builtinDir,
      initialSettings: makeAiSettings(makeBuiltinProvider('openai'), 'literal-hdr-model'),
    })
    cleanups.push(() => builtinBackend.shutdown())

    const builtinRecords: AiExchangeCaptureRecord[] = []
    const builtinSession = await builtinBackend.createChatSession({
      cwd: builtinRepo,
      sessionId: 'sess-literal-builtin',
      beforeToolCall: async () => undefined,
      traceSink: makeTraceSink(builtinRecords),
    })
    cleanups.push(() => builtinSession.dispose())

    const combinedExpected = { ...literalModelHeaders, ...literalProviderHeaders }

    // Explicit `openai` mode.
    await builtinSession.prompt('Builtin openai literal headers')
    expect(builtinServer.requests).toHaveLength(1)
    assertLiteralHeadersOnWire(builtinServer.requests[0]!, combinedExpected, 'builtin-openai')
    expect(builtinServer.requests[0]!.body.prompt_cache_key).toBeTruthy()
    expect(builtinServer.requests[0]!.headers['x-client-request-id']).toBeTruthy()

    // Explicit `openrouter` mode.
    await builtinBackend.syncSettings(makeAiSettings(makeBuiltinProvider('openrouter'), 'literal-hdr-model'))
    await builtinSession.syncModel({ provider: 'groq', id: 'literal-hdr-model' })
    await builtinSession.prompt('Builtin openrouter literal headers')
    expect(builtinServer.requests).toHaveLength(2)
    assertLiteralHeadersOnWire(builtinServer.requests[1]!, combinedExpected, 'builtin-openrouter')
    expect(builtinServer.requests[1]!.body.prompt_cache_key).toBeTruthy()
    expect(builtinServer.requests[1]!.headers['x-session-id']).toBeTruthy()

    // Explicit `off` mode: strips affinity headers while preserving all literal model & provider headers.
    await builtinBackend.syncSettings(makeAiSettings(makeBuiltinProvider('off'), 'literal-hdr-model'))
    await builtinSession.syncModel({ provider: 'groq', id: 'literal-hdr-model' })
    await builtinSession.prompt('Builtin off literal headers')
    expect(builtinServer.requests).toHaveLength(3)
    assertLiteralHeadersOnWire(builtinServer.requests[2]!, combinedExpected, 'builtin-off')
    assertNoAffinityOnWire(builtinServer.requests[2]!)

    // Fallback retry + learned suppression: strips only affinity headers, keeps all literal model & provider headers.
    rejectBuiltinAffinity = true
    await builtinBackend.syncSettings(makeAiSettings(makeBuiltinProvider('openai'), 'literal-hdr-model'))
    await builtinSession.syncModel({ provider: 'groq', id: 'literal-hdr-model' })
    await builtinSession.prompt('Builtin fallback trigger')
    expect(builtinServer.requests).toHaveLength(5)
    assertLiteralHeadersOnWire(builtinServer.requests[3]!, combinedExpected, 'builtin-fallback-attempt-1')
    assertLiteralHeadersOnWire(builtinServer.requests[4]!, combinedExpected, 'builtin-fallback-attempt-2')
    assertNoAffinityOnWire(builtinServer.requests[4]!)

    await builtinSession.prompt('Builtin learned suppression')
    expect(builtinServer.requests).toHaveLength(6)
    assertLiteralHeadersOnWire(builtinServer.requests[5]!, combinedExpected, 'builtin-learned-suppression')
    assertNoAffinityOnWire(builtinServer.requests[5]!)

    // 2) Custom provider-header path across openai, openrouter, off, fallback retry, and learned suppression.
    let rejectCustomAffinity = false
    const customServer = await startMockServer((req) => {
      const hasAnyAffinityHeader =
        req.headers['session_id'] !== undefined ||
        req.headers['session-id'] !== undefined ||
        req.headers['x-session-affinity'] !== undefined ||
        req.headers['x-client-request-id'] !== undefined ||
        req.headers['x-session-id'] !== undefined
      if (rejectCustomAffinity && (req.body.prompt_cache_key !== undefined || hasAnyAffinityHeader)) {
        return {
          status: 400,
          contentType: 'application/json',
          body: JSON.stringify({ error: { message: 'Unsupported header: x-session-affinity' } }),
        }
      }
      return { status: 200, body: completionsSse('LITERAL_CUSTOM_OK') }
    })

    const customDir = await makeTempDir('opengit-literal-custom-')
    const customRepo = await makeTempDir('opengit-literal-custom-repo-')
    const makeCustomProvider = (mode: 'openai' | 'openrouter' | 'off'): AiProviderConfig => ({
      id: 'literal-custom',
      name: 'Literal Custom',
      kind: 'custom',
      enabled: true,
      api: 'openai-completions',
      baseUrl: customServer.url,
      apiKey: 'test-key',
      headers: {
        ...literalProviderHeaders,
        'x-session-affinity': 'custom-affinity-to-strip',
      },
      promptCacheAffinity: mode,
      models: [{ id: 'm1', name: 'M1' }],
    })

    const customBackend = createPiBackend({
      agentDir: () => customDir,
      initialSettings: makeAiSettings(makeCustomProvider('openai'), 'm1'),
    })
    cleanups.push(() => customBackend.shutdown())
    const customSession = await customBackend.createChatSession({
      cwd: customRepo,
      sessionId: 'sess-literal-custom',
      beforeToolCall: async () => undefined,
    })
    cleanups.push(() => customSession.dispose())

    await customSession.prompt('Custom openai')
    expect(customServer.requests).toHaveLength(1)
    assertLiteralHeadersOnWire(customServer.requests[0]!, literalProviderHeaders, 'custom-openai')

    await customBackend.syncSettings(makeAiSettings(makeCustomProvider('openrouter'), 'm1'))
    await customSession.syncModel({ provider: 'literal-custom', id: 'm1' })
    await customSession.prompt('Custom openrouter')
    expect(customServer.requests).toHaveLength(2)
    assertLiteralHeadersOnWire(customServer.requests[1]!, literalProviderHeaders, 'custom-openrouter')
    expect(customServer.requests[1]!.headers['x-session-id']).toBeTruthy()

    await customBackend.syncSettings(makeAiSettings(makeCustomProvider('off'), 'm1'))
    await customSession.syncModel({ provider: 'literal-custom', id: 'm1' })
    await customSession.prompt('Custom off')
    expect(customServer.requests).toHaveLength(3)
    assertLiteralHeadersOnWire(customServer.requests[2]!, literalProviderHeaders, 'custom-off')
    assertNoAffinityOnWire(customServer.requests[2]!)

    rejectCustomAffinity = true
    await customBackend.syncSettings(makeAiSettings(makeCustomProvider('openai'), 'm1'))
    await customSession.syncModel({ provider: 'literal-custom', id: 'm1' })
    await customSession.prompt('Custom fallback trigger')
    expect(customServer.requests).toHaveLength(5)
    assertLiteralHeadersOnWire(customServer.requests[4]!, literalProviderHeaders, 'custom-fallback-retry')
    assertNoAffinityOnWire(customServer.requests[4]!)

    await customSession.prompt('Custom learned suppression')
    expect(customServer.requests).toHaveLength(6)
    assertLiteralHeadersOnWire(customServer.requests[5]!, literalProviderHeaders, 'custom-learned-suppression')
    assertNoAffinityOnWire(customServer.requests[5]!)

    // Summaries built from captured exchanges never leak custom/model header values or affinity tokens.
    const dbDir = await makeTempDir('opengit-literal-db-')
    const db = openBotsDb(path.join(dbDir, 'bots.sqlite'))
    cleanups.push(() => db.close())
    const now = Date.now()
    db.insertBot({
      id: 'bot-literal',
      name: 'Literal Bot',
      createdAt: now,
      updatedAt: now,
      about: 'Header containment check',
      model: null,
      reasoningEffort: null,
      settings: defaultBotSettings(),
      piSessionFile: null,
      greeted: false,
      lastMessage: null,
      lastMessageAt: null,
      unread: 0,
    })
    for (const captured of builtinRecords) {
      const prepared = prepareBotAiExchangeInsert({
        botId: 'bot-literal',
        botName: 'Literal Bot',
        sessionId: captured.sessionId ?? null,
        source: captured.source,
        provider: captured.provider ?? null,
        model: captured.model ?? null,
        api: captured.api ?? null,
        reasoningLevel: captured.reasoningLevel ?? null,
        status: captured.status,
        createdAt: captured.createdAt,
        completedAt: captured.completedAt,
        durationMs: captured.durationMs,
        httpStatuses: captured.httpStatuses,
        httpHeaders: captured.httpHeaders ?? null,
        canonicalContext: captured.canonicalContext,
        providerPayload: captured.providerPayload,
        response: captured.response,
        error: captured.error ?? null,
      })
      const summary = db.insertAiExchange(prepared)
      const summaryJson = JSON.stringify(summary)
      expect(summaryJson).not.toContain('$HOME')
      expect(summaryJson).not.toContain(homeSentinel)
      expect(summaryJson).not.toContain('prompt_cache_key')
      expect(summaryJson).not.toContain('x-session-affinity')
      expect('httpHeaders' in summary).toBe(false)
    }
  })

  it('does not start Attempt 2 when HTTP 400 returns timeout text naming prompt_cache_key', async () => {
    const server = await startMockServer(() => ({
      status: 400,
      contentType: 'application/json',
      body: JSON.stringify({
        error: { message: 'Request timed out while validating prompt_cache_key' },
      }),
    }))
    const dir = await makeTempDir()
    const repoDir = await makeTempDir('opengit-affinity-timeout400-')
    const provider: AiProviderConfig = {
      id: 'timeout-proxy',
      name: 'Timeout Proxy',
      kind: 'custom',
      enabled: true,
      api: 'openai-completions',
      baseUrl: server.url,
      apiKey: 'test-key',
      models: [{ id: 'm1', name: 'M1' }],
    }
    const backend = createPiBackend({ agentDir: () => dir, initialSettings: makeAiSettings(provider) })
    cleanups.push(() => backend.shutdown())

    // runReadOnlyTask disables Pi SDK's own timeout retry so any second attempt would come from affinity fallback.
    // Top-level rejection must also sanitize affinity tokens.
    let thrownErr: unknown = null
    try {
      await backend.runReadOnlyTask({
        cwd: repoDir,
        system: 'System',
        prompt: 'Trigger HTTP 400 timeout',
        model: { provider: 'timeout-proxy', id: 'm1' },
      })
    } catch (error) {
      thrownErr = error
    }
    expect(thrownErr).toBeInstanceOf(Error)
    expect((thrownErr as Error).message).toBe(REDACTED_AFFINITY_ERROR_TEXT)
    expect((thrownErr as Error).message).not.toContain('prompt_cache_key')

    expect(server.requests).toHaveLength(1)
    expect(server.requests[0]?.body.prompt_cache_key).toBeTruthy()
    const suppressionExists = await fs
      .stat(path.join(dir, AFFINITY_SUPPRESSION_FILENAME))
      .then(() => true)
      .catch(() => false)
    expect(suppressionExists).toBe(false)
  })

  it('keeps affinity rejection tokens out of httpStatuses[].error, exchange summaries, and activity IPC while preserving lazy detail diagnostics', async () => {
    const rejectionText = "Unknown parameter: 'prompt_cache_key' and header x-session-affinity"
    const server = await startMockServer((req) => {
      if (req.body.prompt_cache_key !== undefined || req.headers['x-session-affinity']) {
        return {
          status: 400,
          contentType: 'application/json',
          body: JSON.stringify({ error: { message: rejectionText } }),
        }
      }
      return { status: 200, body: completionsSse('CLEAN_SUMMARY_OK') }
    })
    const dir = await makeTempDir()
    const repoDir = await makeTempDir('opengit-affinity-summary-')
    const dbDir = await makeTempDir('opengit-affinity-db-')
    const provider: AiProviderConfig = {
      id: 'leak-check-proxy',
      name: 'Leak Check Proxy',
      kind: 'custom',
      enabled: true,
      api: 'openai-completions',
      baseUrl: server.url,
      apiKey: 'test-key',
      models: [{ id: 'm1', name: 'M1' }],
    }
    const backend = createPiBackend({ agentDir: () => dir, initialSettings: makeAiSettings(provider) })
    cleanups.push(() => backend.shutdown())

    const records: AiExchangeCaptureRecord[] = []
    const session = await backend.createChatSession({
      cwd: repoDir,
      sessionId: 'sess-summary-leak',
      beforeToolCall: async () => undefined,
      traceSink: makeTraceSink(records),
    })
    cleanups.push(() => session.dispose())

    await session.prompt('Trigger fallback and verify summaries stay clean')
    expect(records).toHaveLength(1)
    const captured = records[0]!
    expect(captured.httpStatuses.map((s) => s.status)).toEqual([400, 200])
    expect(captured.httpStatuses[0]?.error).toBeUndefined()
    expect(JSON.stringify(captured.httpStatuses)).not.toContain('prompt_cache_key')
    expect(JSON.stringify(captured.httpStatuses)).not.toContain('x-session-affinity')

    const db = openBotsDb(path.join(dbDir, 'bots.sqlite'))
    cleanups.push(() => db.close())
    const now = Date.now()
    const bot = { id: 'bot-summary-leak', name: 'Summary Bot' }
    db.insertBot({
      id: bot.id,
      name: bot.name,
      createdAt: now,
      updatedAt: now,
      about: 'Check summary isolation',
      model: null,
      reasoningEffort: null,
      settings: defaultBotSettings(),
      piSessionFile: null,
      greeted: false,
      lastMessage: null,
      lastMessageAt: null,
      unread: 0,
    })
    const prepared = prepareBotAiExchangeInsert({
      botId: bot.id,
      botName: bot.name,
      sessionId: captured.sessionId ?? null,
      source: captured.source,
      provider: captured.provider ?? null,
      model: captured.model ?? null,
      api: captured.api ?? null,
      reasoningLevel: captured.reasoningLevel ?? null,
      status: captured.status,
      createdAt: captured.createdAt,
      completedAt: captured.completedAt,
      durationMs: captured.durationMs,
      httpStatuses: captured.httpStatuses,
      httpHeaders: captured.httpHeaders ?? null,
      canonicalContext: captured.canonicalContext,
      providerPayload: captured.providerPayload,
      response: captured.response,
      error: captured.error ?? null,
    })
    const insertedSummary = db.insertAiExchange(prepared)
    const listedSummaries = db.listAiExchangeSummaries({ botId: bot.id })
    expect(listedSummaries).toHaveLength(1)
    const summaryJson = JSON.stringify({ insertedSummary, listedSummaries })
    for (const forbidden of ['prompt_cache_key', 'x-session-affinity', 'session_id', 'session-id', 'Unknown parameter']) {
      expect(summaryJson).not.toContain(forbidden)
    }
    expect('httpHeaders' in listedSummaries[0]!).toBe(false)

    const activityEntry = aiExchangeSummaryToActivityEntry(listedSummaries[0]!, 1)
    const activityJson = JSON.stringify(activityEntry)
    for (const forbidden of ['prompt_cache_key', 'x-session-affinity', 'Unknown parameter']) {
      expect(activityJson).not.toContain(forbidden)
    }

    // Lazy detail + Copy/Download JSON retain sanitized affinity diagnostics.
    const detail = db.getAiExchange(insertedSummary.id)!
    expect(detail.httpHeaders?.affinity).toMatchObject({
      status: 'fallback_succeeded',
      matchedToken: 'prompt_cache_key',
      rejectedStatus: 400,
      retriedWithoutAffinity: true,
      learnedSuppression: true,
    })
    expect(buildExchangeDownloadJson(detail)).toContain('"fallback_succeeded"')
  })

  it('scrubs affinity tokens across real fallback failures, legacy SQLite rows, direct activity broadcasts, metrics diagnosis, and diagnostic logs', async () => {
    const FORBIDDEN_STRINGS = [
      'prompt_cache_key',
      'session_id',
      'session-id',
      'x-session-affinity',
      'x-client-request-id',
      'x-session-id',
      'Unsupported header',
      'Still rejected',
    ]
    const assertCleanNonLazy = (label: string, payload: unknown) => {
      const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload)
      for (const token of FORBIDDEN_STRINGS) {
        expect(serialized, `${label} must not contain "${token}"`).not.toContain(token)
      }
    }

    // 1) Real fallback failure (Attempt 1 -> 422 session-id; Attempt 2 -> 400 prompt_cache_key).
    const failServer = await startMockServer((_req, attempt) => {
      if (attempt === 1) {
        return {
          status: 422,
          contentType: 'application/json',
          body: JSON.stringify({ error: { message: 'Unsupported header: session-id' } }),
        }
      }
      return {
        status: 400,
        contentType: 'application/json',
        body: JSON.stringify({ error: { message: 'Still rejected: prompt_cache_key' } }),
      }
    })
    const dir = await makeTempDir()
    const repoDir = await makeTempDir('opengit-affinity-fail-leak-')
    const dbDir = await makeTempDir('opengit-affinity-fail-db-')
    const dbPath = path.join(dbDir, 'bots.sqlite')
    const provider: AiProviderConfig = {
      id: 'fail-leak-proxy',
      name: 'Fail Leak Proxy',
      kind: 'custom',
      enabled: true,
      api: 'openai-responses',
      baseUrl: failServer.url,
      apiKey: 'test-key',
      models: [{ id: 'gpt-5-leak', name: 'GPT-5 Leak' }],
    }
    const backend = createPiBackend({ agentDir: () => dir, initialSettings: makeAiSettings(provider, 'gpt-5-leak') })
    cleanups.push(() => backend.shutdown())

    const records: AiExchangeCaptureRecord[] = []
    const session = await backend.createChatSession({
      cwd: repoDir,
      sessionId: 'sess-fail-leak',
      beforeToolCall: async () => undefined,
      traceSink: makeTraceSink(records),
    })
    cleanups.push(() => session.dispose())

    await session.prompt('Trigger real fallback failure')
    expect(records).toHaveLength(1)
    const captured = records[0]!

    const db = openBotsDb(dbPath)
    cleanups.push(() => db.close())
    const now = Date.now()
    const botId = 'bot-fail-leak'
    db.insertBot({
      id: botId,
      name: 'Fail Leak Bot',
      createdAt: now,
      updatedAt: now,
      about: 'Verify zero affinity leakage',
      model: null,
      reasoningEffort: null,
      settings: defaultBotSettings(),
      piSessionFile: null,
      greeted: false,
      lastMessage: null,
      lastMessageAt: null,
      unread: 0,
    })

    const prepared = prepareBotAiExchangeInsert({
      id: 'ex-fallback-failed',
      botId,
      botName: 'Fail Leak Bot',
      sessionId: captured.sessionId ?? null,
      source: captured.source,
      provider: captured.provider ?? null,
      model: captured.model ?? null,
      api: captured.api ?? null,
      reasoningLevel: captured.reasoningLevel ?? null,
      status: captured.status,
      createdAt: captured.createdAt,
      completedAt: captured.completedAt,
      durationMs: captured.durationMs,
      httpStatuses: captured.httpStatuses,
      httpHeaders: captured.httpHeaders ?? null,
      canonicalContext: captured.canonicalContext,
      providerPayload: captured.providerPayload,
      response: captured.response,
      error: captured.error ?? null,
    })
    assertCleanNonLazy('prepared.error', prepared.error ?? '')
    assertCleanNonLazy('prepared.httpStatuses', prepared.httpStatuses)

    const failedSummary = db.insertAiExchange(prepared)
    assertCleanNonLazy('fallback_failed summary', failedSummary)
    assertCleanNonLazy('listed summaries', db.listAiExchangeSummaries({ botId }))

    // Lazy detail + download JSON still retain allowed affinity diagnostics.
    const failedDetail = db.getAiExchange(failedSummary.id)!
    expect(failedDetail.httpHeaders?.affinity).toMatchObject({
      status: 'fallback_failed',
      reason: 'rejected_422',
      matchedToken: 'session-id',
      rejectedStatus: 422,
      retriedWithoutAffinity: true,
      learnedSuppression: true,
    })
    expect(buildExchangeDownloadJson(failedDetail)).toContain('"fallback_failed"')

    // 2) Metrics diagnosis output for fallback_failed + legacy metric row.
    db.metrics.recordExchangeMetric({
      exchangeId: failedSummary.id,
      botId,
      botName: 'Fail Leak Bot',
      sessionId: 'sess-fail-leak',
      traceId: 'trace-1',
      turnId: 'turn-1',
      parentTurnId: null,
      parentBotId: null,
      parentBotName: null,
      causeKind: 'user_prompt',
      causeRef: 'source:chat',
      triggerKind: 'user',
      delegationDepth: 0,
      rootBotId: botId,
      rootBotName: 'Fail Leak Bot',
      source: 'chat',
      provider: 'fail-leak-proxy',
      model: 'gpt-5-leak',
      api: 'openai-responses',
      reasoningLevel: 'off',
      status: 'error',
      createdAt: captured.createdAt,
      completedAt: captured.completedAt,
      durationMs: captured.durationMs,
      httpAttemptCount: 2,
      messageCount: 1,
      toolCount: 0,
      errorCategory: 'provider_error',
      errorMessage: captured.error ?? 'Still rejected: prompt_cache_key',
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      promptInputTokens: 0,
      usageSource: 'estimated',
      cacheUsageStatus: 'unavailable',
      cacheHitRate: null,
      cacheSavingsUsd: null,
      systemPromptHash: null,
      toolsHash: null,
      conversationPrefixHash: null,
      conversationPostResponseHash: null,
      isNewSession: true,
      afterCompaction: false,
      previousComparableExchangeId: null,
      elapsedSincePreviousMs: null,
      cacheDiagnosis: null,
      cacheDiagnosisFactors: [],
      isCacheAnomaly: false,
      inputCostUsd: 0,
      outputCostUsd: 0,
      cacheReadCostUsd: 0,
      cacheWriteCostUsd: 0,
      totalCostUsd: 0,
      costSource: 'unknown',
    })
    const diag = db.metrics.getExchangeCacheDiagnosis(failedSummary.id)
    expect(diag).not.toBeNull()
    assertCleanNonLazy('metrics diagnosis JSON', diag)

    // 3) Legacy persisted rows (bypassing write sanitizers directly via SQLite).
    const rawDb = new DatabaseSync(dbPath)
    cleanups.push(() => rawDb.close())
    rawDb
      .prepare(
        `INSERT INTO bot_ai_exchanges (
           id, bot_id, bot_name, session_id, source, provider, model, api, reasoning_level,
           status, created_at, completed_at, duration_ms, http_statuses_json, http_headers_json,
           canonical_context_json, provider_payload_json, response_json, error,
           message_count, tool_count, request_chars, response_chars, request_est_tokens, response_est_tokens
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'legacy-affinity-row',
        botId,
        'Fail Leak Bot',
        'sess-legacy',
        'chat',
        'proxy',
        'm1',
        'openai-completions',
        'off',
        'error',
        now - 10_000,
        now - 9_000,
        1_000,
        JSON.stringify([{ attempt: 1, status: 400, at: now - 9_500, error: '400 Unsupported header: x-session-affinity' }]),
        null,
        null,
        null,
        null,
        '400 Still rejected: prompt_cache_key and x-client-request-id',
        1,
        0,
        10,
        0,
        3,
        0,
      )
    rawDb
      .prepare(
        `UPDATE bot_ai_exchange_metrics SET error_message = ? WHERE exchange_id = ?`,
      )
      .run('400 Still rejected: prompt_cache_key and session_id', failedSummary.id)

    const legacySummaries = db.listAiExchangeSummaries({ botId })
    const legacyRow = legacySummaries.find((s) => s.id === 'legacy-affinity-row')!
    expect(legacyRow).toBeDefined()
    expect(legacyRow.httpStatuses[0]?.error).toBeUndefined()
    assertCleanNonLazy('legacy exchange summary', legacyRow)
    assertCleanNonLazy('legacy hydrated activity', hydrateBotActivityEntries([], [legacyRow]))
    assertCleanNonLazy('legacy metrics diagnosis JSON', db.metrics.getExchangeCacheDiagnosis(failedSummary.id))

    // 4) Direct activity broadcasting (`recordActivity` & `recordActivityError`).
    const broadcastEntries: ActivityEntry[] = []
    setActivityBroadcaster((entry) => broadcastEntries.push(entry))
    cleanups.push(() => {
      setActivityBroadcaster(null)
      clearActivity('bot', botId)
      clearActivity('application')
    })

    recordActivity({
      scope: 'bot',
      botId,
      repoPath: null,
      at: now,
      label: 'Unsupported header: x-session-affinity',
      detail: 'Unsupported header: x-session-affinity',
      durationMs: 120,
      ok: false,
      error: '400 Still rejected: prompt_cache_key',
    })
    recordActivityError({
      scope: 'application',
      label: 'Unsupported header: x-session-affinity',
      detail: 'header x-session-id rejected',
      error: new Error('422 Unsupported header: session-id'),
    })
    expect(broadcastEntries).toHaveLength(2)
    expect(broadcastEntries[0]?.label).toBe(REDACTED_AFFINITY_ERROR_TEXT)
    expect(broadcastEntries[1]?.label).toBe(REDACTED_AFFINITY_ERROR_TEXT)
    assertCleanNonLazy('direct activity broadcasts', broadcastEntries)
    assertCleanNonLazy('stored bot activity log', activityLog('bot', botId))
    assertCleanNonLazy('stored application activity log', activityLog('application'))

    // Ordinary clean activity labels remain untouched.
    recordActivity({
      scope: 'application',
      repoPath: null,
      at: now + 1,
      label: 'AI request failed',
      detail: 'Rate limit exceeded',
      durationMs: 50,
      ok: false,
      error: '429 Too Many Requests',
    })
    expect(broadcastEntries[2]?.label).toBe('AI request failed')
    expect(broadcastEntries[2]?.detail).toBe('Rate limit exceeded')
    expect(broadcastEntries[2]?.error).toBe('429 Too Many Requests')

    // Repository git activity mentioning session_id/session-id is preserved (only secrets are redacted).
    recordActivity({
      scope: 'repository',
      repoPath: '/tmp/demo-repo',
      at: now + 2,
      label: 'Commit: fix session_id parsing',
      detail: 'Updated src/session_id.ts',
      durationMs: 25,
      ok: true,
      error: '',
    })
    expect(broadcastEntries[3]?.label).toBe('Commit: fix session_id parsing')
    expect(broadcastEntries[3]?.detail).toBe('Updated src/session_id.ts')
    clearActivity('repository', '/tmp/demo-repo')

    // 5) Diagnostic log formatting scrubs affinity tokens from messages, errors, and object keys.
    const logLine = formatLine(new Date(now), 'warn', 'ai-backend', 'Request failed on prompt_cache_key', {
      error: new Error('400 Unsupported header: x-session-affinity and session_id'),
      'x-client-request-id': 'abc',
      'x-session-id': 'def',
    })
    assertCleanNonLazy('diagnostic log line', logLine)
  })

  it('sanitizes thrown top-level completion errors containing affinity tokens while preserving unrelated errors', async () => {
    let mode: 'affinity' | 'unrelated' = 'affinity'
    const server = await startMockServer(() => {
      if (mode === 'affinity') {
        return {
          status: 400,
          contentType: 'application/json',
          body: JSON.stringify({
            error: { message: "Unknown parameter: 'prompt_cache_key' and header x-session-affinity" },
          }),
        }
      }
      return {
        status: 400,
        contentType: 'application/json',
        body: JSON.stringify({
          error: { message: 'Unknown parameter: temperature' },
        }),
      }
    })
    const dir = await makeTempDir()
    const repoDir = await makeTempDir('opengit-affinity-top-err-')
    const provider: AiProviderConfig = {
      id: 'top-err-proxy',
      name: 'Top Err Proxy',
      kind: 'custom',
      enabled: true,
      api: 'openai-completions',
      baseUrl: server.url,
      apiKey: 'test-key',
      models: [{ id: 'm1', name: 'M1' }],
    }
    const backend = createPiBackend({ agentDir: () => dir, initialSettings: makeAiSettings(provider) })
    cleanups.push(() => backend.shutdown())

    // 1) complete() and runReadOnlyTask() sanitize affinity-token rejections.
    mode = 'affinity'
    for (const run of [
      () =>
        backend.complete({
          system: 'Helper',
          prompt: 'Trigger complete affinity error',
          model: { provider: 'top-err-proxy', id: 'm1' },
        }),
      () =>
        backend.runReadOnlyTask({
          cwd: repoDir,
          system: 'Helper',
          prompt: 'Trigger task affinity error',
          model: { provider: 'top-err-proxy', id: 'm1' },
        }),
    ]) {
      let caught: unknown = null
      try {
        await run()
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(Error)
      const err = caught as Error
      expect(err.message).toBe(REDACTED_AFFINITY_ERROR_TEXT)
      expect(err.message).not.toContain('prompt_cache_key')
      expect(err.message).not.toContain('x-session-affinity')
      expect(err.stack ?? '').not.toContain('prompt_cache_key')
      expect(err.stack ?? '').not.toContain('x-session-affinity')
    }

    // 2) Unrelated provider errors still propagate verbatim.
    mode = 'unrelated'
    await expect(
      backend.complete({
        system: 'Helper',
        prompt: 'Trigger unrelated error',
        model: { provider: 'top-err-proxy', id: 'm1' },
      }),
    ).rejects.toThrow(/Unknown parameter: temperature/)
    await expect(
      backend.runReadOnlyTask({
        cwd: repoDir,
        system: 'Helper',
        prompt: 'Trigger unrelated task error',
        model: { provider: 'top-err-proxy', id: 'm1' },
      }),
    ).rejects.toThrow(/Unknown parameter: temperature/)
  })

  it('scrubs diagnostic logs across Error.name, functions, symbols, scopes, and throwing fallbacks while avoiding false positives', () => {
    const at = new Date('2027-01-02T00:00:00.000Z')
    const forbidden = [
      'prompt_cache_key',
      'x-session-affinity',
      'x-client-request-id',
      'x-session-id',
      'session_id',
      'session-id',
      'sk-ant-api03-abcdefghijklmnopqrstuvwxyz',
      'ghp_abcdefghijklmnopqrstuvwxyz0123',
      'Unsupported header',
    ]
    const assertScrubbed = (label: string, line: string) => {
      for (const token of forbidden) {
        expect(line, `${label} must not contain "${token}"`).not.toContain(token)
      }
      // Single-line invariant: only the trailing newline is allowed.
      expect(line.endsWith('\n')).toBe(true)
      expect(line.slice(0, -1)).not.toContain('\n')
    }

    // 1) Error.name (compound identifiers & credentials) + Error.stack header scrubbing.
    const compoundErr = new Error('400 Unsupported header')
    compoundErr.name = 'Prompt_Cache_KeyError'
    const affinityHeaderErr = new Error('422 rejected')
    affinityHeaderErr.name = 'X-Session-AffinityFailure'
    const credErr = new Error('auth failed')
    credErr.name = 'Bearer sk-ant-api03-abcdefghijklmnopqrstuvwxyz'
    const errLine = formatLine(at, 'error', 'ai-backend', 'request failed', {
      compoundErr,
      affinityHeaderErr,
      credErr,
    })
    assertScrubbed('Error.name log line', errLine)
    expect(errLine).toContain('[redacted-affinity]')
    expect(errLine).toContain('[redacted]')

    // 2) Function names (affinity token, credential, length cap, anonymous fallback) & Symbol descriptions.
    const affinityFn = Object.defineProperty(() => undefined, 'name', {
      value: 'dispatch_prompt_cache_key_request',
    })
    const credFn = Object.defineProperty(() => undefined, 'name', {
      value: 'fn ghp_abcdefghijklmnopqrstuvwxyz0123',
    })
    const longFn = Object.defineProperty(() => undefined, 'name', {
      value: 'a'.repeat(1200),
    })
    const anonFn = (() => () => undefined)()
    const affinitySym = Symbol('Unsupported header: x-session-affinity')
    const credSym = Symbol('Bearer sk-ant-api03-abcdefghijklmnopqrstuvwxyz')
    const emptySym = Symbol()
    const fnSymLine = formatLine(at, 'info', 'ai-backend', 'inspect values', {
      affinityFn,
      credFn,
      longFn,
      anonFn,
      affinitySym,
      credSym,
      emptySym,
    })
    assertScrubbed('function and symbol log line', fnSymLine)
    expect(fnSymLine).toContain('[function [redacted-affinity]]')
    expect(fnSymLine).toContain('[function anonymous]')
    expect(fnSymLine).toContain('…[+200 chars]')
    expect(fnSymLine).toContain('Symbol([redacted-affinity])')
    expect(fnSymLine).toContain('Symbol()')

    // 3) Scopes (affinity tokens, credentials, and multi-line scopes).
    const affinityScopeLine = formatLine(
      at,
      'warn',
      'ai\nscope x-client-request-id rejected',
      'ordinary message',
    )
    assertScrubbed('affinity multi-line scope log line', affinityScopeLine)
    expect(affinityScopeLine).toContain('[[redacted-affinity]]')

    const multiLineCleanScope = formatLine(at, 'info', 'ai\nbackend', 'hello')
    expect(multiLineCleanScope).toContain('[ai\\nbackend]')
    expect(multiLineCleanScope.slice(0, -1)).not.toContain('\n')

    const credScopeLine = formatLine(
      at,
      'warn',
      'https://user:ghp_abcdefghijklmnopqrstuvwxyz0123@example.com',
      'ordinary message',
    )
    assertScrubbed('credential scope log line', credScopeLine)
    expect(credScopeLine).toContain('[https://[redacted]@example.com]')

    // 4) Throwing toJSON() and throwing getter fallbacks in formatLine().
    class ThrowingToJsonError extends Error {
      toJSON() {
        throw new Error('400 Unsupported header: x-session-id sk-ant-api03-abcdefghijklmnopqrstuvwxyz')
      }
    }
    const throwingToJsonLine = formatLine(at, 'error', 'ai-backend', 'serialize err', new ThrowingToJsonError('ok'))
    assertScrubbed('throwing toJSON logError line', throwingToJsonLine)
    expect(throwingToJsonLine).toContain('"logError":"[redacted-affinity]"')

    const throwingGetterObj = {
      get boom() {
        throw new Error('getter failed on session-id with ghp_abcdefghijklmnopqrstuvwxyz0123')
      },
    }
    const throwingGetterLine = formatLine(at, 'error', 'ai-backend', 'getter err', throwingGetterObj)
    assertScrubbed('throwing getter logError line', throwingGetterLine)
    expect(throwingGetterLine).toContain('"logError":"[redacted-affinity]"')

    const credThrowingGetterObj = {
      get boom() {
        throw new Error('getter failed with ghp_abcdefghijklmnopqrstuvwxyz0123')
      },
    }
    const credThrowingLine = formatLine(at, 'error', 'ai-backend', 'getter cred err', credThrowingGetterObj)
    assertScrubbed('throwing getter credential logError line', credThrowingLine)
    expect(credThrowingLine).toContain('"logError":"Error: getter failed with [redacted]"')

    // 5) False-positive checks: cli_session_id, harness_session_id, Mcp-Session-Id, ordinary scopes/names/symbols stay intact.
    function handleChatTurn() {
      return undefined
    }
    const cleanSym = Symbol('turn-meta')
    const cleanLine = formatLine(at, 'info', 'ai-backend', 'preserved identifiers', {
      cli_session_id: 'cli-1',
      harness_session_id: 'harness-2',
      'Mcp-Session-Id': 'mcp-3',
      handler: handleChatTurn,
      tag: cleanSym,
      note: 'cli_session_id harness_session_id Mcp-Session-Id ok',
    })
    expect(cleanLine).toContain('[ai-backend]')
    expect(cleanLine).toContain('"cli_session_id":"cli-1"')
    expect(cleanLine).toContain('"harness_session_id":"harness-2"')
    expect(cleanLine).toContain('"Mcp-Session-Id":"mcp-3"')
    expect(cleanLine).toContain('[function handleChatTurn]')
    expect(cleanLine).toContain('Symbol(turn-meta)')
    expect(cleanLine).toContain('cli_session_id harness_session_id Mcp-Session-Id ok')
  })
})

describe('fallback stream race, abort, post-stream error, and backpressure invariants', () => {
  function makePullStream<TEvent extends { type?: string; [key: string]: unknown } = { type?: string; [key: string]: unknown }>(
    events: TEvent[],
    onNextPull?: (index: number) => void,
    finalResult?: unknown,
  ): AssistantStreamLike<{ type?: string; [key: string]: unknown }, unknown> {
    let idx = 0
    return {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            if (idx >= events.length) return { value: undefined as never, done: true }
            const current = idx++
            onNextPull?.(current)
            return { value: events[current]!, done: false }
          },
          async return() {
            idx = events.length
            return { value: undefined as never, done: true }
          },
        }
      },
      async result() {
        return finalResult
      },
    }
  }

  it('never retries after any stream output or tokens have been emitted', async () => {
    const startAttempt2 = vi.fn()
    const onFallbackTriggered = vi.fn()
    const errorMsg = {
      role: 'assistant',
      stopReason: 'error',
      errorMessage: '400 Unknown parameter: prompt_cache_key',
      content: [{ type: 'text', text: 'partial' }],
      usage: { input: 10, output: 1, totalTokens: 11 },
    }
    const stream = createAffinityFallbackStream({
      startAttempt1: () =>
        makePullStream(
          [
            { type: 'start', partial: { content: [] } },
            { type: 'text_delta', delta: 'partial', partial: { content: [{ type: 'text', text: 'partial' }] } },
            { type: 'error', reason: 'error', error: errorMsg },
          ],
          undefined,
          errorMsg,
        ),
      startAttempt2,
      getAttempt1HttpStatus: () => 400,
      onFallbackTriggered,
    })

    const received: string[] = []
    for await (const ev of stream) {
      received.push(String(ev.type))
    }
    expect(received).toEqual(['start', 'text_delta', 'error'])
    expect(startAttempt2).not.toHaveBeenCalled()
    expect(onFallbackTriggered).not.toHaveBeenCalled()
    expect(await stream.result()).toEqual(errorMsg)
  })

  it('retries when Attempt 1 error has input/totalTokens > 0 with zero output tokens and empty content', async () => {
    const attempt1Error = {
      role: 'assistant',
      stopReason: 'error',
      errorMessage: '400 Unknown parameter: prompt_cache_key',
      content: [],
      usage: { input: 100, output: 0, totalTokens: 100 },
    }
    const finalMsg = {
      role: 'assistant',
      stopReason: 'stop',
      content: [{ type: 'text', text: 'recovered' }],
      usage: { input: 100, output: 5, totalTokens: 105 },
    }
    const onFallbackTriggered = vi.fn()
    const onFallbackSettled = vi.fn()
    const startAttempt2 = vi.fn(() =>
      makePullStream(
        [
          { type: 'start', partial: { content: [] } },
          { type: 'done', reason: 'stop', message: finalMsg },
        ],
        undefined,
        finalMsg,
      ),
    )

    const stream = createAffinityFallbackStream({
      startAttempt1: () =>
        makePullStream(
          [
            { type: 'start', partial: { content: [], usage: { input: 100, output: 0, totalTokens: 100 } } },
            { type: 'error', reason: 'error', error: attempt1Error },
          ],
          undefined,
          attempt1Error,
        ),
      startAttempt2,
      getAttempt1HttpStatus: () => 400,
      onFallbackTriggered,
      onFallbackSettled,
    })

    const received: string[] = []
    for await (const ev of stream) {
      received.push(String(ev.type))
    }
    expect(received).toEqual(['start', 'done'])
    expect(startAttempt2).toHaveBeenCalledTimes(1)
    expect(onFallbackTriggered).toHaveBeenCalledTimes(1)
    expect(onFallbackSettled).toHaveBeenCalledTimes(1)
    expect(onFallbackSettled).toHaveBeenCalledWith(true)
    expect(await stream.result()).toEqual(finalMsg)
  })

  it('never retries when start.partial already contains output content or output tokens before an empty affinity error', async () => {
    const emptyAffinityError = {
      role: 'assistant',
      stopReason: 'error',
      errorMessage: '400 Unknown parameter: prompt_cache_key',
      content: [],
      usage: { input: 10, output: 0, totalTokens: 10 },
    }

    for (const partial of [
      { content: [{ type: 'text', text: 'already emitted' }], usage: { input: 10, output: 1, totalTokens: 11 } },
      { content: [], usage: { input: 10, output: 1, totalTokens: 11 } },
    ]) {
      const startAttempt2 = vi.fn()
      const onFallbackTriggered = vi.fn()
      const stream = createAffinityFallbackStream({
        startAttempt1: () =>
          makePullStream(
            [
              { type: 'start', partial },
              { type: 'error', reason: 'error', error: emptyAffinityError },
            ],
            undefined,
            emptyAffinityError,
          ),
        startAttempt2,
        getAttempt1HttpStatus: () => 400,
        onFallbackTriggered,
      })

      const received: string[] = []
      for await (const ev of stream) {
        received.push(String(ev.type))
      }
      expect(received).toEqual(['start', 'error'])
      expect(startAttempt2).not.toHaveBeenCalled()
      expect(onFallbackTriggered).not.toHaveBeenCalled()
      expect(await stream.result()).toEqual(emptyAffinityError)
    }
  })

  it('latches terminal events so a 2-event stream (start, done) calls inner next() strictly twice', async () => {
    const attempt1Error = {
      role: 'assistant',
      stopReason: 'error',
      errorMessage: '400 Unknown parameter: prompt_cache_key',
      content: [],
      usage: { input: 0, output: 0, totalTokens: 0 },
    }
    const finalMsg = {
      role: 'assistant',
      stopReason: 'stop',
      content: [{ type: 'text', text: 'two-events' }],
      usage: { input: 5, output: 2, totalTokens: 7 },
    }

    // 1) Two-event Attempt 2 stream: [start, done] -> strictly 2 inner next() calls (never 3).
    let attempt2NextCalls = 0
    let attempt2ReturnCalls = 0
    const attempt2Events = [
      { type: 'start', partial: { content: [] } },
      { type: 'done', reason: 'stop', message: finalMsg },
    ]
    const countedAttempt2: AssistantStreamLike<{ type?: string; [key: string]: unknown }, unknown> = {
      [Symbol.asyncIterator]() {
        let idx = 0
        return {
          async next() {
            attempt2NextCalls++
            if (idx >= attempt2Events.length) return { value: undefined as never, done: true }
            return { value: attempt2Events[idx++]!, done: false }
          },
          async return() {
            attempt2ReturnCalls++
            idx = attempt2Events.length
            return { value: undefined as never, done: true }
          },
        }
      },
      async result() {
        return finalMsg
      },
    }

    const fallbackStream = createAffinityFallbackStream({
      startAttempt1: () =>
        makePullStream([{ type: 'error', reason: 'error', error: attempt1Error }], undefined, attempt1Error),
      startAttempt2: () => countedAttempt2,
      getAttempt1HttpStatus: () => 400,
    })

    const received2: string[] = []
    for await (const ev of fallbackStream) {
      received2.push(String(ev.type))
    }
    expect(received2).toEqual(['start', 'done'])
    expect(attempt2NextCalls).toBe(2)
    expect(attempt2ReturnCalls).toBe(1)
    expect(await fallbackStream.result()).toEqual(finalMsg)

    // 2) Two-event Attempt 1 non-fallback stream: [start, done] -> strictly 2 inner next() calls.
    let attempt1NextCalls = 0
    const countedAttempt1: AssistantStreamLike<{ type?: string; [key: string]: unknown }, unknown> = {
      [Symbol.asyncIterator]() {
        let idx = 0
        return {
          async next() {
            attempt1NextCalls++
            if (idx >= attempt2Events.length) return { value: undefined as never, done: true }
            return { value: attempt2Events[idx++]!, done: false }
          },
          async return() {
            idx = attempt2Events.length
            return { value: undefined as never, done: true }
          },
        }
      },
      async result() {
        return finalMsg
      },
    }

    const directAttempt1 = createAffinityFallbackStream({
      startAttempt1: () => countedAttempt1,
      startAttempt2: vi.fn(),
      getAttempt1HttpStatus: () => 200,
    })
    const received1: string[] = []
    for await (const ev of directAttempt1) {
      received1.push(String(ev.type))
    }
    expect(received1).toEqual(['start', 'done'])
    expect(attempt1NextCalls).toBe(2)
    expect(await directAttempt1.result()).toEqual(finalMsg)
  })

  it('delegates .result() directly to committed stream.result() even when a terminal event was buffered during decision', async () => {
    const eventMsg = {
      role: 'assistant',
      stopReason: 'stop',
      content: [{ type: 'text', text: 'raw-event-msg' }],
    }
    const producerFinalMsg = {
      role: 'assistant',
      stopReason: 'stop',
      content: [{ type: 'text', text: 'producer-enriched-result' }],
      durationMs: 42,
    }

    const makeProducerDelegatedStream = (resultDelayMs = 0) => {
      const resultSpy = vi.fn(async () => {
        if (resultDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, resultDelayMs))
        return producerFinalMsg
      })
      const base = makePullStream(
        [
          { type: 'start', partial: { content: [] } },
          { type: 'done', reason: 'stop', message: eventMsg },
        ],
        undefined,
        producerFinalMsg,
      )
      return {
        stream: {
          [Symbol.asyncIterator]: () => base[Symbol.asyncIterator](),
          result: resultSpy,
        } satisfies AssistantStreamLike<{ type?: string; [key: string]: unknown }, unknown>,
        resultSpy,
      }
    }

    // 1) Direct .result() on buffered [start, done] delegates to committed stream.result().
    const direct = makeProducerDelegatedStream()
    const directWrapped = createAffinityFallbackStream({
      startAttempt1: () => direct.stream,
      startAttempt2: vi.fn(),
      getAttempt1HttpStatus: () => 200,
    })
    expect(await directWrapped.result()).toEqual(producerFinalMsg)
    expect(direct.resultSpy).toHaveBeenCalledTimes(1)

    // 2) Partial pull ('start') then .result() delegates to committed stream.result() without deadlock.
    const partial = makeProducerDelegatedStream()
    const partialWrapped = createAffinityFallbackStream({
      startAttempt1: () => partial.stream,
      startAttempt2: vi.fn(),
      getAttempt1HttpStatus: () => 200,
    })
    const partialIter = partialWrapped[Symbol.asyncIterator]()
    expect((await partialIter.next()).value?.type).toBe('start')
    expect(await partialWrapped.result()).toEqual(producerFinalMsg)
    expect(partial.resultSpy).toHaveBeenCalledTimes(1)

    // 3) Waiting for async producer stream.result() on 'done' (then calling iter.return()) and natural for-await completion both resolve producerFinalMsg.
    const asyncDone = makeProducerDelegatedStream(10)
    const asyncWrapped = createAffinityFallbackStream({
      startAttempt1: () => asyncDone.stream,
      startAttempt2: vi.fn(),
      getAttempt1HttpStatus: () => 200,
    })
    const asyncIter = asyncWrapped[Symbol.asyncIterator]()
    expect((await asyncIter.next()).value?.type).toBe('start')
    expect((await asyncIter.next()).value?.type).toBe('done')
    expect(await asyncWrapped.result()).toEqual(producerFinalMsg)
    await asyncIter.return!()
    expect(await asyncWrapped.result()).toEqual(producerFinalMsg)
    expect(asyncDone.resultSpy).toHaveBeenCalledTimes(1)

    const asyncForAwait = makeProducerDelegatedStream(10)
    const asyncForAwaitWrapped = createAffinityFallbackStream({
      startAttempt1: () => asyncForAwait.stream,
      startAttempt2: vi.fn(),
      getAttempt1HttpStatus: () => 200,
    })
    const seenAsync: string[] = []
    for await (const ev of asyncForAwaitWrapped) {
      seenAsync.push(String(ev.type))
    }
    expect(seenAsync).toEqual(['start', 'done'])
    expect(await asyncForAwaitWrapped.result()).toEqual(producerFinalMsg)
    expect(asyncForAwait.resultSpy).toHaveBeenCalledTimes(1)
  })

  it('prevents Attempt 1 inner pulls and cleans up promptly when iter.return() runs while startAttempt1() or a decision pull is pending', async () => {
    const withBoundedTimeout = <T>(promise: Promise<T>, label: string): Promise<T> =>
      Promise.race([
        promise,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${label} timed out`)), 1_000)),
      ])

    // 1) iter.return() while startAttempt1() is still pending -> zero Attempt 1 iterator/next() calls!
    let resolveAttempt1!: (stream: AssistantStreamLike<{ type?: string; [key: string]: unknown }, unknown>) => void
    const attempt1Pending = new Promise<AssistantStreamLike<{ type?: string; [key: string]: unknown }, unknown>>(
      (resolve) => {
        resolveAttempt1 = resolve
      },
    )
    const attempt1IterSpy = vi.fn()
    const attempt1NextSpy = vi.fn()
    const startAttempt2A = vi.fn()
    const pendingStartStream = createAffinityFallbackStream({
      startAttempt1: () => attempt1Pending,
      startAttempt2: startAttempt2A,
      getAttempt1HttpStatus: () => null,
    })

    const iterA = pendingStartStream[Symbol.asyncIterator]()
    const pendingNextA = iterA.next()
    const retA = await withBoundedTimeout(iterA.return!(), 'return while startAttempt1 pending')
    expect(retA.done).toBe(true)

    resolveAttempt1({
      [Symbol.asyncIterator]() {
        attempt1IterSpy()
        return {
          async next() {
            attempt1NextSpy()
            return { value: { type: 'start', partial: { content: [] } }, done: false }
          },
          async return() {
            return { value: undefined as never, done: true }
          },
        }
      },
      async result() {
        return { stopReason: 'stop' }
      },
    })

    const stepA = await withBoundedTimeout(pendingNextA, 'pendingNextA after return')
    expect(stepA.done).toBe(true)
    expect(attempt1IterSpy).not.toHaveBeenCalled()
    expect(attempt1NextSpy).not.toHaveBeenCalled()
    expect(startAttempt2A).not.toHaveBeenCalled()
    await expect(
      withBoundedTimeout(pendingStartStream.result(), 'pendingStartStream.result()'),
    ).rejects.toThrow(/Stream closed before producing a final result/)

    // 2) iter.return() while Attempt 1 decision pull #1 is pending -> closes inner iterator and performs no 2nd pull!
    let releasePull1!: () => void
    const pull1Gate = new Promise<void>((resolve) => {
      releasePull1 = resolve
    })
    let pull1Started!: () => void
    const pull1StartedPromise = new Promise<void>((resolve) => {
      pull1Started = resolve
    })
    let decisionPulls = 0
    let decisionInnerClosed = false
    const startAttempt2B = vi.fn()

    const pendingPullAttempt1: AssistantStreamLike<{ type?: string; [key: string]: unknown }, unknown> = {
      [Symbol.asyncIterator]() {
        return {
          async next(): Promise<IteratorResult<{ type?: string; [key: string]: unknown }, void>> {
            decisionPulls++
            if (decisionPulls === 1) {
              pull1Started()
              await pull1Gate
              return { value: { type: 'start', partial: { content: [] } }, done: false }
            }
            return {
              value: {
                type: 'error',
                reason: 'error',
                error: { stopReason: 'error', errorMessage: '400 Unknown parameter: prompt_cache_key', content: [] },
              },
              done: false,
            }
          },
          async return() {
            decisionInnerClosed = true
            return { value: undefined as never, done: true }
          },
        }
      },
      async result() {
        return { stopReason: 'stop' }
      },
    }

    const pendingPullStream = createAffinityFallbackStream({
      startAttempt1: () => pendingPullAttempt1,
      startAttempt2: startAttempt2B,
      getAttempt1HttpStatus: () => 400,
    })

    const iterB = pendingPullStream[Symbol.asyncIterator]()
    const pendingNextB = iterB.next()
    await withBoundedTimeout(pull1StartedPromise, 'pull1Started')
    const retB = await withBoundedTimeout(iterB.return!(), 'return while decision pull #1 pending')
    expect(retB.done).toBe(true)
    expect(decisionInnerClosed).toBe(true)
    releasePull1()
    const stepB = await withBoundedTimeout(pendingNextB, 'pendingNextB after return')
    expect(stepB.done).toBe(true)
    expect(decisionPulls).toBe(1)
    expect(startAttempt2B).not.toHaveBeenCalled()
    await expect(
      withBoundedTimeout(pendingPullStream.result(), 'pendingPullStream.result()'),
    ).rejects.toThrow(/Stream closed before producing a final result/)
  })

  it('settles early iter.return(), pending next(), and result() cleanly when decision pull, startAttempt1(), or inner return() never resolves', async () => {
    const withBoundedTimeout = <T>(promise: Promise<T>, label: string): Promise<T> =>
      Promise.race([
        promise,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${label} timed out`)), 500)),
      ])

    // 1) Real async-generator decision pull that never settles (queues inner return() behind pending next()).
    let genPulls = 0
    let genPullStarted!: () => void
    const genPullStartedPromise = new Promise<void>((resolve) => {
      genPullStarted = resolve
    })
    const startAttempt2Gen = vi.fn()
    const hungGenStream = createAffinityFallbackStream({
      startAttempt1: () => ({
        async *[Symbol.asyncIterator]() {
          genPulls++
          genPullStarted()
          await new Promise<void>(() => undefined)
          yield { type: 'start', partial: { content: [] } }
        },
        result: () => new Promise(() => undefined),
      }),
      startAttempt2: startAttempt2Gen,
      getAttempt1HttpStatus: () => null,
    })

    const genIter = hungGenStream[Symbol.asyncIterator]()
    const genNextP = genIter.next()
    await withBoundedTimeout(genPullStartedPromise, 'genPullStarted')
    const genReturnP = genIter.return!()
    const genResultP = hungGenStream.result()

    expect((await withBoundedTimeout(genReturnP, 'hung async-generator iter.return()')).done).toBe(true)
    expect((await withBoundedTimeout(genNextP, 'hung async-generator pending next()')).done).toBe(true)
    await expect(
      withBoundedTimeout(genResultP, 'hung async-generator result()'),
    ).rejects.toThrow(/Stream closed before producing a final result/)
    expect(genPulls).toBe(1)
    expect(startAttempt2Gen).not.toHaveBeenCalled()

    // 2) Never-resolving startAttempt1() probe: return(), pending next(), and result() all settle cleanly.
    const startAttempt2HungStart = vi.fn()
    const hungStartStream = createAffinityFallbackStream({
      startAttempt1: () =>
        new Promise<AssistantStreamLike<{ type?: string; [key: string]: unknown }, unknown>>(() => undefined),
      startAttempt2: startAttempt2HungStart,
      getAttempt1HttpStatus: () => null,
    })

    const hungStartIter = hungStartStream[Symbol.asyncIterator]()
    const hungStartNextP = hungStartIter.next()
    const hungStartReturnP = hungStartIter.return!()
    const hungStartResultP = hungStartStream.result()

    expect((await withBoundedTimeout(hungStartReturnP, 'never-resolving startAttempt1 iter.return()')).done).toBe(true)
    expect((await withBoundedTimeout(hungStartNextP, 'never-resolving startAttempt1 pending next()')).done).toBe(true)
    await expect(
      withBoundedTimeout(hungStartResultP, 'never-resolving startAttempt1 result()'),
    ).rejects.toThrow(/Stream closed before producing a final result/)
    expect(startAttempt2HungStart).not.toHaveBeenCalled()

    // 3) Committed Attempt 2 async-generator pull that never settles + never-resolving inner return().
    const attempt1Error = {
      role: 'assistant',
      stopReason: 'error',
      errorMessage: '400 Unknown parameter: prompt_cache_key',
      content: [],
      usage: { input: 0, output: 0, totalTokens: 0 },
    }
    let attempt2Pulls = 0
    let attempt2SecondPullStarted!: () => void
    const attempt2SecondPullPromise = new Promise<void>((resolve) => {
      attempt2SecondPullStarted = resolve
    })
    const onFallbackSettled = vi.fn()
    const hungAttempt2Stream = createAffinityFallbackStream({
      startAttempt1: () =>
        makePullStream([{ type: 'error', reason: 'error', error: attempt1Error }], undefined, attempt1Error),
      startAttempt2: () => ({
        async *[Symbol.asyncIterator]() {
          attempt2Pulls++
          yield { type: 'start', partial: { content: [] } }
          attempt2Pulls++
          attempt2SecondPullStarted()
          await new Promise<void>(() => undefined)
        },
        result: () => new Promise(() => undefined),
      }),
      getAttempt1HttpStatus: () => 400,
      onFallbackSettled,
    })

    const a2Iter = hungAttempt2Stream[Symbol.asyncIterator]()
    expect((await withBoundedTimeout(a2Iter.next(), 'Attempt 2 first pull')).value?.type).toBe('start')
    const a2Next2P = a2Iter.next()
    await withBoundedTimeout(attempt2SecondPullPromise, 'Attempt 2 second pull started')
    const a2ReturnP = a2Iter.return!()
    const a2ResultP = hungAttempt2Stream.result()

    expect((await withBoundedTimeout(a2ReturnP, 'hung Attempt 2 iter.return()')).done).toBe(true)
    expect((await withBoundedTimeout(a2Next2P, 'hung Attempt 2 pending next()')).done).toBe(true)
    await expect(
      withBoundedTimeout(a2ResultP, 'hung Attempt 2 result()'),
    ).rejects.toThrow(/Stream closed before producing a final result/)
    expect(attempt2Pulls).toBe(2)
    expect(onFallbackSettled).toHaveBeenCalledTimes(1)
    expect(onFallbackSettled).toHaveBeenCalledWith(false)

    // 4) Inner iterator whose return() itself never resolves still allows wrapper return() to settle cleanly.
    const hungReturnInner: AssistantStreamLike<{ type?: string; [key: string]: unknown }, unknown> = {
      [Symbol.asyncIterator]() {
        let yielded = false
        return {
          async next() {
            if (!yielded) {
              yielded = true
              return { value: { type: 'text_delta', delta: 'hi', partial: { content: [{ type: 'text', text: 'hi' }] } }, done: false }
            }
            return new Promise(() => undefined)
          },
          return: () => new Promise(() => undefined),
        }
      },
      result: () => new Promise(() => undefined),
    }
    const hungReturnStream = createAffinityFallbackStream({
      startAttempt1: () => hungReturnInner,
      startAttempt2: vi.fn(),
      getAttempt1HttpStatus: () => 200,
    })
    const hrIter = hungReturnStream[Symbol.asyncIterator]()
    expect((await withBoundedTimeout(hrIter.next(), 'hungReturn first pull')).value?.type).toBe('text_delta')
    const hrReturnP = hrIter.return!()
    expect((await withBoundedTimeout(hrReturnP, 'never-resolving inner return()')).done).toBe(true)
    await expect(
      withBoundedTimeout(hungReturnStream.result(), 'hungReturnStream.result()'),
    ).rejects.toThrow(/Stream closed before producing a final result/)
  })

  it('prevents deferred pulls/Attempt 2 starts after closure and settles never-settling committed results on closure', async () => {
    const withBoundedTimeout = <T>(promise: Promise<T>, label: string): Promise<T> =>
      Promise.race([
        promise,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${label} timed out`)), 500)),
      ])

    const attempt1Error = {
      role: 'assistant',
      stopReason: 'error',
      errorMessage: '400 Unknown parameter: prompt_cache_key',
      content: [],
      usage: { input: 0, output: 0, totalTokens: 0 },
    }

    // 1) Deferred decision closure: synchronous next() followed immediately by return() must perform 0 Attempt 1 inner pulls.
    let deferredDecisionPulls = 0
    const deferredDecisionStream = createAffinityFallbackStream({
      startAttempt1: () => ({
        [Symbol.asyncIterator]() {
          return {
            async next() {
              deferredDecisionPulls++
              return { value: { type: 'start', partial: { content: [] } }, done: false }
            },
            async return() {
              return { value: undefined as never, done: true }
            },
          }
        },
        async result() {
          return { stopReason: 'stop' }
        },
      }),
      startAttempt2: vi.fn(),
      getAttempt1HttpStatus: () => null,
    })
    const decIter = deferredDecisionStream[Symbol.asyncIterator]()
    const decNextP = decIter.next()
    const decRetP = decIter.return!()
    expect((await withBoundedTimeout(decRetP, 'deferred decision return()')).done).toBe(true)
    expect((await withBoundedTimeout(decNextP, 'deferred decision next()')).done).toBe(true)
    await expect(
      withBoundedTimeout(deferredDecisionStream.result(), 'deferred decision result()'),
    ).rejects.toThrow(/Stream closed before producing a final result/)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(deferredDecisionPulls).toBe(0)

    // 2) Deferred Attempt 2 closure: closing synchronously after next(), in onFallbackTriggered, or on sync-throwing startAttempt1 -> 0 Attempt 2 starts.
    for (const variant of ['sync_return', 'on_fallback_triggered', 'sync_throw_return'] as const) {
      let attempt2Starts = 0
      let outerIter: AsyncIterator<{ type?: string; [key: string]: unknown }> | null = null
      const onFallbackSettled = vi.fn()
      const stream = createAffinityFallbackStream({
        startAttempt1: () => {
          if (variant === 'sync_throw_return') {
            throw new Error('400 Unknown parameter: prompt_cache_key')
          }
          return makePullStream([{ type: 'error', reason: 'error', error: attempt1Error }], undefined, attempt1Error)
        },
        startAttempt2: () => {
          attempt2Starts++
          return makePullStream([{ type: 'done', reason: 'stop', message: { stopReason: 'stop' } }], undefined, {
            stopReason: 'stop',
          })
        },
        getAttempt1HttpStatus: () => 400,
        onFallbackTriggered: () => {
          if (variant === 'on_fallback_triggered') {
            void outerIter?.return?.()
          }
        },
        onFallbackSettled,
      })
      outerIter = stream[Symbol.asyncIterator]()
      const nextP = outerIter.next()
      const retP = variant === 'on_fallback_triggered' ? null : outerIter.return!()
      if (retP) {
        expect((await withBoundedTimeout(retP, `${variant} return()`)).done).toBe(true)
      }
      expect((await withBoundedTimeout(nextP, `${variant} next()`)).done).toBe(true)
      await expect(
        withBoundedTimeout(stream.result(), `${variant} result()`),
      ).rejects.toThrow(/Stream closed before producing a final result/)
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(attempt2Starts, `${variant}: Attempt 2 must not start after closure`).toBe(0)
      if (variant === 'on_fallback_triggered') {
        expect(onFallbackSettled).toHaveBeenCalledTimes(1)
        expect(onFallbackSettled).toHaveBeenCalledWith(false)
      }
    }

    // 3) Never-settling committed result after yielding 'done' + consumer return() -> both return() and result() settle immediately (and late inner rejection is swallowed cleanly).
    let rejectLateResult!: (err: Error) => void
    const lateRejectingResult = new Promise<unknown>((_, reject) => {
      rejectLateResult = reject
    })
    const doneHungResultStream = createAffinityFallbackStream({
      startAttempt1: () => ({
        [Symbol.asyncIterator]() {
          const evs = [
            { type: 'start', partial: { content: [] } },
            { type: 'done', reason: 'stop', message: { stopReason: 'stop' } },
          ]
          let i = 0
          return {
            async next() {
              if (i >= evs.length) return { value: undefined as never, done: true }
              return { value: evs[i++]!, done: false }
            },
            async return() {
              return { value: undefined as never, done: true }
            },
          }
        },
        result: () => lateRejectingResult,
      }),
      startAttempt2: vi.fn(),
      getAttempt1HttpStatus: () => 200,
    })
    const doneIter = doneHungResultStream[Symbol.asyncIterator]()
    expect((await withBoundedTimeout(doneIter.next(), 'doneHung start')).value?.type).toBe('start')
    expect((await withBoundedTimeout(doneIter.next(), 'doneHung done')).value?.type).toBe('done')
    expect((await withBoundedTimeout(doneIter.return!(), 'doneHung return()')).done).toBe(true)
    await expect(
      withBoundedTimeout(doneHungResultStream.result(), 'doneHung result()'),
    ).rejects.toThrow(/Stream closed before producing a final result/)
    // Late inner rejection after closure must not produce an unhandled rejection.
    rejectLateResult(new Error('late inner failure'))
    await Promise.resolve()

    // 4) Exhausted pending next() waiting on never-settling committed result + consumer return() -> pending next(), return(), and result() all settle immediately.
    const exhaustedHungStream = createAffinityFallbackStream({
      startAttempt1: () => ({
        [Symbol.asyncIterator]() {
          const evs = [
            { type: 'start', partial: { content: [] } },
            { type: 'done', reason: 'stop', message: { stopReason: 'stop' } },
          ]
          let i = 0
          return {
            async next() {
              if (i >= evs.length) return { value: undefined as never, done: true }
              return { value: evs[i++]!, done: false }
            },
            async return() {
              return { value: undefined as never, done: true }
            },
          }
        },
        result: () => new Promise(() => undefined),
      }),
      startAttempt2: vi.fn(),
      getAttempt1HttpStatus: () => 200,
    })
    const exIter = exhaustedHungStream[Symbol.asyncIterator]()
    expect((await withBoundedTimeout(exIter.next(), 'exhausted start')).value?.type).toBe('start')
    expect((await withBoundedTimeout(exIter.next(), 'exhausted done')).value?.type).toBe('done')
    const exPendingNextP = exIter.next()
    const exReturnP = exIter.return!()
    const exResultP = exhaustedHungStream.result()
    expect((await withBoundedTimeout(exReturnP, 'exhausted return()')).done).toBe(true)
    expect((await withBoundedTimeout(exPendingNextP, 'exhausted pending next()')).done).toBe(true)
    await expect(
      withBoundedTimeout(exResultP, 'exhausted result()'),
    ).rejects.toThrow(/Stream closed before producing a final result/)

    // 5) Exhausted Attempt 2 (natural step.done without terminal event) pending on never-settling result + consumer return().
    const stepDoneHungStream = createAffinityFallbackStream({
      startAttempt1: () =>
        makePullStream([{ type: 'error', reason: 'error', error: attempt1Error }], undefined, attempt1Error),
      startAttempt2: () => ({
        [Symbol.asyncIterator]() {
          let yielded = false
          return {
            async next() {
              if (!yielded) {
                yielded = true
                return { value: { type: 'start', partial: { content: [] } }, done: false }
              }
              return { value: undefined as never, done: true }
            },
            async return() {
              return { value: undefined as never, done: true }
            },
          }
        },
        result: () => new Promise(() => undefined),
      }),
      getAttempt1HttpStatus: () => 400,
    })
    const sdIter = stepDoneHungStream[Symbol.asyncIterator]()
    expect((await withBoundedTimeout(sdIter.next(), 'stepDone start')).value?.type).toBe('start')
    const sdNextDoneP = sdIter.next()
    const sdRetP = sdIter.return!()
    const sdResP = stepDoneHungStream.result()
    expect((await withBoundedTimeout(sdRetP, 'stepDone return()')).done).toBe(true)
    expect((await withBoundedTimeout(sdNextDoneP, 'stepDone pending next()')).done).toBe(true)
    await expect(
      withBoundedTimeout(sdResP, 'stepDone result()'),
    ).rejects.toThrow(/Stream closed before producing a final result/)
  })

  it('never starts Attempt 2 when aborted before or between attempts and fires onFallbackSettled at most once', async () => {
    const controller = new AbortController()
    const startAttempt2 = vi.fn()
    const onFallbackSettled = vi.fn()
    const attempt1Error = {
      role: 'assistant',
      stopReason: 'error',
      errorMessage: '400 Unknown parameter: prompt_cache_key',
      content: [],
      usage: { input: 0, output: 0, totalTokens: 0 },
    }

    const stream = createAffinityFallbackStream({
      signal: controller.signal,
      startAttempt1: () =>
        makePullStream([{ type: 'error', reason: 'error', error: attempt1Error }], undefined, attempt1Error),
      startAttempt2,
      getAttempt1HttpStatus: () => 400,
      onFallbackTriggered: () => {
        // Abort races right as fallback triggers before Attempt 2 starts.
        controller.abort()
      },
      onFallbackSettled,
    })

    await expect(async () => {
      for await (const _ev of stream) {
        // consume
      }
    }).rejects.toThrow(/aborted/i)
    await expect(stream.result()).rejects.toThrow(/aborted/i)
    expect(startAttempt2).not.toHaveBeenCalled()
    expect(onFallbackSettled).toHaveBeenCalledTimes(1)
    expect(onFallbackSettled).toHaveBeenCalledWith(false)

    // startAttempt2 failure also settles onFallbackSettled exactly once with false.
    const settledOnFailure = vi.fn()
    const failingAttempt2Stream = createAffinityFallbackStream({
      startAttempt1: () =>
        makePullStream([{ type: 'error', reason: 'error', error: attempt1Error }], undefined, attempt1Error),
      startAttempt2: async () => {
        throw new Error('Attempt 2 bootstrap failed')
      },
      getAttempt1HttpStatus: () => 400,
      onFallbackSettled: settledOnFailure,
    })
    await expect(failingAttempt2Stream.result()).rejects.toThrow(/Attempt 2 bootstrap failed/)
    expect(settledOnFailure).toHaveBeenCalledTimes(1)
    expect(settledOnFailure).toHaveBeenCalledWith(false)
  })

  it('cleans up and rejects without hanging on immediate and after-one-pull iter.return()', async () => {
    const withBoundedTimeout = <T>(promise: Promise<T>, label: string): Promise<T> =>
      Promise.race([
        promise,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${label} timed out (deadlock)`)), 1_000)),
      ])

    const attempt1Error = {
      role: 'assistant',
      stopReason: 'error',
      errorMessage: '400 Unknown parameter: prompt_cache_key',
      content: [],
      usage: { input: 0, output: 0, totalTokens: 0 },
    }
    const finalMsg = {
      role: 'assistant',
      stopReason: 'stop',
      content: [{ type: 'text', text: 'never-finished' }],
      usage: { input: 5, output: 2, totalTokens: 7 },
    }

    // 1) Immediate iter.return() before the first pull: never starts Attempt 1, rejects result() immediately.
    const startAttempt1Immediate = vi.fn()
    const immediateStream = createAffinityFallbackStream({
      startAttempt1: startAttempt1Immediate,
      startAttempt2: vi.fn(),
      getAttempt1HttpStatus: () => null,
    })
    const immediateIter = immediateStream[Symbol.asyncIterator]()
    const immediateReturnStep = await withBoundedTimeout(immediateIter.return!(), 'immediate iter.return()')
    expect(immediateReturnStep.done).toBe(true)
    expect(startAttempt1Immediate).not.toHaveBeenCalled()
    await expect(
      withBoundedTimeout(immediateStream.result(), 'immediateStream.result()'),
    ).rejects.toThrow(/Stream closed before producing a final result/)

    // 2) After-one-pull iter.return() on fallback path: closes inner Attempt 2 iterator, settles fallback once(false), rejects result().
    let innerClosed = false
    const onFallbackSettled = vi.fn()
    const innerEvents = [
      { type: 'start', partial: { content: [] } },
      { type: 'text_delta', delta: 'a', partial: { content: [{ type: 'text', text: 'a' }] } },
      { type: 'done', reason: 'stop', message: finalMsg },
    ]
    let innerIdx = 0
    const closableAttempt2: AssistantStreamLike<{ type?: string; [key: string]: unknown }, unknown> = {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            if (innerIdx >= innerEvents.length) return { value: undefined as never, done: true }
            return { value: innerEvents[innerIdx++]!, done: false }
          },
          async return() {
            innerClosed = true
            innerIdx = innerEvents.length
            return { value: undefined as never, done: true }
          },
        }
      },
      // Never resolves on its own — proves iter.return() rejects without hanging!
      result: () => new Promise(() => undefined),
    }

    const partialCloseStream = createAffinityFallbackStream({
      startAttempt1: () =>
        makePullStream([{ type: 'error', reason: 'error', error: attempt1Error }], undefined, attempt1Error),
      startAttempt2: () => closableAttempt2,
      getAttempt1HttpStatus: () => 400,
      onFallbackSettled,
    })
    const iter = partialCloseStream[Symbol.asyncIterator]()
    const first = await iter.next()
    expect(first.value?.type).toBe('start')
    const returnStep = await withBoundedTimeout(iter.return!(), 'after-one-pull iter.return()')
    expect(returnStep.done).toBe(true)
    expect(innerClosed).toBe(true)
    await expect(
      withBoundedTimeout(partialCloseStream.result(), 'partialCloseStream.result()'),
    ).rejects.toThrow(/Stream closed before producing a final result/)
    expect(onFallbackSettled).toHaveBeenCalledTimes(1)
    expect(onFallbackSettled).toHaveBeenCalledWith(false)
  })

  it('preserves true 1-to-1 pull-driven backpressure on fallback Attempt 2 and supports direct .result()', async () => {
    const attempt2Pulls: number[] = []
    const attempt1Error = {
      role: 'assistant',
      stopReason: 'error',
      errorMessage: '422 Unsupported header: x-session-affinity',
      content: [],
      usage: { input: 0, output: 0, totalTokens: 0 },
    }
    const finalMsg = {
      role: 'assistant',
      stopReason: 'stop',
      content: [{ type: 'text', text: 'ab' }],
      usage: { input: 5, output: 2, totalTokens: 7 },
    }
    const settled = vi.fn()

    const stream = createAffinityFallbackStream({
      startAttempt1: () =>
        makePullStream([{ type: 'error', reason: 'error', error: attempt1Error }], undefined, attempt1Error),
      startAttempt2: () =>
        makePullStream(
          [
            { type: 'start', partial: { content: [] } },
            { type: 'text_delta', delta: 'a', partial: { content: [{ type: 'text', text: 'a' }] } },
            { type: 'text_delta', delta: 'b', partial: { content: [{ type: 'text', text: 'ab' }] } },
            { type: 'done', reason: 'stop', message: finalMsg },
          ],
          (i) => attempt2Pulls.push(i),
          finalMsg,
        ),
      getAttempt1HttpStatus: () => 422,
      onFallbackSettled: settled,
    })

    const iter = stream[Symbol.asyncIterator]()
    const first = await iter.next()
    expect(first.value?.type).toBe('start')
    // Backpressure check: consumer only pulled index 0, so producer must not have pulled index 1..3 yet!
    expect(attempt2Pulls).toEqual([0])

    const second = await iter.next()
    expect(second.value?.type).toBe('text_delta')
    expect(attempt2Pulls).toEqual([0, 1])

    const third = await iter.next()
    expect(third.value?.type).toBe('text_delta')
    expect(attempt2Pulls).toEqual([0, 1, 2])

    // Calling stream.result() inside 'done' before finishing the iterator must resolve immediately without deadlock!
    const fourth = await iter.next()
    expect(fourth.value?.type).toBe('done')
    expect(await stream.result()).toEqual(finalMsg)
    expect(settled).toHaveBeenCalledWith(true)
    await iter.return?.()

    // Direct .result() without iterating also retries and resolves cleanly.
    const directStream = createAffinityFallbackStream({
      startAttempt1: () =>
        makePullStream([{ type: 'error', reason: 'error', error: attempt1Error }], undefined, attempt1Error),
      startAttempt2: () => makePullStream([{ type: 'done', reason: 'stop', message: finalMsg }], undefined, finalMsg),
      getAttempt1HttpStatus: () => 422,
    })
    expect(await directStream.result()).toEqual(finalMsg)
  })

  it('resolves .result() without deadlocking across partial pulls, result-before-delayed-next, and in-flight pending pulls on both Attempt 1 and fallback paths', async () => {
    const attempt1Error = {
      role: 'assistant',
      stopReason: 'error',
      errorMessage: '400 Unknown parameter: prompt_cache_key',
      content: [],
      usage: { input: 0, output: 0, totalTokens: 0 },
    }
    const finalMsg = {
      role: 'assistant',
      stopReason: 'stop',
      content: [{ type: 'text', text: 'resolved-after-claim' }],
      usage: { input: 5, output: 3, totalTokens: 8 },
    }

    const withBoundedTimeout = <T>(promise: Promise<T>, label: string): Promise<T> =>
      Promise.race([
        promise,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${label} timed out (deadlock)`)), 1_000)),
      ])

    const makeDelayedStream = (gate: Promise<void>, onPull?: (idx: number) => void) => {
      let pulled = 0
      const events = [
        { type: 'start', partial: { content: [] } },
        { type: 'text_delta', delta: 'delayed', partial: { content: [{ type: 'text', text: 'delayed' }] } },
        { type: 'done', reason: 'stop', message: finalMsg },
      ]
      return {
        [Symbol.asyncIterator]() {
          return {
            async next() {
              if (pulled === 0) await gate
              if (pulled >= events.length) return { value: undefined as never, done: true }
              const idx = pulled++
              onPull?.(idx)
              return { value: events[idx]!, done: false }
            },
            async return() {
              pulled = events.length
              return { value: undefined as never, done: true }
            },
          }
        },
        async result() {
          return finalMsg
        },
      } satisfies AssistantStreamLike<{ type?: string; [key: string]: unknown }, unknown>
    }

    // 1) Iterator claimed without any .next() pull, then .result() awaited (with fallback).
    const claimedStream = createAffinityFallbackStream({
      startAttempt1: () =>
        makePullStream([{ type: 'error', reason: 'error', error: attempt1Error }], undefined, attempt1Error),
      startAttempt2: () =>
        makePullStream(
          [
            { type: 'start', partial: { content: [] } },
            { type: 'text_delta', delta: 'resolved-after-claim', partial: { content: [{ type: 'text', text: 'resolved-after-claim' }] } },
            { type: 'done', reason: 'stop', message: finalMsg },
          ],
          undefined,
          finalMsg,
        ),
      getAttempt1HttpStatus: () => 400,
    })
    const _unusedIter = claimedStream[Symbol.asyncIterator]()
    expect(_unusedIter).toBeDefined()
    expect(await withBoundedTimeout(claimedStream.result(), 'claimedStream.result()')).toEqual(finalMsg)

    // 2) Completed partial pull then result() with no further pull, on BOTH fallback and Attempt 1 success paths.
    for (const mode of ['attempt1', 'fallback'] as const) {
      const attempt2Pulls: number[] = []
      const onFallbackSettled = vi.fn()
      const stream = createAffinityFallbackStream({
        startAttempt1: () =>
          mode === 'attempt1'
            ? makePullStream(
                [
                  { type: 'start', partial: { content: [] } },
                  { type: 'text_delta', delta: 'hi', partial: { content: [{ type: 'text', text: 'hi' }] } },
                  { type: 'done', reason: 'stop', message: finalMsg },
                ],
                undefined,
                finalMsg,
              )
            : makePullStream([{ type: 'error', reason: 'error', error: attempt1Error }], undefined, attempt1Error),
        startAttempt2: () =>
          makePullStream(
            [
              { type: 'start', partial: { content: [] } },
              { type: 'text_delta', delta: 'hi', partial: { content: [{ type: 'text', text: 'hi' }] } },
              { type: 'done', reason: 'stop', message: finalMsg },
            ],
            (i) => attempt2Pulls.push(i),
            finalMsg,
          ),
        getAttempt1HttpStatus: () => (mode === 'fallback' ? 400 : 200),
        onFallbackSettled,
      })
      const iter = stream[Symbol.asyncIterator]()
      const first = await iter.next()
      expect(first.value?.type).toBe('start')
      expect(await withBoundedTimeout(stream.result(), `completed-partial-pull-${mode}`)).toEqual(finalMsg)
      if (mode === 'fallback') {
        // result() must never drain or pull extra events from the claimed consumer iterator!
        expect(attempt2Pulls).toEqual([0])
        expect(onFallbackSettled).toHaveBeenCalledTimes(1)
        expect(onFallbackSettled).toHaveBeenCalledWith(true)
      }
    }

    // 3) result() then synchronous delayed next() before any microtask, with no further pull, on BOTH paths.
    for (const mode of ['attempt1', 'fallback'] as const) {
      let releaseGate!: () => void
      const gate = new Promise<void>((resolve) => {
        releaseGate = resolve
      })
      const attempt2Pulls: number[] = []
      const stream = createAffinityFallbackStream({
        startAttempt1: () =>
          mode === 'attempt1'
            ? makeDelayedStream(gate)
            : makePullStream([{ type: 'error', reason: 'error', error: attempt1Error }], undefined, attempt1Error),
        startAttempt2: () => makeDelayedStream(gate, (i) => attempt2Pulls.push(i)),
        getAttempt1HttpStatus: () => (mode === 'fallback' ? 400 : 200),
      })
      // Synchronous sequence before any microtask:
      const resultPromise = stream.result()
      const iter = stream[Symbol.asyncIterator]()
      const pendingPull = iter.next()
      releaseGate()
      const first = await withBoundedTimeout(pendingPull, `result-then-delayed-next-pull-${mode}`)
      expect(first.value?.type).toBe('start')
      expect(await withBoundedTimeout(resultPromise, `result-then-delayed-next-result-${mode}`)).toEqual(finalMsg)
      if (mode === 'fallback') {
        expect(attempt2Pulls).toEqual([0])
      }
    }

    // 4) Claim iterator, start delayed next(), call result() while that pull is pending, then make no further pull.
    let releaseFirstEvent!: () => void
    const firstEventGate = new Promise<void>((resolve) => {
      releaseFirstEvent = resolve
    })
    const inFlightAttempt2Pulls: number[] = []
    const inFlightStream = createAffinityFallbackStream({
      startAttempt1: () =>
        makePullStream([{ type: 'error', reason: 'error', error: attempt1Error }], undefined, attempt1Error),
      startAttempt2: () => makeDelayedStream(firstEventGate, (i) => inFlightAttempt2Pulls.push(i)),
      getAttempt1HttpStatus: () => 400,
    })
    const iter = inFlightStream[Symbol.asyncIterator]()
    const pendingPull = iter.next()
    const resultPromise = inFlightStream.result()
    releaseFirstEvent()
    const firstStep = await pendingPull
    expect(firstStep.value?.type).toBe('start')
    expect(await withBoundedTimeout(resultPromise, 'inFlightStream.result()')).toEqual(finalMsg)
    expect(inFlightAttempt2Pulls).toEqual([0])
  })

  it('preserves strict Attempt 2 pull backpressure with zero stolen events when result() is called on start, before pull #1, or during pull #1', async () => {
    const attempt1Error = {
      role: 'assistant',
      stopReason: 'error',
      errorMessage: '400 Unknown parameter: prompt_cache_key',
      content: [],
      usage: { input: 0, output: 0, totalTokens: 0 },
    }
    const finalMsg = {
      role: 'assistant',
      stopReason: 'stop',
      content: [{ type: 'text', text: 'ab' }],
      usage: { input: 5, output: 2, totalTokens: 7 },
    }

    for (const timing of ['on_start', 'before_pull_1', 'during_pull_1'] as const) {
      const attempt2Pulls: number[] = []
      const onFallbackSettled = vi.fn()
      let releaseFirstPull!: () => void
      const firstPullGate = new Promise<void>((resolve) => {
        releaseFirstPull = resolve
      })
      let firstPullStarted!: () => void
      const firstPullStartedPromise = new Promise<void>((resolve) => {
        firstPullStarted = resolve
      })

      const attempt2Events = [
        { type: 'start', partial: { content: [] } },
        { type: 'text_delta', delta: 'a', partial: { content: [{ type: 'text', text: 'a' }] } },
        { type: 'text_delta', delta: 'b', partial: { content: [{ type: 'text', text: 'ab' }] } },
        { type: 'done', reason: 'stop', message: finalMsg },
      ]
      let idx = 0
      const attempt2Stream: AssistantStreamLike<{ type?: string; [key: string]: unknown }, unknown> = {
        [Symbol.asyncIterator]() {
          return {
            async next() {
              if (idx >= attempt2Events.length) return { value: undefined as never, done: true }
              const current = idx++
              attempt2Pulls.push(current)
              if (timing === 'during_pull_1' && current === 0) {
                firstPullStarted()
                await firstPullGate
              }
              return { value: attempt2Events[current]!, done: false }
            },
            async return() {
              idx = attempt2Events.length
              return { value: undefined as never, done: true }
            },
          }
        },
        async result() {
          return finalMsg
        },
      }

      const stream = createAffinityFallbackStream({
        startAttempt1: () =>
          makePullStream([{ type: 'error', reason: 'error', error: attempt1Error }], undefined, attempt1Error),
        startAttempt2: () => attempt2Stream,
        getAttempt1HttpStatus: () => 400,
        onFallbackSettled,
      })

      const seen: string[] = []
      const pullsObservedPerEvent: number[][] = []
      let resultPromise: Promise<unknown> | null = timing === 'before_pull_1' ? stream.result() : null

      const consume = (async () => {
        for await (const ev of stream) {
          seen.push(String(ev.type))
          if (ev.type === 'start') {
            if (timing === 'on_start') {
              resultPromise = stream.result()
            }
            await Promise.resolve()
            await new Promise((resolve) => setTimeout(resolve, 15))
            expect(attempt2Pulls, `${timing}: must not prefetch past pull 0 during pause`).toEqual([0])
          }
          pullsObservedPerEvent.push([...attempt2Pulls])
        }
      })()

      if (timing === 'during_pull_1') {
        await firstPullStartedPromise
        resultPromise = stream.result()
        releaseFirstPull()
      }

      await consume
      expect(seen, `${timing}: no stolen events`).toEqual(['start', 'text_delta', 'text_delta', 'done'])
      expect(pullsObservedPerEvent, `${timing}: strict 1-to-1 Attempt 2 pull progression`).toEqual([
        [0],
        [0, 1],
        [0, 1, 2],
        [0, 1, 2, 3],
      ])
      expect(await resultPromise).toEqual(finalMsg)
      expect(onFallbackSettled).toHaveBeenCalledTimes(1)
      expect(onFallbackSettled).toHaveBeenCalledWith(true)
    }
  })
})

describe('learned suppression persistence, bounding, and invalidation', () => {
  it('canonicalizes baseUrl, enforces bounded LRU size, and invalidates on baseUrl/api/promptCacheAffinity changes', async () => {
    const dir = await makeTempDir()
    const filePath = path.join(dir, AFFINITY_SUPPRESSION_FILENAME)
    let clock = 1_000
    const store = createAffinitySuppressionStore(() => filePath, { maxEntries: 2, now: () => ++clock })
    await store.ensureLoaded()

    expect(canonicalizeAffinityBaseUrl('HTTPS://API.Example.com:443/v1///')).toBe('https://api.example.com/v1')
    expect(
      canonicalAffinitySuppressionKey({
        providerId: 'p1',
        baseUrl: 'https://API.Example.com:443/v1/',
        api: 'openai-completions',
        modelId: 'm1',
      }),
    ).toBe(
      canonicalAffinitySuppressionKey({
        providerId: 'p1',
        baseUrl: 'https://api.example.com/v1',
        api: 'openai-completions',
        modelId: 'm1',
      }),
    )

    await store.record({
      providerId: 'p1',
      baseUrl: 'https://API.Example.com:443/v1/',
      api: 'openai-completions',
      modelId: 'm1',
      mode: 'auto',
      httpStatus: 400,
      matchedToken: 'prompt_cache_key',
    })
    await store.record({
      providerId: 'p1',
      baseUrl: 'https://api.example.com/v1',
      api: 'openai-completions',
      modelId: 'm2',
      mode: 'auto',
      httpStatus: 422,
      matchedToken: 'x-session-affinity',
    })
    // Touch m1 so m2 becomes LRU.
    expect(
      store.lookup(
        { providerId: 'p1', baseUrl: 'https://api.example.com/v1', api: 'openai-completions', modelId: 'm1' },
        'auto',
      ),
    ).not.toBeNull()

    // Adding m3 evicts LRU (m2), keeping bounded size 2.
    await store.record({
      providerId: 'p1',
      baseUrl: 'https://api.example.com/v1',
      api: 'openai-completions',
      modelId: 'm3',
      mode: 'auto',
      httpStatus: 400,
      matchedToken: 'session_id',
    })
    expect(store.list().map((e) => e.modelId).sort()).toEqual(['m1', 'm3'])

    // Reload from disk in a fresh store instance.
    const reloaded = createAffinitySuppressionStore(() => filePath, { maxEntries: 2 })
    await reloaded.ensureLoaded()
    expect(reloaded.list().map((e) => e.modelId).sort()).toEqual(['m1', 'm3'])

    const baseProvider: AiProviderConfig = {
      id: 'p1',
      name: 'P1',
      kind: 'custom',
      enabled: true,
      api: 'openai-completions',
      baseUrl: 'https://api.example.com/v1',
      apiKey: '',
      models: [{ id: 'm1' }, { id: 'm3' }],
    }

    // Invalidation on explicit promptCacheAffinity change.
    const changedMode = await reloaded.reconcileWithSettings(
      makeAiSettings({ ...baseProvider, promptCacheAffinity: 'openai' }),
      makeAiSettings(baseProvider),
    )
    expect(changedMode).toBe(true)
    expect(reloaded.list()).toEqual([])

    // Re-record and test invalidation on baseUrl change.
    await reloaded.record({
      providerId: 'p1',
      baseUrl: 'https://api.example.com/v1',
      api: 'openai-completions',
      modelId: 'm1',
      mode: 'openai',
      httpStatus: 400,
      matchedToken: 'prompt_cache_key',
    })
    const changedUrl = await reloaded.reconcileWithSettings(
      makeAiSettings({ ...baseProvider, baseUrl: 'https://other.example.com/v1', promptCacheAffinity: 'openai' }),
      makeAiSettings({ ...baseProvider, promptCacheAffinity: 'openai' }),
    )
    expect(changedUrl).toBe(true)
    expect(reloaded.list()).toEqual([])

    // Re-record and test invalidation on api change.
    await reloaded.record({
      providerId: 'p1',
      baseUrl: 'https://other.example.com/v1',
      api: 'openai-completions',
      modelId: 'm1',
      mode: 'openai',
      httpStatus: 400,
      matchedToken: 'prompt_cache_key',
    })
    const changedApi = await reloaded.reconcileWithSettings(
      makeAiSettings({
        ...baseProvider,
        api: 'openai-responses',
        baseUrl: 'https://other.example.com/v1',
        promptCacheAffinity: 'openai',
      }),
      makeAiSettings({
        ...baseProvider,
        api: 'openai-completions',
        baseUrl: 'https://other.example.com/v1',
        promptCacheAffinity: 'openai',
      }),
    )
    expect(changedApi).toBe(true)
    expect(reloaded.list()).toEqual([])
  })
})

describe('Preferences UI and AI Request Inspector affinity rendering', () => {
  it('gates Preferences affinity control by catalog.supportsPromptCacheAffinity and custom protocol, never hardcoded IDs', () => {
    const customBuiltinCatalogSupported: AiCatalogProvider = {
      id: 'some-unknown-future-builtin',
      name: 'Future Built-in',
      supportsPromptCacheAffinity: true,
      models: [],
    }
    const customBuiltinCatalogUnsupported: AiCatalogProvider = {
      id: 'openai', // Even if ID is "openai", catalog capability false MUST hide the control!
      name: 'OpenAI',
      supportsPromptCacheAffinity: false,
      models: [],
    }

    expect(
      providerSupportsPromptCacheAffinity(
        { kind: 'builtin' },
        customBuiltinCatalogSupported,
      ),
    ).toBe(true)
    expect(
      providerSupportsPromptCacheAffinity(
        { kind: 'builtin' },
        customBuiltinCatalogUnsupported,
      ),
    ).toBe(false)
    expect(providerSupportsPromptCacheAffinity({ kind: 'custom', api: 'openai-completions' })).toBe(true)
    expect(providerSupportsPromptCacheAffinity({ kind: 'custom', api: 'openai-responses' })).toBe(true)
    expect(providerSupportsPromptCacheAffinity({ kind: 'custom', api: 'anthropic-messages' })).toBe(false)

    const supportedHtml = renderToStaticMarkup(
      createElement(ProviderCard, {
        provider: {
          id: 'some-unknown-future-builtin',
          name: 'Future Built-in',
          kind: 'builtin',
          enabled: true,
          apiKey: 'key',
          promptCacheAffinity: 'openrouter',
          models: [],
        },
        catalog: customBuiltinCatalogSupported,
        expanded: true,
        onToggleExpand: () => {},
        onChange: () => {},
        onRemove: () => {},
      }),
    )
    expect(supportedHtml).toContain('Prompt-cache affinity')
    expect(supportedHtml).toContain('data-testid="ai-affinity-some-unknown-future-builtin"')

    const unsupportedHtml = renderToStaticMarkup(
      createElement(ProviderCard, {
        provider: {
          id: 'openai',
          name: 'OpenAI',
          kind: 'builtin',
          enabled: true,
          apiKey: 'key',
          models: [],
        },
        catalog: customBuiltinCatalogUnsupported,
        expanded: true,
        onToggleExpand: () => {},
        onChange: () => {},
        onRemove: () => {},
      }),
    )
    expect(unsupportedHtml).not.toContain('Prompt-cache affinity')
  })

  it('sanitizes affinity diagnostics and renders dispatch, suppression, fallback, and legacy states with zero inline styles', () => {
    const sanitized = sanitizeAffinityDiagnostics({
      status: 'fallback_succeeded',
      mode: 'auto',
      format: 'openai',
      promptCacheKeySent: true,
      affinityHeadersSent: ['X-Session-Affinity', 'Authorization', 'session_id', 'x-session-affinity'],
      reason: 'rejected_400',
      matchedToken: 'PROMPT_CACHE_KEY',
      rejectedStatus: 400,
      retriedWithoutAffinity: true,
      learnedSuppression: true,
      secretLeak: 'must-drop',
    })
    expect(sanitized).toEqual({
      status: 'fallback_succeeded',
      mode: 'auto',
      format: 'openai',
      promptCacheKeySent: true,
      affinityHeadersSent: ['x-session-affinity', 'session_id'],
      reason: 'rejected_400',
      matchedToken: 'prompt_cache_key',
      rejectedStatus: 400,
      retriedWithoutAffinity: true,
      learnedSuppression: true,
    })

    const sanitizedDiag = sanitizeHttpDiagnostics({
      version: 1,
      attempts: [
        { attempt: 1, requestHeaders: { 'x-session-affinity': 's1', authorization: 'Bearer secret' }, responseHeaders: {} },
      ],
      affinity: sanitized,
    })
    expect(sanitizedDiag?.affinity).toEqual(sanitized)

    const baseDetail: BotAiExchangeDetail = {
      id: 'ex-aff-1',
      botId: 'bot-1',
      botName: 'Affinity Bot',
      sessionId: 'sess-1',
      source: 'chat',
      provider: 'proxy',
      model: 'm1',
      api: 'openai-completions',
      reasoningLevel: 'off',
      status: 'ok',
      createdAt: 1_700_000_000_000,
      completedAt: 1_700_000_001_000,
      durationMs: 1_000,
      httpStatuses: [
        { attempt: 1, status: 400, at: 1_700_000_000_200 },
        { attempt: 2, status: 200, at: 1_700_000_000_900 },
      ],
      error: null,
      messageCount: 1,
      toolCount: 0,
      requestChars: 100,
      responseChars: 50,
      requestEstTokens: 25,
      responseEstTokens: 13,
      canonicalContext: { messages: [{ role: 'user', content: 'hi' }] },
      providerPayload: { model: 'm1', messages: [{ role: 'user', content: 'hi' }] },
      response: { role: 'assistant', content: [{ type: 'text', text: 'hello' }], stopReason: 'stop' },
    }

    // Legacy row without httpHeaders preserves Phase 1 legacy state and omits affinity stat.
    const legacyHtml = renderToStaticMarkup(createElement(BotAiExchangeInspectorContent, { detail: baseDetail }))
    expect(legacyHtml).toContain('data-state="legacy"')
    expect(legacyHtml).not.toContain('data-testid="ai-inspector-affinity-status"')
    expect(legacyHtml).not.toContain('style=')

    // Fallback succeeded row renders Overview stat + HTTP headers affinity block + Download JSON.
    const fallbackDetail: BotAiExchangeDetail = {
      ...baseDetail,
      httpHeaders: {
        version: 1,
        attempts: [
          { attempt: 1, requestHeaders: { 'x-session-affinity': 'sess-1' }, responseHeaders: {}, transport: 'fetch' },
          { attempt: 2, requestHeaders: {}, responseHeaders: { 'x-request-id': 'req-2' }, transport: 'fetch' },
        ],
        affinity: sanitized as BotAiExchangeAffinityDiagnostics,
      },
    }
    const fallbackHtml = renderToStaticMarkup(createElement(BotAiExchangeInspectorContent, { detail: fallbackDetail }))
    expect(fallbackHtml).toContain('data-testid="ai-inspector-affinity-status"')
    expect(fallbackHtml).toContain('data-affinity-status="fallback_succeeded"')
    expect(fallbackHtml).toContain('Fallback retry succeeded')
    expect(fallbackHtml).toContain('Retried once without affinity')
    expect(fallbackHtml).toContain('Learned suppression active')
    expect(fallbackHtml).not.toContain('style=')

    const downloadJson = buildExchangeDownloadJson(fallbackDetail)
    expect(downloadJson).toContain('"fallback_succeeded"')
    expect(downloadJson).toContain('"prompt_cache_key"')
    expect(downloadJson).not.toContain('must-drop')
  })
})
