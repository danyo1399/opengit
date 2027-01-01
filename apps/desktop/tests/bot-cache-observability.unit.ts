import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CACHE_DIAGNOSIS_THRESHOLDS,
  EMPTY_CONVERSATION_PREFIX_HASH,
  classifyCacheDiagnosis,
  createRootLineage,
  formatCacheHitRate,
  normalizeExchangeUsageAndCost,
  type CacheComparableSnapshot,
} from '../src/shared/botMetrics'
import type { BotAiExchangeDetail } from '../src/shared/botAiExchanges'
import { DEFAULT_BOTS_SETTINGS } from '../src/shared/settings'
import type { AgentChatSessionEvent, AgentChatSessionHandle, AiBackend } from '../src/main/aiBackend'
import { createBotsApi } from '../src/main/bots'
import { computeExchangeCacheFingerprints } from '../src/main/botCacheFingerprints'
import { BOTS_MIGRATIONS, BOTS_SCHEMA_VERSION, openBotsDb } from '../src/main/botsDb'
import { migrateDatabase } from '../src/main/db/migrator'
import { configureSqliteConnection, openSqliteConnection } from '../src/main/db/sqlite'
import {
  BotAiExchangeInspectorContent,
  BotAiExchangeMetricsOnlyContent,
} from '../src/renderer/src/components/BotAiExchangeInspector'

const tempDirs: string[] = []
const cleanups: Array<() => void> = []

function makeTempDir(prefix = 'opengit-cache-obs-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (cleanups.length > 0) {
    try {
      cleanups.pop()?.()
    } catch {
      // Ignore teardown errors.
    }
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeSnapshot(overrides: Partial<CacheComparableSnapshot> = {}): CacheComparableSnapshot {
  return {
    exchangeId: 'ex-1',
    sessionId: 'sess-1',
    provider: 'anthropic',
    model: 'claude-sonnet-4',
    api: 'anthropic-messages',
    status: 'ok',
    createdAt: 1_800_000_000_000,
    completedAt: 1_800_000_001_000,
    promptInputTokens: 2_000,
    inputTokens: 200,
    cacheReadTokens: 1_800,
    cacheWriteTokens: 0,
    cacheUsageStatus: 'reported',
    cacheHitRate: 0.9,
    systemPromptHash: 'sys-hash-a',
    toolsHash: 'tools-hash-a',
    conversationPrefixHash: 'prefix-hash-1',
    conversationPostResponseHash: 'post-hash-1',
    isNewSession: false,
    afterCompaction: false,
    messageCount: 3,
    ...overrides,
  }
}

describe('normalized input-cache metrics, status, and 100%-cached savings', () => {
  it('computes promptInputTokens, cacheHitRate, cacheUsageStatus, and 100%-cached savings (inputTokens = 0)', () => {
    const res = normalizeExchangeUsageAndCost({
      rawUsage: {
        input: 0,
        output: 250,
        cacheRead: 10_000,
        cacheWrite: 0,
        totalTokens: 10_250,
      },
      requestEstTokens: 2_500,
      responseEstTokens: 250,
      modelPricing: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
      provider: 'anthropic',
      api: 'anthropic-messages',
    })

    expect(res.usageSource).toBe('provider')
    expect(res.uncachedInputTokens).toBe(0)
    expect(res.promptInputTokens).toBe(10_000)
    expect(res.cacheUsageStatus).toBe('reported')
    expect(res.cacheHitRate).toBe(1)
    // 10k tokens * ($3 - $0.3) / 1M = $0.027
    expect(res.cacheSavingsUsd).toBeCloseTo(0.027, 8)
    expect(res.totalCostUsd).toBeCloseTo(0.003 + 0.00375, 8)
  })

  it('classifies unavailable vs estimated vs reported cache usage status cleanly', () => {
    // 1. Estimated (provider omitted usage)
    const est = normalizeExchangeUsageAndCost({
      rawUsage: null,
      requestEstTokens: 1_000,
      responseEstTokens: 200,
      modelPricing: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
      provider: 'anthropic',
    })
    expect(est.usageSource).toBe('estimated')
    expect(est.cacheUsageStatus).toBe('estimated')
    expect(est.cacheHitRate).toBeNull()
    expect(formatCacheHitRate(est.cacheHitRate)).toBe('N/A')

    // 2. Partial usage -> estimated
    const partial = normalizeExchangeUsageAndCost({
      rawUsage: { input: 1_000, output: 0 },
      requestEstTokens: 1_000,
      responseEstTokens: 200,
      modelPricing: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
      provider: 'anthropic',
    })
    expect(partial.usageSource).toBe('partial')
    expect(partial.cacheUsageStatus).toBe('estimated')
    expect(partial.cacheHitRate).toBeNull()

    // 3. Local/custom endpoint with Pi zero-cost stub -> unavailable (does NOT pollute denominators as 0%)
    const localCustom = normalizeExchangeUsageAndCost({
      rawUsage: {
        input: 800,
        output: 120,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 920,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, totalFromProvider: false },
      },
      requestEstTokens: 800,
      responseEstTokens: 120,
      modelPricing: null,
      provider: 'custom-ollama',
      api: 'openai-completions',
    })
    expect(localCustom.usageSource).toBe('provider')
    expect(localCustom.cacheUsageStatus).toBe('unavailable')
    expect(localCustom.cacheHitRate).toBeNull()

    // 4. Same custom endpoint after a prior exchange proved it reports cache -> reported (0% miss!)
    const customMissAfterReported = normalizeExchangeUsageAndCost({
      rawUsage: {
        input: 800,
        output: 120,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 920,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, totalFromProvider: false },
      },
      requestEstTokens: 800,
      responseEstTokens: 120,
      modelPricing: null,
      provider: 'custom-standin',
      api: 'openai-completions',
      previousSameModelReportedCache: true,
    })
    expect(customMissAfterReported.cacheUsageStatus).toBe('reported')
    expect(customMissAfterReported.cacheHitRate).toBe(0)

    // 4b. Priced non-cache-reporting provider via Pi SDK (non-zero cost.input/output, cacheRead/cacheWrite = 0) -> unavailable!
    const pricedNonCaching = normalizeExchangeUsageAndCost({
      rawUsage: {
        input: 800,
        output: 120,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 920,
        cost: { input: 0.0016, output: 0.00072, cacheRead: 0, cacheWrite: 0, total: 0.00232, totalFromProvider: false },
      },
      requestEstTokens: 800,
      responseEstTokens: 120,
      modelPricing: { input: 2, output: 6, cacheRead: 0, cacheWrite: 0 },
      provider: 'mistral',
      api: 'openai-completions',
    })
    expect(pricedNonCaching.usageSource).toBe('provider')
    expect(pricedNonCaching.costSource).toBe('model_price')
    expect(pricedNonCaching.cacheUsageStatus).toBe('unavailable')
    expect(pricedNonCaching.cacheHitRate).toBeNull()

    // 5. Realistic inclusive OpenAI Chat wire payload (`prompt_tokens` includes `cached_tokens`!)
    const openaiWire = normalizeExchangeUsageAndCost({
      rawUsage: {
        prompt_tokens: 1_000,
        completion_tokens: 100,
        prompt_tokens_details: { cached_tokens: 600 },
      },
      requestEstTokens: 1_000,
      responseEstTokens: 100,
      modelPricing: null,
      provider: 'custom-proxy',
    })
    expect(openaiWire.cacheUsageStatus).toBe('reported')
    expect(openaiWire.uncachedInputTokens).toBe(400)
    expect(openaiWire.inputTokens).toBe(400)
    expect(openaiWire.cacheReadTokens).toBe(600)
    expect(openaiWire.promptInputTokens).toBe(1_000)
    expect(openaiWire.totalTokens).toBe(1_100)
    expect(openaiWire.cacheHitRate).toBeCloseTo(0.6, 6)

    // 6. Realistic inclusive OpenAI Responses wire payload (`input_tokens` includes `input_tokens_details.cached_tokens`)
    const openaiRespWire = normalizeExchangeUsageAndCost({
      rawUsage: {
        input_tokens: 1_000,
        output_tokens: 50,
        input_tokens_details: { cached_tokens: 800 },
      },
      requestEstTokens: 1_000,
      responseEstTokens: 50,
      modelPricing: null,
      provider: 'openai',
      api: 'openai-responses',
    })
    expect(openaiRespWire.uncachedInputTokens).toBe(200)
    expect(openaiRespWire.cacheReadTokens).toBe(800)
    expect(openaiRespWire.promptInputTokens).toBe(1_000)
    expect(openaiRespWire.cacheHitRate).toBeCloseTo(0.8, 6)

    // 7. Realistic inclusive Gemini wire payload (`promptTokenCount` includes `cachedContentTokenCount`)
    const geminiWire = normalizeExchangeUsageAndCost({
      rawUsage: {
        promptTokenCount: 1_000,
        candidatesTokenCount: 80,
        cachedContentTokenCount: 750,
      },
      requestEstTokens: 1_000,
      responseEstTokens: 80,
      modelPricing: null,
      provider: 'google',
      api: 'google-generative-ai',
    })
    expect(geminiWire.uncachedInputTokens).toBe(250)
    expect(geminiWire.cacheReadTokens).toBe(750)
    expect(geminiWire.promptInputTokens).toBe(1_000)
    expect(geminiWire.cacheHitRate).toBeCloseTo(0.75, 6)

    // 8. Anthropic exclusive wire payload (`input_tokens` excludes `cache_read_input_tokens`)
    const anthropicWire = normalizeExchangeUsageAndCost({
      rawUsage: {
        input_tokens: 200,
        output_tokens: 50,
        cache_read_input_tokens: 800,
        cache_creation_input_tokens: 100,
      },
      requestEstTokens: 1_100,
      responseEstTokens: 50,
      modelPricing: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
      provider: 'anthropic',
      api: 'anthropic-messages',
    })
    expect(anthropicWire.uncachedInputTokens).toBe(200)
    expect(anthropicWire.cacheReadTokens).toBe(800)
    expect(anthropicWire.cacheWriteTokens).toBe(100)
    expect(anthropicWire.promptInputTokens).toBe(1_100)
    expect(anthropicWire.cacheHitRate).toBeCloseTo(800 / 1_100, 6)
  })
})

describe('capture-time dual-hash fingerprints across provider wire formats', () => {
  it('matches N.conversationPrefixHash === (N-1).conversationPostResponseHash on normal appends and tool loops', () => {
    const tools = [
      { type: 'function', function: { name: 'read', description: 'Read file', parameters: { type: 'object', properties: { path: { type: 'string' } } } } },
      { type: 'function', function: { name: 'grep', description: 'Search', parameters: { type: 'object', properties: { pattern: { type: 'string' } } } } },
    ]
    const systemMsg = { role: 'system', content: 'You are a careful coding assistant.' }

    // Turn 1: [user1] -> assistant1 (with thinking + toolCall)
    const fp1 = computeExchangeCacheFingerprints({
      providerPayload: {
        model: 'gpt-4.1',
        tools,
        messages: [systemMsg, { role: 'user', content: 'Inspect foo.ts' }],
      },
      response: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'Internal reasoning stripped on replay' },
          { type: 'toolCall', id: 'call_1', name: 'read', arguments: { path: 'foo.ts' } },
        ],
      },
    })
    expect(fp1.conversationPrefixHash).toBe(EMPTY_CONVERSATION_PREFIX_HASH)
    expect(fp1.conversationPostResponseHash).not.toBe(EMPTY_CONVERSATION_PREFIX_HASH)

    // Turn 1b (tool continuation): [user1, asst1(tool_calls), tool1] -> assistant2
    const fp1b = computeExchangeCacheFingerprints({
      providerPayload: {
        model: 'gpt-4.1',
        tools,
        messages: [
          systemMsg,
          { role: 'user', content: 'Inspect foo.ts' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read', arguments: '{"path":"foo.ts"}' } }],
          },
          { role: 'tool', tool_call_id: 'call_1', content: 'export const x = 1' },
        ],
      },
      response: {
        role: 'assistant',
        content: [{ type: 'text', text: 'foo.ts exports x = 1.' }],
      },
    })
    expect(fp1b.systemPromptHash).toBe(fp1.systemPromptHash)
    expect(fp1b.toolsHash).toBe(fp1.toolsHash)
    expect(fp1b.conversationPrefixHash).toBe(fp1.conversationPostResponseHash)

    // Turn 2: [user1, asst1, tool1, asst2, user2]
    const fp2 = computeExchangeCacheFingerprints({
      providerPayload: {
        model: 'gpt-4.1',
        tools,
        messages: [
          systemMsg,
          { role: 'user', content: 'Inspect foo.ts' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read', arguments: '{"path":"foo.ts"}' } }],
          },
          { role: 'tool', tool_call_id: 'call_1', content: 'export const x = 1' },
          { role: 'assistant', content: 'foo.ts exports x = 1.' },
          { role: 'user', content: 'Now check bar.ts' },
        ],
      },
      response: {
        role: 'assistant',
        content: [{ type: 'text', text: 'Checking bar.ts.' }],
      },
    })
    expect(fp2.conversationPrefixHash).toBe(fp1b.conversationPostResponseHash)
  })

  it('detects Anthropic cache_control changes, OpenAI Responses instructions, Gemini systemInstruction, and tool order/schema changes', () => {
    const toolA = { name: 'alpha', description: 'A', input_schema: { type: 'object', properties: { a: { type: 'string' } } } }
    const toolB = { name: 'beta', description: 'B', input_schema: { type: 'object', properties: { b: { type: 'number' } } } }

    const ant1 = computeExchangeCacheFingerprints({
      providerPayload: {
        system: [{ type: 'text', text: 'System prompt', cache_control: { type: 'ephemeral' } }],
        tools: [toolA, toolB],
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
      },
    })
    const antNoBreakpoint = computeExchangeCacheFingerprints({
      providerPayload: {
        system: [{ type: 'text', text: 'System prompt' }],
        tools: [toolA, toolB],
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
      },
    })
    const antReorderedTools = computeExchangeCacheFingerprints({
      providerPayload: {
        system: [{ type: 'text', text: 'System prompt', cache_control: { type: 'ephemeral' } }],
        tools: [toolB, toolA],
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
      },
    })
    const antSchemaChanged = computeExchangeCacheFingerprints({
      providerPayload: {
        system: [{ type: 'text', text: 'System prompt', cache_control: { type: 'ephemeral' } }],
        tools: [{ ...toolA, input_schema: { type: 'object', properties: { a: { type: 'number' } } } }, toolB],
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
      },
    })

    expect(ant1.systemPromptHash).not.toBe(antNoBreakpoint.systemPromptHash)
    expect(ant1.toolsHash).not.toBe(antReorderedTools.toolsHash)
    expect(ant1.toolsHash).not.toBe(antSchemaChanged.toolsHash)

    // OpenAI Responses `instructions` + `function_call` merging
    const resp1 = computeExchangeCacheFingerprints({
      providerPayload: {
        instructions: 'Instructions v1',
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hello' }] }],
      },
      response: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Running tool' },
          { type: 'toolCall', id: 'c1', name: 'read', arguments: { p: 'x' } },
        ],
      },
    })
    const resp2 = computeExchangeCacheFingerprints({
      providerPayload: {
        instructions: 'Instructions v1',
        input: [
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hello' }] },
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Running tool' }] },
          { type: 'function_call', call_id: 'c1', name: 'read', arguments: '{"p":"x"}' },
          { type: 'function_call_output', call_id: 'c1', output: 'ok' },
        ],
      },
    })
    const respChangedInstr = computeExchangeCacheFingerprints({
      providerPayload: {
        instructions: 'Instructions v2',
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hello' }] }],
      },
    })
    expect(resp2.systemPromptHash).toBe(resp1.systemPromptHash)
    expect(resp2.conversationPrefixHash).toBe(resp1.conversationPostResponseHash)
    expect(respChangedInstr.systemPromptHash).not.toBe(resp1.systemPromptHash)

    // Gemini `systemInstruction` & `contents`
    const gem1 = computeExchangeCacheFingerprints({
      providerPayload: {
        systemInstruction: { parts: [{ text: 'Gemini sys v1' }] },
        contents: [{ role: 'user', parts: [{ text: 'Ping' }] }],
      },
      response: { role: 'assistant', content: [{ type: 'text', text: 'Pong' }] },
    })
    const gem2 = computeExchangeCacheFingerprints({
      providerPayload: {
        systemInstruction: { parts: [{ text: 'Gemini sys v1' }] },
        contents: [
          { role: 'user', parts: [{ text: 'Ping' }] },
          { role: 'model', parts: [{ text: 'Pong' }] },
          { role: 'user', parts: [{ text: 'Next' }] },
        ],
      },
    })
    const gemSysChanged = computeExchangeCacheFingerprints({
      providerPayload: {
        systemInstruction: { parts: [{ text: 'Gemini sys v2' }] },
        contents: [{ role: 'user', parts: [{ text: 'Ping' }] }],
      },
    })
    expect(gem2.conversationPrefixHash).toBe(gem1.conversationPostResponseHash)
    expect(gemSysChanged.systemPromptHash).not.toBe(gem1.systemPromptHash)

    // Continuation transport (`previous_response_id`) falls back to canonicalContext for conversation prefix
    const cont = computeExchangeCacheFingerprints({
      providerPayload: {
        previous_response_id: 'resp_prev',
        instructions: 'Instructions v1',
        input: [{ type: 'message', role: 'user', content: 'Turn 2 delta only' }],
      },
      canonicalContext: {
        messages: [
          { role: 'user', content: 'Turn 1' },
          { role: 'assistant', content: [{ type: 'text', text: 'Reply 1' }] },
          { role: 'user', content: 'Turn 2 delta only' },
        ],
      },
    })
    expect(cont.prefixMessageCount).toBe(2)
    expect(cont.conversationPrefixHash).not.toBe(EMPTY_CONVERSATION_PREFIX_HASH)
  })
})

describe('deterministic cache-miss diagnosis precedence and anomaly thresholds', () => {
  it('classifies every diagnosis category with strict precedence and accurate anomaly gating', () => {
    const basePrev = makeSnapshot()
    const withinTtl = basePrev.completedAt + 15_000
    const overTtl = basePrev.completedAt + CACHE_DIAGNOSIS_THRESHOLDS.defaultCacheTtlMs + 60_000

    // 1. Unavailable / estimated
    const unavail = classifyCacheDiagnosis({
      current: makeSnapshot({
        createdAt: withinTtl,
        cacheUsageStatus: 'unavailable',
        cacheHitRate: null,
        cacheReadTokens: 0,
      }),
      previous: basePrev,
    })
    expect(unavail.cacheDiagnosis).toBe('cache_metrics_unavailable')
    expect(unavail.isCacheAnomaly).toBe(false)

    const est = classifyCacheDiagnosis({
      current: makeSnapshot({
        createdAt: withinTtl,
        cacheUsageStatus: 'estimated',
        cacheHitRate: null,
        cacheReadTokens: 0,
      }),
      previous: basePrev,
    })
    expect(est.cacheDiagnosis).toBe('cache_metrics_unavailable')
    expect(est.cacheDiagnosisFactors).toContain('cache_usage_estimated')
    expect(est.isCacheAnomaly).toBe(false)

    // 2. First comparable request
    const first = classifyCacheDiagnosis({
      current: makeSnapshot({ cacheReadTokens: 0, cacheWriteTokens: 2_000, cacheHitRate: 0 }),
      previous: null,
    })
    expect(first.cacheDiagnosis).toBe('first_request')
    expect(first.cacheDiagnosisFactors).toEqual(['first_request', 'warmup_expected'])
    expect(first.isCacheAnomaly).toBe(false)

    // 3. Expected warm-up without prior cached baseline
    const warmup = classifyCacheDiagnosis({
      current: makeSnapshot({
        createdAt: withinTtl,
        conversationPrefixHash: basePrev.conversationPostResponseHash,
        cacheReadTokens: 0,
        cacheWriteTokens: 2_000,
        cacheHitRate: 0,
      }),
      previous: makeSnapshot({ cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: 0 }),
    })
    expect(warmup.cacheDiagnosis).toBe('warmup_expected')
    expect(warmup.isCacheAnomaly).toBe(false)

    // 4. Precedence: model/provider > conversation_prefix > system_prompt > tools > idle_gap
    const allChanged = classifyCacheDiagnosis({
      current: makeSnapshot({
        createdAt: overTtl,
        model: 'claude-opus-4',
        conversationPrefixHash: 'rewritten-prefix',
        systemPromptHash: 'sys-hash-b',
        toolsHash: 'tools-hash-b',
        cacheReadTokens: 0,
        cacheHitRate: 0,
      }),
      previous: basePrev,
    })
    expect(allChanged.cacheDiagnosis).toBe('model_or_provider_changed')
    expect(allChanged.cacheDiagnosisFactors).toEqual(
      expect.arrayContaining([
        'model_or_provider_changed',
        'conversation_prefix_changed',
        'system_prompt_changed',
        'tools_changed',
        'idle_gap',
      ]),
    )
    expect(allChanged.isCacheAnomaly).toBe(false)

    const prefixOverSystem = classifyCacheDiagnosis({
      current: makeSnapshot({
        createdAt: overTtl,
        afterCompaction: true,
        conversationPrefixHash: 'compacted-prefix',
        systemPromptHash: 'sys-hash-b',
        toolsHash: 'tools-hash-b',
        cacheReadTokens: 0,
        cacheHitRate: 0,
      }),
      previous: basePrev,
    })
    expect(prefixOverSystem.cacheDiagnosis).toBe('conversation_prefix_changed')
    expect(prefixOverSystem.cacheDiagnosisFactors).toContain('after_compaction')
    expect(prefixOverSystem.isCacheAnomaly).toBe(false)

    // Resetting back to empty prefix after a 1-turn session must NOT look like prefix continuity
    const resetToEmpty = classifyCacheDiagnosis({
      current: makeSnapshot({
        createdAt: withinTtl,
        conversationPrefixHash: EMPTY_CONVERSATION_PREFIX_HASH,
        cacheReadTokens: 0,
        cacheHitRate: 0,
      }),
      previous: makeSnapshot({
        conversationPrefixHash: EMPTY_CONVERSATION_PREFIX_HASH,
        conversationPostResponseHash: 'non-empty-post-hash',
      }),
    })
    expect(resetToEmpty.cacheDiagnosis).toBe('conversation_prefix_changed')

    const sysOverTools = classifyCacheDiagnosis({
      current: makeSnapshot({
        createdAt: overTtl,
        conversationPrefixHash: basePrev.conversationPostResponseHash,
        systemPromptHash: 'sys-hash-b',
        toolsHash: 'tools-hash-b',
        cacheReadTokens: 0,
        cacheHitRate: 0,
      }),
      previous: basePrev,
    })
    expect(sysOverTools.cacheDiagnosis).toBe('system_prompt_changed')
    expect(sysOverTools.isCacheAnomaly).toBe(false)

    const toolsOverIdle = classifyCacheDiagnosis({
      current: makeSnapshot({
        createdAt: overTtl,
        conversationPrefixHash: basePrev.conversationPostResponseHash,
        toolsHash: 'tools-hash-b',
        cacheReadTokens: 0,
        cacheHitRate: 0,
      }),
      previous: basePrev,
    })
    expect(toolsOverIdle.cacheDiagnosis).toBe('tools_changed')
    expect(toolsOverIdle.isCacheAnomaly).toBe(false)

    const idleOnly = classifyCacheDiagnosis({
      current: makeSnapshot({
        createdAt: overTtl,
        conversationPrefixHash: basePrev.conversationPostResponseHash,
        cacheReadTokens: 0,
        cacheHitRate: 0,
      }),
      previous: basePrev,
    })
    expect(idleOnly.cacheDiagnosis).toBe('idle_gap')
    expect(idleOnly.elapsedSincePreviousMs).toBeGreaterThan(CACHE_DIAGNOSIS_THRESHOLDS.defaultCacheTtlMs)
    expect(idleOnly.isCacheAnomaly).toBe(false)

    // 5. Provider cache miss with stable prefix within TTL -> ANOMALY!
    const providerMiss = classifyCacheDiagnosis({
      current: makeSnapshot({
        createdAt: withinTtl,
        conversationPrefixHash: basePrev.conversationPostResponseHash,
        cacheReadTokens: 0,
        cacheWriteTokens: 2_000,
        cacheHitRate: 0,
      }),
      previous: basePrev,
    })
    expect(providerMiss.cacheDiagnosis).toBe('provider_cache_miss_with_stable_prefix')
    expect(providerMiss.isCacheAnomaly).toBe(true)

    // 6. Healthy cache hit on normal turn append -> null diagnosis, no anomaly
    const healthyHit = classifyCacheDiagnosis({
      current: makeSnapshot({
        createdAt: withinTtl,
        conversationPrefixHash: basePrev.conversationPostResponseHash,
        inputTokens: 150,
        cacheReadTokens: 2_350,
        promptInputTokens: 2_500,
        cacheHitRate: 2_350 / 2_500,
      }),
      previous: basePrev,
    })
    expect(healthyHit.cacheDiagnosis).toBeNull()
    expect(healthyHit.isCacheAnomaly).toBe(false)

    // 7. Sustained degradation vs recent rolling baseline
    const sustained = classifyCacheDiagnosis({
      current: makeSnapshot({
        createdAt: withinTtl,
        conversationPrefixHash: basePrev.conversationPostResponseHash,
        inputTokens: 1_500,
        cacheReadTokens: 500,
        promptInputTokens: 2_000,
        cacheHitRate: 0.25,
      }),
      previous: makeSnapshot({ cacheHitRate: 0.45, cacheReadTokens: 900 }),
      recentBaseline: { sampleCount: 4, avgHitRate: 0.85, previousWasDegraded: true },
    })
    expect(sustained.cacheDiagnosis).toBe('provider_cache_miss_with_stable_prefix')
    expect(sustained.cacheDiagnosisFactors).toContain('sustained_degradation')
    expect(sustained.isCacheAnomaly).toBe(true)
  })
})

describe('v35 -> v36 migration, baseline lookup, rollup N/A exclusion, and inspector diagnosis', () => {
  it('migrates v35 to v36 preserving legacy rows, skips error exchanges for baselines, excludes N/A from rollups, and counts 100%-cached savings', () => {
    const dir = makeTempDir()
    const dbPath = path.join(dir, 'bots.sqlite')

    // Create a real v35 DB with one legacy metric row and one legacy rollup row
    const raw = openSqliteConnection(dbPath)
    configureSqliteConnection(raw)
    migrateDatabase(raw, {
      name: 'bots',
      filePath: dbPath,
      migrations: BOTS_MIGRATIONS.filter((m) => m.version <= 35),
      maxKnownVersion: 35,
    })
    const baseTs = 1_800_000_000_000
    raw
      .prepare(`INSERT INTO bots (id, name, created_at, updated_at, about) VALUES ('bot-cache-1', 'CacheBot', ?, ?, 'About')`)
      .run(baseTs, baseTs)
    raw
      .prepare(
        `INSERT INTO bot_ai_exchange_metrics (
          exchange_id, bot_id, bot_name, trace_id, turn_id, cause_kind, trigger_kind, delegation_depth,
          source, provider, model, api, reasoning_level, status, created_at, completed_at, duration_ms,
          http_attempt_count, message_count, tool_count, input_tokens, output_tokens, cache_read_tokens,
          cache_write_tokens, reasoning_tokens, total_tokens, usage_source, input_cost_usd, output_cost_usd,
          cache_read_cost_usd, cache_write_cost_usd, total_cost_usd, cost_source, currency
        ) VALUES (
          'ex-legacy-v35', 'bot-cache-1', 'CacheBot', 'tr-leg', 'tu-leg', 'user_prompt', 'user', 0,
          'chat', 'anthropic', 'claude-sonnet', 'anthropic-messages', 'off', 'ok', ?, ?, 300,
          1, 2, 1, 500, 100, 500, 0, 0, 1100, 'provider', 0.0015, 0.0015, 0.00015, 0, 0.00315, 'model_price', 'USD'
        )`,
      )
      .run(baseTs - 10_000_000, baseTs - 9_999_700)
    raw.close()

    const db = openBotsDb(dbPath)
    cleanups.push(() => db.close())
    expect(BOTS_SCHEMA_VERSION).toBe(39)
    expect(db.getSchemaVersion()).toBe(39)

    // Verify legacy row diagnosis reports isLegacyMetricRow = true cleanly
    const legacyDiag = db.metrics.getExchangeCacheDiagnosis('ex-legacy-v35')
    expect(legacyDiag).not.toBeNull()
    expect(legacyDiag!.isLegacyMetricRow).toBe(true)
    expect(legacyDiag!.exchange.cacheHitRate).toBeCloseTo(0.5, 4)
    expect(legacyDiag!.exchange.systemPromptHash).toBeNull()

    // Record Turn 1 (100% cached with input_tokens = 0, cache_read_tokens = 4000)
    const lineage = createRootLineage({
      botId: 'bot-cache-1',
      botName: 'CacheBot',
      causeKind: 'user_prompt',
      triggerKind: 'user',
      now: baseTs,
    })
    db.metrics.recordExchangeMetric({
      exchangeId: 'ex-turn-1',
      botId: 'bot-cache-1',
      botName: 'CacheBot',
      sessionId: 'sess-a',
      traceId: lineage.traceId,
      turnId: lineage.turnId,
      parentTurnId: null,
      causeKind: 'user_prompt',
      triggerKind: 'user',
      delegationDepth: 0,
      source: 'chat',
      provider: 'anthropic',
      model: 'claude-sonnet',
      api: 'anthropic-messages',
      reasoningLevel: 'off',
      status: 'ok',
      createdAt: baseTs,
      completedAt: baseTs + 300,
      durationMs: 300,
      httpAttemptCount: 1,
      messageCount: 3,
      toolCount: 2,
      inputTokens: 0,
      outputTokens: 100,
      cacheReadTokens: 4_000,
      cacheWriteTokens: 0,
      promptInputTokens: 4_000,
      reasoningTokens: 0,
      totalTokens: 4_100,
      usageSource: 'provider',
      cacheUsageStatus: 'reported',
      cacheHitRate: 1,
      cacheSavingsUsd: 0.0108,
      systemPromptHash: 'hash-sys-1',
      toolsHash: 'hash-tools-1',
      conversationPrefixHash: 'hash-pre-1',
      conversationPostResponseHash: 'hash-post-1',
      inputCostUsd: 0,
      outputCostUsd: 0.0015,
      cacheReadCostUsd: 0.0012,
      cacheWriteCostUsd: 0,
      totalCostUsd: 0.0027,
      costSource: 'model_price',
    })

    // Transient HTTP error exchange in between MUST NOT become the baseline for Turn 2!
    db.metrics.recordExchangeMetric({
      exchangeId: 'ex-transient-error',
      botId: 'bot-cache-1',
      botName: 'CacheBot',
      sessionId: 'sess-a',
      traceId: lineage.traceId,
      turnId: lineage.turnId,
      parentTurnId: null,
      causeKind: 'user_prompt',
      triggerKind: 'user',
      delegationDepth: 0,
      source: 'chat',
      provider: 'anthropic',
      model: 'claude-sonnet',
      api: 'anthropic-messages',
      reasoningLevel: 'off',
      status: 'error',
      createdAt: baseTs + 5_000,
      completedAt: baseTs + 5_200,
      durationMs: 200,
      httpAttemptCount: 2,
      messageCount: 4,
      toolCount: 2,
      inputTokens: 1_000,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 1_000,
      usageSource: 'estimated',
      inputCostUsd: null,
      outputCostUsd: null,
      cacheReadCostUsd: null,
      cacheWriteCostUsd: null,
      totalCostUsd: null,
      costSource: 'unknown',
    })

    // Turn 2: stable prefix (matches ex-turn-1's postResponseHash!) within TTL, cacheRead = 0 -> provider miss anomaly!
    db.metrics.recordExchangeMetric({
      exchangeId: 'ex-turn-2-miss',
      botId: 'bot-cache-1',
      botName: 'CacheBot',
      sessionId: 'sess-a',
      traceId: lineage.traceId,
      turnId: lineage.turnId,
      parentTurnId: null,
      causeKind: 'user_prompt',
      triggerKind: 'user',
      delegationDepth: 0,
      source: 'chat',
      provider: 'anthropic',
      model: 'claude-sonnet',
      api: 'anthropic-messages',
      reasoningLevel: 'off',
      status: 'ok',
      createdAt: baseTs + 10_000,
      completedAt: baseTs + 10_400,
      durationMs: 400,
      httpAttemptCount: 1,
      messageCount: 5,
      toolCount: 2,
      inputTokens: 1_000,
      outputTokens: 100,
      cacheReadTokens: 0,
      cacheWriteTokens: 3_000,
      promptInputTokens: 4_000,
      reasoningTokens: 0,
      totalTokens: 4_100,
      usageSource: 'provider',
      cacheUsageStatus: 'reported',
      cacheHitRate: 0,
      cacheSavingsUsd: null,
      systemPromptHash: 'hash-sys-1',
      toolsHash: 'hash-tools-1',
      conversationPrefixHash: 'hash-post-1',
      conversationPostResponseHash: 'hash-post-2',
      inputCostUsd: 0.003,
      outputCostUsd: 0.0015,
      cacheReadCostUsd: 0,
      cacheWriteCostUsd: 0.01125,
      totalCostUsd: 0.01575,
      costSource: 'model_price',
    })

    // Local unavailable exchange (must NOT pollute cache hit-rate denominator!)
    db.metrics.recordExchangeMetric({
      exchangeId: 'ex-local-unavail',
      botId: 'bot-cache-1',
      botName: 'CacheBot',
      sessionId: 'sess-local',
      traceId: lineage.traceId,
      turnId: lineage.turnId,
      parentTurnId: null,
      causeKind: 'user_prompt',
      triggerKind: 'user',
      delegationDepth: 0,
      source: 'image_description',
      provider: 'custom-local',
      model: 'llava',
      api: 'openai-completions',
      reasoningLevel: 'off',
      status: 'ok',
      createdAt: baseTs + 12_000,
      completedAt: baseTs + 12_500,
      durationMs: 500,
      httpAttemptCount: 1,
      messageCount: 1,
      toolCount: 0,
      inputTokens: 10_000,
      outputTokens: 50,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      promptInputTokens: 10_000,
      reasoningTokens: 0,
      totalTokens: 10_050,
      usageSource: 'provider',
      cacheUsageStatus: 'unavailable',
      cacheHitRate: null,
      inputCostUsd: null,
      outputCostUsd: null,
      cacheReadCostUsd: null,
      cacheWriteCostUsd: null,
      totalCostUsd: null,
      costSource: 'unknown',
    })

    // Baseline for ex-turn-2-miss skipped ex-transient-error and linked directly to ex-turn-1!
    const diag2 = db.metrics.getExchangeCacheDiagnosis('ex-turn-2-miss')
    expect(diag2).not.toBeNull()
    expect(diag2!.previousComparableExchangeId).toBe('ex-turn-1')
    expect(diag2!.cacheDiagnosis).toBe('provider_cache_miss_with_stable_prefix')
    expect(diag2!.isCacheAnomaly).toBe(true)
    expect(diag2!.hashComparison.systemPrompt).toBe('match')
    expect(diag2!.hashComparison.tools).toBe('match')
    expect(diag2!.hashComparison.conversationPrefix).toBe('match')
    expect(diag2!.exchange.hasRetainedExchange).toBe(false)

    // Dashboard query: 100%-cached savings counted, unavailable & estimated excluded from hit-rate denominator!
    // Reported prompt tokens: 4000 (ex-turn-1, 4000 read) + 4000 (ex-turn-2-miss, 0 read) = 8000 -> hit rate = 0.5!
    const dash = db.metrics.queryDashboard({ from: baseTs - 60_000, to: baseTs + 60_000, bucket: 'hour' }, { now: baseTs + 60_000 })
    expect(dash.kpis.cacheHitRate).toBeCloseTo(0.5, 6)
    expect(dash.kpis.cacheSavingsUsd).toBeCloseTo(0.0108, 6)
    expect(dash.kpis.cacheReportedRequestCount).toBe(2)
    expect(dash.kpis.cacheUnavailableRequestCount).toBe(1)
    expect(dash.kpis.cacheEstimatedRequestCount).toBe(1)
    expect(dash.kpis.cacheAnomalyCount).toBe(1)
    expect(dash.cacheAnomalies).toHaveLength(1)
    expect(dash.cacheAnomalies[0].exchangeId).toBe('ex-turn-2-miss')
    expect(dash.cacheAnomalies[0].previousComparableExchangeId).toBe('ex-turn-1')
    expect(dash.cacheAnomalies[0].previousCacheHitRate).toBe(1)
    expect(dash.cacheAnomalies[0].cacheHitRate).toBe(0)

    // Model leaderboard shows N/A (`null`) for custom-local/llava and 50% for anthropic/claude-sonnet
    const sonnetRow = dash.modelLeaderboard.find((m) => m.model === 'claude-sonnet')
    const llavaRow = dash.modelLeaderboard.find((m) => m.model === 'llava')
    expect(sonnetRow?.cacheHitRate).toBeCloseTo(0.5, 6)
    expect(llavaRow?.cacheHitRate).toBeNull()

    // Historical rollup query (after pruning raw rows) STILL excludes unavailable/estimated from hit-rate denominator and preserves 100%-cached savings!
    db.metrics.pruneMetrics({ now: baseTs + 100 * 24 * 60 * 60 * 1_000 })
    const rollupDash = db.metrics.queryDashboard(
      { from: baseTs - 3_600_000, to: baseTs + 3_600_000, bucket: 'hour' },
      { now: baseTs + 100 * 24 * 60 * 60 * 1_000 },
    )
    expect(rollupDash.kpis.usedRollups).toBe(true)
    expect(rollupDash.kpis.cacheHitRate).toBeCloseTo(0.5, 6)
    expect(rollupDash.kpis.cacheSavingsUsd).toBeCloseTo(0.0108, 6)
    expect(rollupDash.kpis.cacheUnavailableRequestCount).toBe(1)
    expect(rollupDash.kpis.cacheEstimatedRequestCount).toBe(1)
  })

  it('scopes rolling recentBaseline to (provider, model, api) so switching to a below-threshold model does not trigger a false sustained-degradation anomaly', () => {
    const dir = makeTempDir('opengit-cache-model-switch-')
    const dbPath = path.join(dir, 'bots.sqlite')
    const db = openBotsDb(dbPath)
    cleanups.push(() => db.close())

    const baseTs = 1_800_000_000_000
    const lineage = createRootLineage({
      botId: 'bot-switch-1',
      botName: 'SwitchBot',
      causeKind: 'user_prompt',
      triggerKind: 'user',
      now: baseTs,
    })

    // 4 high-hit-rate turns on anthropic/claude-sonnet (90% hit rate)
    for (let i = 0; i < 4; i++) {
      db.metrics.recordExchangeMetric({
        exchangeId: `ex-claude-${i}`,
        botId: 'bot-switch-1',
        botName: 'SwitchBot',
        sessionId: 'sess-1',
        traceId: lineage.traceId,
        turnId: lineage.turnId,
        parentTurnId: null,
        causeKind: 'user_prompt',
        triggerKind: 'user',
        delegationDepth: 0,
        source: 'chat',
        provider: 'anthropic',
        model: 'claude-sonnet',
        api: 'anthropic-messages',
        reasoningLevel: 'off',
        status: 'ok',
        createdAt: baseTs + i * 5_000,
        completedAt: baseTs + i * 5_000 + 200,
        durationMs: 200,
        httpAttemptCount: 1,
        messageCount: i + 1,
        toolCount: 1,
        inputTokens: 200,
        outputTokens: 50,
        cacheReadTokens: 1_800,
        cacheWriteTokens: 0,
        promptInputTokens: 2_000,
        reasoningTokens: 0,
        totalTokens: 2_050,
        usageSource: 'provider',
        cacheUsageStatus: 'reported',
        cacheHitRate: 0.9,
        systemPromptHash: 'sys-1',
        toolsHash: 'tools-1',
        conversationPrefixHash: i === 0 ? 'pre-0' : `post-${i - 1}`,
        conversationPostResponseHash: `post-${i}`,
        inputCostUsd: 0.0006,
        outputCostUsd: 0.00075,
        cacheReadCostUsd: 0.00054,
        cacheWriteCostUsd: 0,
        totalCostUsd: 0.00189,
        costSource: 'model_price',
      })
    }

    // Switch to openai/gpt-4o with prompts below cache threshold (cacheRead = 0, cacheWrite = 0)
    // Turn 1 on gpt-4o -> model_or_provider_changed (not anomaly)
    db.metrics.recordExchangeMetric({
      exchangeId: 'ex-gpt-1',
      botId: 'bot-switch-1',
      botName: 'SwitchBot',
      sessionId: 'sess-1',
      traceId: lineage.traceId,
      turnId: lineage.turnId,
      parentTurnId: null,
      causeKind: 'user_prompt',
      triggerKind: 'user',
      delegationDepth: 0,
      source: 'chat',
      provider: 'openai',
      model: 'gpt-4o',
      api: 'openai-responses',
      reasoningLevel: 'off',
      status: 'ok',
      createdAt: baseTs + 25_000,
      completedAt: baseTs + 25_200,
      durationMs: 200,
      httpAttemptCount: 1,
      messageCount: 5,
      toolCount: 1,
      inputTokens: 500,
      outputTokens: 50,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      promptInputTokens: 500,
      reasoningTokens: 0,
      totalTokens: 550,
      usageSource: 'provider',
      cacheUsageStatus: 'reported',
      cacheHitRate: 0,
      systemPromptHash: 'sys-1',
      toolsHash: 'tools-1',
      conversationPrefixHash: 'post-3',
      conversationPostResponseHash: 'post-4',
      inputCostUsd: 0.00125,
      outputCostUsd: 0.0005,
      cacheReadCostUsd: 0,
      cacheWriteCostUsd: 0,
      totalCostUsd: 0.00175,
      costSource: 'model_price',
    })

    // Turn 2 on gpt-4o (still below cache threshold, stable prefix) MUST NOT inherit Claude's 90% recentBaseline!
    db.metrics.recordExchangeMetric({
      exchangeId: 'ex-gpt-2',
      botId: 'bot-switch-1',
      botName: 'SwitchBot',
      sessionId: 'sess-1',
      traceId: lineage.traceId,
      turnId: lineage.turnId,
      parentTurnId: null,
      causeKind: 'user_prompt',
      triggerKind: 'user',
      delegationDepth: 0,
      source: 'chat',
      provider: 'openai',
      model: 'gpt-4o',
      api: 'openai-responses',
      reasoningLevel: 'off',
      status: 'ok',
      createdAt: baseTs + 30_000,
      completedAt: baseTs + 30_200,
      durationMs: 200,
      httpAttemptCount: 1,
      messageCount: 6,
      toolCount: 1,
      inputTokens: 600,
      outputTokens: 50,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      promptInputTokens: 600,
      reasoningTokens: 0,
      totalTokens: 650,
      usageSource: 'provider',
      cacheUsageStatus: 'reported',
      cacheHitRate: 0,
      systemPromptHash: 'sys-1',
      toolsHash: 'tools-1',
      conversationPrefixHash: 'post-4',
      conversationPostResponseHash: 'post-5',
      inputCostUsd: 0.0015,
      outputCostUsd: 0.0005,
      cacheReadCostUsd: 0,
      cacheWriteCostUsd: 0,
      totalCostUsd: 0.002,
      costSource: 'model_price',
    })

    const gpt1Diag = db.metrics.getExchangeCacheDiagnosis('ex-gpt-1')
    expect(gpt1Diag?.cacheDiagnosis).toBe('model_or_provider_changed')
    expect(gpt1Diag?.isCacheAnomaly).toBe(false)

    const gpt2Diag = db.metrics.getExchangeCacheDiagnosis('ex-gpt-2')
    expect(gpt2Diag?.cacheDiagnosis).toBeNull()
    expect(gpt2Diag?.isCacheAnomaly).toBe(false)
  })
})

describe('inspector Cache panel, side-by-side diffs, and degraded metrics-only SSR rendering (CSP-safe)', () => {
  it('renders Cache panel with side-by-side diffs and degraded metrics-only view with zero inline styles', () => {
    const prevDetail: BotAiExchangeDetail = {
      id: 'ex-prev',
      botId: 'bot-1',
      botName: 'Alpha',
      sessionId: 'sess-1',
      source: 'chat',
      provider: 'anthropic',
      model: 'claude-sonnet',
      api: 'anthropic-messages',
      reasoningLevel: 'off',
      status: 'ok',
      createdAt: 1_800_000_000_000,
      completedAt: 1_800_000_000_500,
      durationMs: 500,
      httpStatuses: [{ attempt: 1, status: 200, at: 1_800_000_000_200 }],
      canonicalContext: {
        systemPrompt: 'System v1',
        tools: [{ name: 'read', description: 'Read file', parameters: {} }],
        messages: [{ role: 'user', content: 'Turn 1' }],
      },
      providerPayload: {
        system: 'System v1',
        tools: [{ name: 'read', description: 'Read file', input_schema: {} }],
        messages: [{ role: 'user', content: 'Turn 1' }],
      },
      response: { role: 'assistant', content: [{ type: 'text', text: 'Reply 1' }] },
      error: null,
      messageCount: 1,
      toolCount: 1,
      requestChars: 100,
      responseChars: 20,
      requestEstTokens: 25,
      responseEstTokens: 5,
    }

    const currDetail: BotAiExchangeDetail = {
      ...prevDetail,
      id: 'ex-curr',
      createdAt: 1_800_000_010_000,
      completedAt: 1_800_000_010_500,
      providerPayload: {
        system: 'System v2 changed',
        tools: [{ name: 'read', description: 'Read file', input_schema: {} }],
        messages: [
          { role: 'user', content: 'Turn 1' },
          { role: 'assistant', content: 'Reply 1' },
          { role: 'user', content: 'Turn 2' },
        ],
      },
    }

    const diagnosis = {
      exchange: {
        exchangeId: 'ex-curr',
        botId: 'bot-1',
        botName: 'Alpha',
        sessionId: 'sess-1',
        traceId: 'tr-1',
        turnId: 'tu-1',
        source: 'chat' as const,
        provider: 'anthropic',
        model: 'claude-sonnet',
        api: 'anthropic-messages',
        reasoningLevel: 'off',
        status: 'ok' as const,
        createdAt: currDetail.createdAt,
        completedAt: currDetail.completedAt,
        durationMs: 500,
        httpAttemptCount: 1,
        messageCount: 3,
        toolCount: 1,
        errorCategory: null,
        errorMessage: null,
        inputTokens: 2_000,
        outputTokens: 100,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 2_100,
        promptInputTokens: 2_000,
        usageSource: 'provider' as const,
        cacheUsageStatus: 'reported' as const,
        cacheHitRate: 0,
        cacheSavingsUsd: null,
        totalCostUsd: 0.0075,
        costSource: 'model_price' as const,
        systemPromptHash: 'bbbbbbbbbbbb',
        toolsHash: 'aaaaaaaaaaaa',
        conversationPrefixHash: 'cccccccccccc',
        conversationPostResponseHash: 'dddddddddddd',
        isNewSession: false,
        afterCompaction: false,
        hasRetainedExchange: true,
      },
      previousComparable: {
        exchangeId: 'ex-prev',
        botId: 'bot-1',
        botName: 'Alpha',
        sessionId: 'sess-1',
        traceId: 'tr-1',
        turnId: 'tu-0',
        source: 'chat' as const,
        provider: 'anthropic',
        model: 'claude-sonnet',
        api: 'anthropic-messages',
        reasoningLevel: 'off',
        status: 'ok' as const,
        createdAt: prevDetail.createdAt,
        completedAt: prevDetail.completedAt,
        durationMs: 500,
        httpAttemptCount: 1,
        messageCount: 1,
        toolCount: 1,
        errorCategory: null,
        errorMessage: null,
        inputTokens: 200,
        outputTokens: 100,
        cacheReadTokens: 1_800,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 2_100,
        promptInputTokens: 2_000,
        usageSource: 'provider' as const,
        cacheUsageStatus: 'reported' as const,
        cacheHitRate: 0.9,
        cacheSavingsUsd: 0.00486,
        totalCostUsd: 0.00264,
        costSource: 'model_price' as const,
        systemPromptHash: 'aaaaaaaaaaaa',
        toolsHash: 'aaaaaaaaaaaa',
        conversationPrefixHash: 'eeeeeeeeeeee',
        conversationPostResponseHash: 'cccccccccccc',
        isNewSession: false,
        afterCompaction: false,
        hasRetainedExchange: true,
      },
      previousComparableExchangeId: 'ex-prev',
      elapsedSincePreviousMs: 9_500,
      ttlHeuristicMs: 300_000,
      ttlCaveat: 'Anthropic prompt cache defaults to a 5-minute sliding TTL.',
      cacheDiagnosis: 'system_prompt_changed' as const,
      cacheDiagnosisFactors: ['system_prompt_changed' as const],
      isCacheAnomaly: false,
      hashComparison: {
        systemPrompt: 'changed' as const,
        tools: 'match' as const,
        conversationPrefix: 'match' as const,
        modelOrProvider: 'match' as const,
        session: 'match' as const,
      },
      isLegacyMetricRow: false,
    }

    const fullHtml = renderToStaticMarkup(
      createElement(BotAiExchangeInspectorContent, {
        detail: currDetail,
        cacheDiagnosis: diagnosis,
        previousComparableDetail: prevDetail,
        onNavigateExchange: () => undefined,
        initialTab: 'cache',
      }),
    )
    expect(fullHtml).toContain('System prompt changed')
    expect(fullHtml).toContain('Open previous comparable')
    expect(fullHtml).toContain('System v1')
    expect(fullHtml).toContain('System v2 changed')
    expect(fullHtml).not.toMatch(/\sstyle="/i)

    const degradedHtml = renderToStaticMarkup(
      createElement(BotAiExchangeMetricsOnlyContent, {
        diagnosis: {
          ...diagnosis,
          exchange: { ...diagnosis.exchange, hasRetainedExchange: false },
        },
        onNavigateExchange: () => undefined,
      }),
    )
    expect(degradedHtml).toContain('Metrics only')
    expect(degradedHtml).toContain('Full request and response payloads are not stored')
    expect(degradedHtml).toContain('Open previous comparable')
    expect(degradedHtml).not.toMatch(/\sstyle="/i)
  })
})

describe('createBotsApi metrics-only capture, privacy invariant, and session reset diagnosis', () => {
  it('persists dual hashes, lineage, and diagnosis when recordAiExchanges is false, stores zero prompt text, and detects newConversation resets', async () => {
    const dir = makeTempDir('opengit-cache-bots-api-')
    let turnNum = 0
    const historyMessages: Array<{ role: string; content: string }> = []
    let savedTraceSink: Parameters<AiBackend['createChatSession']>[0]['traceSink']

    const modelInfo = {
      provider: 'anthropic',
      id: 'claude-sonnet-4',
      name: 'Claude Sonnet 4',
      images: false,
    }
    const fakeBackend: AiBackend = {
      listCatalogProviders: async () => [],
      listAvailableModels: async () => [modelInfo],
      listChatModels: async () => [modelInfo],
      resolveModel: async () => modelInfo,
      complete: async () => ({ text: 'ok', model: modelInfo }),
      runReadOnlyTask: async () => ({ text: 'ok', model: modelInfo }),
      syncSettings: async () => undefined,
      shutdown: () => undefined,
      createChatSession: async (opts) => {
        savedTraceSink = opts.traceSink
        const listeners = new Set<(event: AgentChatSessionEvent) => void>()
        const emitEv = (event: AgentChatSessionEvent) => {
          for (const l of listeners) l(event)
        }
        const handle: AgentChatSessionHandle = {
          model: modelInfo,
          isStreaming: false,
          subscribe(listener) {
            listeners.add(listener)
            return () => listeners.delete(listener)
          },
          prepareAttachments: async () => ({ text: '', images: [], shown: [] }),
          async prompt(text) {
            turnNum++
            const ts = 1_800_000_000_000 + turnNum * 10_000
            const secretPromptText = `TOP_SECRET_PROMPT_TEXT_${turnNum}_${text}`
            const isFirst = turnNum === 1
            const isSecond = turnNum === 2
            const isThird = turnNum === 3
            if (turnNum === 4) {
              historyMessages.length = 0
            }
            historyMessages.push({ role: 'user', content: secretPromptText })
            const messages = historyMessages.map((m) => ({ ...m }))

            const usage = isFirst
              ? { input: 200, output: 50, cacheRead: 0, cacheWrite: 1_800, totalTokens: 2_050 }
              : isSecond
                ? { input: 200, output: 50, cacheRead: 1_800, cacheWrite: 0, totalTokens: 2_050 }
                : isThird
                  ? { input: 2_000, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 2_050 }
                  : { input: 2_000, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 2_050 }

            savedTraceSink?.recordExchange({
              source: 'chat',
              sessionId: opts.sessionId ?? null,
              provider: 'anthropic',
              model: 'claude-sonnet-4',
              api: 'anthropic-messages',
              reasoningLevel: 'off',
              status: 'ok',
              createdAt: ts,
              completedAt: ts + 300,
              durationMs: 300,
              httpStatuses: [{ attempt: 1, status: 200, at: ts + 100 }],
              canonicalContext: { systemPrompt: 'Stable system prompt', messages },
              providerPayload: { system: 'Stable system prompt', tools: [], messages },
              response: { role: 'assistant', content: [{ type: 'text', text: `Reply ${turnNum}` }], usage },
              error: null,
              activeOrigin: savedTraceSink?.getActiveOrigin?.() ?? null,
              activeLineage: savedTraceSink?.getActiveLineage?.() ?? null,
              modelPricing: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
            })
            historyMessages.push({ role: 'assistant', content: `Reply ${turnNum}` })
            emitEv({ type: 'text', delta: `Reply ${turnNum}` })
            emitEv({ type: 'message_end' })
            emitEv({ type: 'settled', aborted: false })
          },
          steer: async () => undefined,
          abort: async () => undefined,
          setModel: async () => modelInfo,
          syncModel: async () => undefined,
          dispose: () => undefined,
        }
        return handle
      },
    }

    const manager = createBotsApi({
      dataDir: () => dir,
      backend: fakeBackend,
      emitEvent: () => undefined,
      initialBotsSettings: {
        ...DEFAULT_BOTS_SETTINGS,
        recordAiExchanges: false,
        recordAiMetrics: true,
      },
    })
    cleanups.push(() => {
      void manager.shutdown()
    })
    await manager.ready

    const created = await manager.api.create({ name: 'MetricsOnlyBot', about: 'Testing cache metrics' })
    await manager.api.prompt(created.id, 'turn one')
    await new Promise((r) => setTimeout(r, 40))
    await manager.api.prompt(created.id, 'turn two')
    await new Promise((r) => setTimeout(r, 40))
    await manager.api.prompt(created.id, 'turn three')
    await new Promise((r) => setTimeout(r, 40))

    // Full exchanges must NOT be stored because recordAiExchanges = false
    expect(await manager.api.listAiExchanges(created.id)).toHaveLength(0)

    // Verify all 3 metrics rows persisted with dual hashes and zero prompt text
    const raw = openSqliteConnection(path.join(dir, 'bots.sqlite'))
    cleanups.push(() => raw.close())
    const rows = raw
      .prepare('SELECT * FROM bot_ai_exchange_metrics WHERE bot_id = ? ORDER BY created_at ASC')
      .all(created.id) as Array<Record<string, unknown>>
    expect(rows).toHaveLength(3)
    expect(rows[0].cache_diagnosis).toBe('first_request')
    expect(rows[1].cache_diagnosis).toBeNull() // Normal append matched post-response hash -> healthy hit!
    expect(rows[1].conversation_prefix_hash).toBe(rows[0].conversation_post_response_hash)
    expect(rows[2].cache_diagnosis).toBe('provider_cache_miss_with_stable_prefix')
    expect(rows[2].is_cache_anomaly).toBe(1)

    // Zero prompt content leaked anywhere in bot_ai_exchange_metrics
    expect(JSON.stringify(rows)).not.toContain('TOP_SECRET_PROMPT_TEXT')
    expect(JSON.stringify(rows)).not.toContain('Stable system prompt')

    // Dedicated diagnosis IPC works in metrics-only mode (`getAiExchange` returns null)
    const missExchangeId = String(rows[2].exchange_id)
    expect(await manager.api.getAiExchange(missExchangeId)).toBeNull()
    const diag = await manager.api.getExchangeCacheDiagnosis(missExchangeId)
    expect(diag).not.toBeNull()
    expect(diag!.exchange.hasRetainedExchange).toBe(false)
    expect(diag!.previousComparableExchangeId).toBe(String(rows[1].exchange_id))
    expect(diag!.cacheDiagnosis).toBe('provider_cache_miss_with_stable_prefix')
    expect(diag!.isCacheAnomaly).toBe(true)

    // Starting a new conversation marks the next successful exchange `is_new_session = 1` -> `conversation_prefix_changed`
    await manager.api.newConversation(created.id)
    await manager.api.prompt(created.id, 'fresh session turn')
    await new Promise((r) => setTimeout(r, 40))
    const rowsAfterReset = raw
      .prepare('SELECT * FROM bot_ai_exchange_metrics WHERE bot_id = ? ORDER BY created_at ASC')
      .all(created.id) as Array<Record<string, unknown>>
    expect(rowsAfterReset).toHaveLength(4)
    expect(rowsAfterReset[3].is_new_session).toBe(1)
    expect(rowsAfterReset[3].cache_diagnosis).toBe('conversation_prefix_changed')
    expect(rowsAfterReset[3].is_cache_anomaly).toBe(0)
  })

  it('preserves pending isNewSession and afterCompaction markers across transient failed exchanges until the next ok exchange', async () => {
    const dir = makeTempDir('opengit-cache-marker-retry-')
    let nextCallShouldFail = false
    let callSeq = 0
    const modelInfo = {
      provider: 'anthropic',
      id: 'claude-sonnet-4',
      name: 'Claude Sonnet 4',
      images: false,
    }
    let emitOnSession: ((ev: AgentChatSessionEvent) => void) | null = null
    let sinkOnSession: Parameters<AiBackend['createChatSession']>[0]['traceSink']

    const fakeBackend: AiBackend = {
      listCatalogProviders: async () => [],
      listAvailableModels: async () => [modelInfo],
      listChatModels: async () => [modelInfo],
      resolveModel: async () => modelInfo,
      complete: async () => ({ text: 'ok', model: modelInfo }),
      runReadOnlyTask: async () => ({ text: 'ok', model: modelInfo }),
      syncSettings: async () => undefined,
      shutdown: () => undefined,
      createChatSession: async (opts) => {
        sinkOnSession = opts.traceSink
        const listeners = new Set<(event: AgentChatSessionEvent) => void>()
        const emitEv = (event: AgentChatSessionEvent) => {
          for (const l of listeners) l(event)
        }
        emitOnSession = emitEv
        const handle: AgentChatSessionHandle = {
          model: modelInfo,
          isStreaming: false,
          subscribe(listener) {
            listeners.add(listener)
            return () => listeners.delete(listener)
          },
          prepareAttachments: async () => ({ text: '', images: [], shown: [] }),
          async prompt(text) {
            callSeq++
            const ts = 1_800_000_100_000 + callSeq * 5_000
            const isFailure = nextCallShouldFail
            nextCallShouldFail = false
            // Always send identical single-message payload to isolate marker survival specifically!
            const payload = {
              system: 'Stable system prompt',
              tools: [],
              messages: [{ role: 'user', content: text }],
            }
            sinkOnSession?.recordExchange({
              source: 'chat',
              sessionId: opts.sessionId ?? null,
              provider: 'anthropic',
              model: 'claude-sonnet-4',
              api: 'anthropic-messages',
              reasoningLevel: 'off',
              status: isFailure ? 'error' : 'ok',
              createdAt: ts,
              completedAt: ts + 200,
              durationMs: 200,
              httpStatuses: [{ attempt: 1, status: isFailure ? 503 : 200, at: ts + 100 }],
              canonicalContext: payload,
              providerPayload: payload,
              response: isFailure
                ? null
                : {
                    role: 'assistant',
                    content: [{ type: 'text', text: `Reply ${callSeq}` }],
                    usage:
                      callSeq === 1
                        ? { input: 200, output: 50, cacheRead: 1_800, cacheWrite: 0, totalTokens: 2_050 }
                        : { input: 2_000, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 2_050 },
                  },
              error: isFailure ? 'HTTP 503 transient error' : null,
              activeOrigin: sinkOnSession?.getActiveOrigin?.() ?? null,
              activeLineage: sinkOnSession?.getActiveLineage?.() ?? null,
              modelPricing: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
            })
            if (isFailure) {
              emitEv({ type: 'message_end', error: 'HTTP 503 transient error' })
              emitEv({ type: 'settled', aborted: false })
            } else {
              emitEv({ type: 'text', delta: `Reply ${callSeq}` })
              emitEv({ type: 'message_end' })
              emitEv({ type: 'settled', aborted: false })
            }
          },
          steer: async () => undefined,
          abort: async () => undefined,
          setModel: async () => modelInfo,
          syncModel: async () => undefined,
          compact: async () => {
            emitOnSession?.({ type: 'notice', tone: 'info', text: 'Compacting conversation…' })
            return { compacted: true, summary: 'Compacted summary', tokensBefore: 5_000 }
          },
          dispose: () => undefined,
        }
        return handle
      },
    }

    const manager = createBotsApi({
      dataDir: () => dir,
      backend: fakeBackend,
      emitEvent: () => undefined,
      initialBotsSettings: {
        ...DEFAULT_BOTS_SETTINGS,
        recordAiExchanges: false,
        recordAiMetrics: true,
      },
    })
    cleanups.push(() => {
      void manager.shutdown()
    })
    await manager.ready

    const created = await manager.api.create({ name: 'MarkerRetryBot', about: 'Marker survival test' })

    // 1. Initial cached baseline turn (ok)
    await manager.api.prompt(created.id, 'initial')
    await new Promise((r) => setTimeout(r, 40))

    // 2. newConversation -> transient HTTP 503 error -> successful retry must STILL carry is_new_session = 1!
    await manager.api.newConversation(created.id)
    nextCallShouldFail = true
    await manager.api.prompt(created.id, 'transient failure after reset')
    await new Promise((r) => setTimeout(r, 40))

    await manager.api.prompt(created.id, 'successful retry after reset')
    await new Promise((r) => setTimeout(r, 40))

    // 3. Manual compaction -> transient HTTP 503 error -> successful retry must STILL carry after_compaction = 1!
    await manager.api.compact(created.id)
    await new Promise((r) => setTimeout(r, 40))
    nextCallShouldFail = true
    await manager.api.prompt(created.id, 'transient failure after compaction')
    await new Promise((r) => setTimeout(r, 40))

    await manager.api.prompt(created.id, 'successful retry after compaction')
    await new Promise((r) => setTimeout(r, 40))

    const raw = openSqliteConnection(path.join(dir, 'bots.sqlite'))
    cleanups.push(() => raw.close())
    const rows = raw
      .prepare('SELECT status, is_new_session, after_compaction, cache_diagnosis, is_cache_anomaly FROM bot_ai_exchange_metrics WHERE bot_id = ? ORDER BY created_at ASC')
      .all(created.id) as Array<Record<string, unknown>>

    expect(rows).toHaveLength(5)
    // Row 0: baseline ok
    expect(rows[0].status).toBe('ok')
    // Row 1: transient error after newConversation
    expect(rows[1].status).toBe('error')
    expect(rows[1].is_new_session).toBe(1)
    // Row 2: successful retry after newConversation retained the marker!
    expect(rows[2].status).toBe('ok')
    expect(rows[2].is_new_session).toBe(1)
    expect(rows[2].cache_diagnosis).toBe('conversation_prefix_changed')
    expect(rows[2].is_cache_anomaly).toBe(0)
    // Row 3: transient error after compaction
    expect(rows[3].status).toBe('error')
    expect(rows[3].after_compaction).toBe(1)
    // Row 4: successful retry after compaction retained the marker!
    expect(rows[4].status).toBe('ok')
    expect(rows[4].after_compaction).toBe(1)
    expect(rows[4].cache_diagnosis).toBe('conversation_prefix_changed')
    expect(rows[4].is_cache_anomaly).toBe(0)
  })
})
