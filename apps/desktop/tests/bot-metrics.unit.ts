import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BOT_INBOX_PAYLOAD_VERSION,
  BOT_INBOX_QUEUE_NAME,
  botInboxPartitionKey,
  isBotInboxItem,
  type BotInboxItem,
} from '../src/shared/botInbox'
import {
  BOT_METRICS_RAW_RETENTION_MS,
  BOT_METRICS_ROLLUP_RETENTION_MS,
  classifyMetricErrorCategory,
  createChildQueuedLineage,
  createRootLineage,
  formatUsdCost,
  materializeTurnLineage,
  normalizeExchangeUsageAndCost,
  parseBotQueuedLineage,
  type BotTurnLineage,
} from '../src/shared/botMetrics'
import { DEFAULT_BOTS_SETTINGS, normalizeBotsSettings } from '../src/shared/settings'
import type { AgentChatSessionEvent, AgentChatSessionHandle, AiBackend } from '../src/main/aiBackend'
import { createBotBackgroundJobsService } from '../src/main/botBackgroundJobs'
import { createRoutineService } from '../src/main/botRoutines'
import { createBotsApi } from '../src/main/bots'
import { BOTS_MIGRATIONS, BOTS_SCHEMA_VERSION, openBotsDb } from '../src/main/botsDb'
import { createCliAgentWatchService } from '../src/main/cliAgentWatches'
import { migrateDatabase } from '../src/main/db/migrator'
import { createSharedOpengitDb } from '../src/main/db/opengitDb'
import { configureSqliteConnection, openSqliteConnection } from '../src/main/db/sqlite'
import { createEventBus } from '../src/main/events'
import { createJobsService } from '../src/main/jobs'
import { createQueuesService } from '../src/main/queues'

const tempDirs: string[] = []
const cleanups: Array<() => void> = []

function makeTempDir(prefix = 'opengit-bot-metrics-'): string {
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
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('botMetrics usage and cost normalization', () => {
  it('prefers provider-reported billed cost over model pricing', () => {
    const res = normalizeExchangeUsageAndCost({
      rawUsage: {
        input: 1_000,
        output: 500,
        cacheRead: 200,
        cacheWrite: 0,
        reasoning: 100,
        totalTokens: 1_700,
        cost: {
          input: 0.002,
          output: 0.004,
          cacheRead: 0.0001,
          cacheWrite: 0,
          total: 0.0123,
          totalFromProvider: true,
        },
      },
      requestEstTokens: 500,
      responseEstTokens: 200,
      modelPricing: { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 2.5 },
    })
    expect(res.usageSource).toBe('provider')
    expect(res.costSource).toBe('provider')
    expect(res.totalCostUsd).toBeCloseTo(0.0123, 6)
    expect(res.reasoningTokens).toBe(100)
    expect(res.totalTokens).toBe(1_700)
    expect(res.currency).toBe('USD')
  })

  it('computes cost from model catalog pricing when provider cost is absent', () => {
    const res = normalizeExchangeUsageAndCost({
      rawUsage: {
        input: 2_000,
        output: 1_000,
        cacheRead: 4_000,
        cacheWrite: 500,
        totalTokens: 7_500,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, totalFromProvider: false },
      },
      requestEstTokens: 1_500,
      responseEstTokens: 800,
      modelPricing: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    })
    expect(res.usageSource).toBe('provider')
    expect(res.costSource).toBe('model_price')
    expect(res.inputCostUsd).toBeCloseTo(0.006, 8)
    expect(res.outputCostUsd).toBeCloseTo(0.015, 8)
    expect(res.cacheReadCostUsd).toBeCloseTo(0.0012, 8)
    expect(res.cacheWriteCostUsd).toBeCloseTo(0.001875, 8)
    expect(res.totalCostUsd).toBeCloseTo(0.024075, 8)
  })

  it('never fabricates zero cost for unpriced or custom models', () => {
    const res = normalizeExchangeUsageAndCost({
      rawUsage: {
        input: 500,
        output: 250,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 750,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, totalFromProvider: false },
      },
      requestEstTokens: 500,
      responseEstTokens: 250,
      modelPricing: null,
    })
    expect(res.usageSource).toBe('provider')
    expect(res.costSource).toBe('unknown')
    expect(res.totalCostUsd).toBeNull()
    expect(res.inputCostUsd).toBeNull()
    expect(res.outputCostUsd).toBeNull()

    const zeroRateRes = normalizeExchangeUsageAndCost({
      rawUsage: { input: 500, output: 250, totalTokens: 750 },
      requestEstTokens: 500,
      responseEstTokens: 250,
      modelPricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    })
    expect(zeroRateRes.costSource).toBe('unknown')
    expect(zeroRateRes.totalCostUsd).toBeNull()
  })

  it('falls back to chars/4 estimated counts when provider usage is missing or partial', () => {
    const est = normalizeExchangeUsageAndCost({
      rawUsage: null,
      requestEstTokens: 1_200,
      responseEstTokens: 300,
      modelPricing: null,
    })
    expect(est.usageSource).toBe('estimated')
    expect(est.inputTokens).toBe(1_200)
    expect(est.outputTokens).toBe(300)
    expect(est.totalTokens).toBe(1_500)
    expect(est.costSource).toBe('unknown')
    expect(est.totalCostUsd).toBeNull()

    const partial = normalizeExchangeUsageAndCost({
      rawUsage: { input: 900, output: 0 },
      requestEstTokens: 1_000,
      responseEstTokens: 250,
      modelPricing: { input: 2, output: 8, cacheRead: 0, cacheWrite: 0 },
    })
    expect(partial.usageSource).toBe('partial')
    expect(partial.inputTokens).toBe(900)
    expect(partial.outputTokens).toBe(250)
    expect(partial.totalTokens).toBe(1_150)
    expect(partial.costSource).toBe('model_price')
  })

  it('classifies error categories cleanly', () => {
    expect(classifyMetricErrorCategory('ok', 200, null)).toBeNull()
    expect(classifyMetricErrorCategory('aborted', null, 'Aborted')).toBe('aborted')
    expect(classifyMetricErrorCategory('error', 429, 'rate limit')).toBe('rate_limit')
    expect(classifyMetricErrorCategory('error', 401, 'bad key')).toBe('auth')
    expect(classifyMetricErrorCategory('error', 503, 'upstream')).toBe('server_error')
    expect(classifyMetricErrorCategory('error', null, 'request timed out')).toBe('timeout')
  })
})

describe('bots.sqlite v21 -> v22 migration, indexes, idempotency, privacy, rollups, and SQL queries', () => {
  it('migrates a real v21 database to v22 with required tables, indexes, and nullable linkage columns', () => {
    const dir = makeTempDir()
    const dbPath = path.join(dir, 'bots.sqlite')
    const raw = openSqliteConnection(dbPath)
    configureSqliteConnection(raw)
    migrateDatabase(raw, {
      name: 'bots',
      filePath: dbPath,
      migrations: BOTS_MIGRATIONS.filter((m) => m.version <= 21),
      maxKnownVersion: 21,
    })
    raw
      .prepare(
        `INSERT INTO bots (id, name, created_at, updated_at, about) VALUES ('bot-aaaaaaaaaa', 'Legacy Bot', 1000, 1000, 'About')`,
      )
      .run()
    raw.close()

    const db = openBotsDb(dbPath)
    cleanups.push(() => db.close())
    expect(BOTS_SCHEMA_VERSION).toBe(37)
    expect(db.getSchemaVersion()).toBe(37)
    expect(db.getBot('bot-aaaaaaaaaa')?.name).toBe('Legacy Bot')

    const verify = openSqliteConnection(dbPath)
    cleanups.push(() => verify.close())
    const tables = new Set(
      verify
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((r) => String(r.name)),
    )
    expect(tables.has('bot_traces')).toBe(true)
    expect(tables.has('bot_turns')).toBe(true)
    expect(tables.has('bot_ai_exchange_metrics')).toBe(true)
    expect(tables.has('bot_metrics_rollups')).toBe(true)

    const indexes = new Set(
      verify
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
        .all()
        .map((r) => String(r.name)),
    )
    expect(indexes.has('idx_bot_metrics_bot_created')).toBe(true)
    expect(indexes.has('idx_bot_metrics_trace')).toBe(true)
    expect(indexes.has('idx_bot_metrics_turn')).toBe(true)
    expect(indexes.has('idx_bot_metrics_model')).toBe(true)
    expect(indexes.has('idx_bot_metrics_created')).toBe(true)

    const exchangeCols = new Set(
      verify
        .prepare('PRAGMA table_info(bot_ai_exchanges)')
        .all()
        .map((r) => String(r.name)),
    )
    expect(exchangeCols.has('trace_id')).toBe(true)
    expect(exchangeCols.has('turn_id')).toBe(true)

    const routineRunCols = new Set(
      verify
        .prepare('PRAGMA table_info(bot_routine_runs)')
        .all()
        .map((r) => String(r.name)),
    )
    expect(routineRunCols.has('trace_id')).toBe(true)
    expect(routineRunCols.has('lineage_json')).toBe(true)
  })

  it('records metrics idempotently, redacts secrets, enforces no double counting across direct vs inclusive, and computes accurate aggregations', () => {
    const dir = makeTempDir()
    const dbPath = path.join(dir, 'bots.sqlite')
    const db = openBotsDb(dbPath)
    cleanups.push(() => db.close())

    const now = 1_800_000_000_000
    const hourAgo = now - 60 * 60 * 1_000
    const prevWindowTime = now - 3 * 24 * 60 * 60 * 1_000

    db.insertBot({
      id: 'bot-aaaaaaaaaa',
      name: 'Alpha',
      createdAt: now - 10_000_000,
      updatedAt: now - 10_000_000,
      about: 'Root bot',
      model: null,
      reasoningEffort: null,
      settings: { showThinkingAndTools: false },
      piSessionFile: null,
      greeted: false,
      lastMessage: null,
      lastMessageAt: null,
      unread: 0,
    })
    db.insertBot({
      id: 'bot-bbbbbbbbbb',
      name: 'Beta',
      createdAt: now - 10_000_000,
      updatedAt: now - 10_000_000,
      about: 'Delegated bot',
      model: null,
      reasoningEffort: null,
      settings: { showThinkingAndTools: false },
      piSessionFile: null,
      greeted: false,
      lastMessage: null,
      lastMessageAt: null,
      unread: 0,
    })

    // Delegated trace: Alpha (root, depth 0) -> Beta (bot_message, depth 1) -> Alpha (sub_bot_settle, depth 2)
    const rootLineage = createRootLineage({
      botId: 'bot-aaaaaaaaaa',
      botName: 'Alpha',
      causeKind: 'user_prompt',
      triggerKind: 'user',
      causeRef: 'inbox:1',
      now: hourAgo,
    })
    db.metrics.startTurn({ ...rootLineage, botId: 'bot-aaaaaaaaaa', botName: 'Alpha', startedAt: hourAgo })
    // Duplicate startTurn must be idempotent.
    expect(db.metrics.startTurn({ ...rootLineage, botId: 'bot-aaaaaaaaaa', botName: 'Alpha', startedAt: hourAgo }).inserted).toBe(false)
    db.metrics.incrementTurnToolCalls(rootLineage.turnId, 2, hourAgo + 50)
    db.metrics.recordTurnSteer(rootLineage.turnId, hourAgo + 80)

    const ex1 = db.metrics.recordExchangeMetric({
      exchangeId: 'ex-root-1',
      botId: 'bot-aaaaaaaaaa',
      botName: 'Alpha',
      traceId: rootLineage.traceId,
      turnId: rootLineage.turnId,
      parentTurnId: null,
      causeKind: 'user_prompt',
      triggerKind: 'user',
      delegationDepth: 0,
      source: 'chat',
      provider: 'anthropic',
      model: 'claude-sonnet',
      api: 'anthropic-messages',
      reasoningLevel: 'medium',
      status: 'ok',
      createdAt: hourAgo,
      completedAt: hourAgo + 400,
      durationMs: 400,
      httpAttemptCount: 1,
      messageCount: 2,
      toolCount: 5,
      inputTokens: 1_000,
      outputTokens: 200,
      cacheReadTokens: 500,
      cacheWriteTokens: 0,
      reasoningTokens: 50,
      totalTokens: 1_700,
      usageSource: 'provider',
      inputCostUsd: 0.003,
      outputCostUsd: 0.003,
      cacheReadCostUsd: 0.00015,
      cacheWriteCostUsd: 0,
      totalCostUsd: 0.00615,
      costSource: 'model_price',
    })
    expect(ex1.inserted).toBe(true)

    // Duplicate exchangeId must be ignored without double-counting turns/traces/rollups.
    const dupEx1 = db.metrics.recordExchangeMetric({
      exchangeId: 'ex-root-1',
      botId: 'bot-aaaaaaaaaa',
      botName: 'Alpha',
      traceId: rootLineage.traceId,
      turnId: rootLineage.turnId,
      parentTurnId: null,
      causeKind: 'user_prompt',
      triggerKind: 'user',
      delegationDepth: 0,
      source: 'chat',
      provider: 'anthropic',
      model: 'claude-sonnet',
      api: 'anthropic-messages',
      reasoningLevel: 'medium',
      status: 'ok',
      createdAt: hourAgo,
      completedAt: hourAgo + 400,
      durationMs: 400,
      httpAttemptCount: 1,
      messageCount: 2,
      toolCount: 5,
      inputTokens: 1_000,
      outputTokens: 200,
      cacheReadTokens: 500,
      cacheWriteTokens: 0,
      reasoningTokens: 50,
      totalTokens: 1_700,
      usageSource: 'provider',
      inputCostUsd: 0.003,
      outputCostUsd: 0.003,
      cacheReadCostUsd: 0.00015,
      cacheWriteCostUsd: 0,
      totalCostUsd: 0.00615,
      costSource: 'model_price',
    })
    expect(dupEx1.inserted).toBe(false)

    // Child turn on Beta (depth 1, bot_message) with retry + error containing a secret token (must be redacted!)
    const childQueued = createChildQueuedLineage({
      parent: rootLineage,
      parentBotId: 'bot-aaaaaaaaaa',
      parentBotName: 'Alpha',
      causeKind: 'bot_message',
      causeRef: 'chain:c1/from:bot-aaaaaaaaaa',
      now: hourAgo + 500,
    })
    const childLineage = materializeTurnLineage(childQueued, {
      botId: 'bot-bbbbbbbbbb',
      botName: 'Beta',
      causeKind: 'bot_message',
      triggerKind: 'user',
      now: hourAgo + 500,
    })
    db.metrics.startTurn({ ...childLineage, botId: 'bot-bbbbbbbbbb', botName: 'Beta', startedAt: hourAgo + 500 })
    db.metrics.recordExchangeMetric({
      exchangeId: 'ex-child-1',
      botId: 'bot-bbbbbbbbbb',
      botName: 'Beta',
      traceId: childLineage.traceId,
      turnId: childLineage.turnId,
      parentTurnId: childLineage.parentTurnId,
      parentBotId: 'bot-aaaaaaaaaa',
      parentBotName: 'Alpha',
      causeKind: 'bot_message',
      triggerKind: 'user',
      delegationDepth: 1,
      source: 'chat',
      provider: 'openai',
      model: 'gpt-4.1',
      api: 'openai-completions',
      reasoningLevel: 'off',
      status: 'error',
      createdAt: hourAgo + 600,
      completedAt: hourAgo + 1_600,
      durationMs: 1_000,
      httpAttemptCount: 2,
      messageCount: 3,
      toolCount: 2,
      errorCategory: 'auth',
      errorMessage: 'Bearer sk-ant-api03-SUPERSECRETKEY1234567890 failed auth',
      inputTokens: 600,
      outputTokens: 100,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 700,
      usageSource: 'estimated',
      inputCostUsd: null,
      outputCostUsd: null,
      cacheReadCostUsd: null,
      cacheWriteCostUsd: null,
      totalCostUsd: null,
      costSource: 'unknown',
    })
    db.metrics.finishTurn({
      turnId: childLineage.turnId,
      finishedAt: hourAgo + 1_650,
      status: 'failed',
      errorCategory: 'auth',
      errorMessage: 'Bearer sk-ant-api03-SUPERSECRETKEY1234567890 failed auth',
    })
    db.metrics.finishTurn({
      turnId: rootLineage.turnId,
      finishedAt: hourAgo + 2_000,
      status: 'succeeded',
    })

    // Previous-period exchange for comparison testing.
    const prevLineage = createRootLineage({
      botId: 'bot-aaaaaaaaaa',
      botName: 'Alpha',
      causeKind: 'routine',
      triggerKind: 'routine',
      now: prevWindowTime,
    })
    db.metrics.recordExchangeMetric({
      exchangeId: 'ex-prev-1',
      botId: 'bot-aaaaaaaaaa',
      botName: 'Alpha',
      traceId: prevLineage.traceId,
      turnId: prevLineage.turnId,
      parentTurnId: null,
      causeKind: 'routine',
      triggerKind: 'routine',
      delegationDepth: 0,
      source: 'compaction',
      provider: 'anthropic',
      model: 'claude-sonnet',
      api: 'anthropic-messages',
      reasoningLevel: 'medium',
      status: 'ok',
      createdAt: prevWindowTime,
      completedAt: prevWindowTime + 200,
      durationMs: 200,
      httpAttemptCount: 1,
      messageCount: 1,
      toolCount: 0,
      inputTokens: 400,
      outputTokens: 100,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 500,
      usageSource: 'provider',
      inputCostUsd: 0.0012,
      outputCostUsd: 0.0015,
      cacheReadCostUsd: 0,
      cacheWriteCostUsd: 0,
      totalCostUsd: 0.0027,
      costSource: 'model_price',
    })

    // Verify secret redaction in stored SQLite tables (never stores raw secret!)
    const rawCheck = openSqliteConnection(dbPath)
    cleanups.push(() => rawCheck.close())
    const errRow = rawCheck
      .prepare("SELECT error_message FROM bot_ai_exchange_metrics WHERE exchange_id = 'ex-child-1'")
      .get()
    expect(String(errRow?.error_message ?? '')).not.toContain('SUPERSECRETKEY1234567890')
    const turnErrRow = rawCheck
      .prepare('SELECT error_message FROM bot_turns WHERE turn_id = ?')
      .get(childLineage.turnId)
    expect(String(turnErrRow?.error_message ?? '')).not.toContain('SUPERSECRETKEY1234567890')

    // Query dashboard for last 2 days with previous-period comparison
    const dash = db.metrics.queryDashboard(
      {
        from: now - 2 * 24 * 60 * 60 * 1_000,
        to: now,
        bucket: 'hour',
        groupBy: 'bot',
        compare: { mode: 'previous' },
      },
      { now },
    )

    // Total direct metrics: 1700 (Alpha) + 700 (Beta) = 2400 tokens (NO double counting!)
    expect(dash.kpis.requestCount).toBe(2)
    expect(dash.kpis.turnCount).toBe(2)
    expect(dash.kpis.rootTraceCount).toBe(1)
    expect(dash.kpis.totalTokens).toBe(2_400)
    expect(dash.kpis.directRootTokens).toBe(1_700)
    expect(dash.kpis.delegatedTokens).toBe(700)
    expect(dash.kpis.directRootTokens + dash.kpis.delegatedTokens).toBe(dash.kpis.totalTokens)
    expect(dash.kpis.knownCostUsd).toBeCloseTo(0.00615, 6)
    expect(dash.kpis.unknownCostCount).toBe(1)
    expect(dash.kpis.hasUnknownCost).toBe(true)
    expect(dash.kpis.estimatedUsageCount).toBe(1)
    expect(dash.kpis.hasEstimatedUsage).toBe(true)
    expect(dash.kpis.errorCount).toBe(1)
    expect(dash.kpis.retryExchangeCount).toBe(1)
    expect(dash.kpis.errorRate).toBeCloseTo(0.5, 4)
    expect(dash.kpis.retryRate).toBeCloseTo(0.5, 4)
    expect(dash.kpis.latencyP50Ms).toBe(400)
    expect(dash.kpis.latencyP95Ms).toBe(1_000)
    // ex-child-1 uses estimated usage and is excluded from cache hit-rate denominator (only ex-root-1 reported: 500 / 1500)
    expect(dash.kpis.cacheHitRate).toBeCloseTo(500 / 1_500, 4)
    expect(dash.kpis.cacheSavingsUsd).toBeGreaterThan(0)
    expect(dash.kpis.toolCallCount).toBe(2)
    expect(dash.kpis.avgFanOut).toBeCloseTo(1, 4)
    expect(dash.kpis.maxDelegationDepth).toBe(1)

    // Comparison against prior 2-day window (which had 500 tokens, $0.0027)
    expect(dash.comparison).not.toBeNull()
    expect(dash.comparison!.kpis.totalTokens).toBe(500)
    expect(dash.comparison!.deltas.totalTokens.absolute).toBe(1_900)

    // Parent -> child edge
    expect(dash.edges).toHaveLength(1)
    expect(dash.edges[0].parentBotId).toBe('bot-aaaaaaaaaa')
    expect(dash.edges[0].childBotId).toBe('bot-bbbbbbbbbb')
    expect(dash.edges[0].causeKind).toBe('bot_message')
    expect(dash.edges[0].totalTokens).toBe(700)

    // Direct vs delegated request/unknown-cost metadata prevents fake $0 on unpriced models
    expect(dash.kpis.directRootRequestCount).toBe(1)
    expect(dash.kpis.directRootUnknownCostCount).toBe(0)
    expect(dash.kpis.delegatedRequestCount).toBe(1)
    expect(dash.kpis.delegatedUnknownCostCount).toBe(1)
    expect(
      formatUsdCost(dash.kpis.delegatedCostUsd, {
        hasUnknown: dash.kpis.delegatedUnknownCostCount > 0,
        unknownCount: dash.kpis.delegatedUnknownCostCount,
        totalCount: dash.kpis.delegatedRequestCount,
      }),
    ).toBe('Unknown')

    // Bot leaderboard: Alpha direct=1700, delegated=700, inclusive=2400; Beta direct=700, delegated=0, inclusive=700
    const alphaRow = dash.botLeaderboard.find((r) => r.botId === 'bot-aaaaaaaaaa')!
    const betaRow = dash.botLeaderboard.find((r) => r.botId === 'bot-bbbbbbbbbb')!
    expect(alphaRow.directTokens).toBe(1_700)
    expect(alphaRow.delegatedTokens).toBe(700)
    expect(alphaRow.inclusiveTokens).toBe(2_400)
    expect(alphaRow.delegatedRequestCount).toBe(1)
    expect(alphaRow.delegatedUnknownCostCount).toBe(1)
    expect(alphaRow.inclusiveRequestCount).toBe(2)
    expect(alphaRow.inclusiveUnknownCostCount).toBe(1)
    expect(
      formatUsdCost(alphaRow.inclusiveKnownCostUsd, {
        hasUnknown: alphaRow.inclusiveUnknownCostCount > 0,
        unknownCount: alphaRow.inclusiveUnknownCostCount,
        totalCount: alphaRow.inclusiveRequestCount,
      }),
    ).toBe('$0.0062*')
    expect(betaRow.directTokens).toBe(700)
    expect(betaRow.delegatedTokens).toBe(0)
    expect(betaRow.inclusiveTokens).toBe(700)
    expect(betaRow.inclusiveRequestCount).toBe(1)
    expect(betaRow.inclusiveUnknownCostCount).toBe(1)
    expect(
      formatUsdCost(betaRow.inclusiveKnownCostUsd, {
        hasUnknown: betaRow.inclusiveUnknownCostCount > 0,
        unknownCount: betaRow.inclusiveUnknownCostCount,
        totalCount: betaRow.inclusiveRequestCount,
      }),
    ).toBe('Unknown')

    // Causation explorer trace detail verifies direct vs inclusive without double counting,
    // and inclusiveExchangeCount preserves partial-known cost formatting ($X* instead of Unknown)
    const detail = db.metrics.getTraceDetail(rootLineage.traceId)
    expect(detail).not.toBeNull()
    expect(detail!.roots).toHaveLength(1)
    expect(detail!.roots[0].directTokens).toBe(1_700)
    expect(detail!.roots[0].inclusiveTokens).toBe(2_400)
    expect(detail!.roots[0].exchangeCount).toBe(1)
    expect(detail!.roots[0].inclusiveExchangeCount).toBe(2)
    expect(detail!.roots[0].inclusiveUnknownCostCount).toBe(1)
    expect(
      formatUsdCost(detail!.roots[0].inclusiveKnownCostUsd, {
        hasUnknown: detail!.roots[0].inclusiveUnknownCostCount > 0,
        unknownCount: detail!.roots[0].inclusiveUnknownCostCount,
        totalCount: detail!.roots[0].inclusiveExchangeCount,
      }),
    ).toBe('$0.0062*')
    expect(detail!.roots[0].steerCount).toBe(1)
    expect(detail!.roots[0].children).toHaveLength(1)
    expect(detail!.roots[0].children[0].directTokens).toBe(700)
    expect(detail!.roots[0].children[0].inclusiveTokens).toBe(700)
    expect(detail!.roots[0].children[0].inclusiveExchangeCount).toBe(1)

    // Filter test: includeHelpers = false excludes compaction exchange in 7-day range
    const withHelpers = db.metrics.queryDashboard({ from: now - 7 * 86_400_000, to: now, includeHelpers: true })
    const noHelpers = db.metrics.queryDashboard({ from: now - 7 * 86_400_000, to: now, includeHelpers: false })
    expect(withHelpers.kpis.requestCount).toBe(3)
    expect(noHelpers.kpis.requestCount).toBe(2)

    // Filter by causeKind = 'bot_message'
    const botMsgOnly = db.metrics.queryDashboard({
      from: now - 7 * 86_400_000,
      to: now,
      causeKind: 'bot_message',
    })
    expect(botMsgOnly.kpis.requestCount).toBe(1)
    expect(botMsgOnly.kpis.totalTokens).toBe(700)
  })

  it('prunes raw rows beyond 90 days while retaining 2-year rollups and seamlessly queries across historical rollups without double counting', () => {
    const dir = makeTempDir()
    const db = openBotsDb(path.join(dir, 'bots.sqlite'))
    cleanups.push(() => db.close())

    const now = 1_800_000_000_000
    const oldTs = now - (BOT_METRICS_RAW_RETENTION_MS + 10 * 86_400_000) // 100 days ago
    const recentTs = now - 5 * 86_400_000 // 5 days ago
    const ancientTs = now - (BOT_METRICS_ROLLUP_RETENTION_MS + 10 * 86_400_000) // > 2 years ago

    for (const [id, at, tokens, cost] of [
      ['ex-ancient', ancientTs, 100, 0.001],
      ['ex-old', oldTs, 500, 0.005],
      ['ex-recent', recentTs, 300, 0.003],
    ] as const) {
      const lin = createRootLineage({
        botId: 'bot-1111111111',
        botName: 'HistBot',
        causeKind: 'user_prompt',
        triggerKind: 'user',
        now: at,
      })
      db.metrics.recordExchangeMetric({
        exchangeId: id,
        botId: 'bot-1111111111',
        botName: 'HistBot',
        traceId: lin.traceId,
        turnId: lin.turnId,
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
        createdAt: at,
        completedAt: at + 100,
        durationMs: 100,
        httpAttemptCount: 1,
        messageCount: 1,
        toolCount: 0,
        inputTokens: tokens,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: tokens,
        usageSource: 'provider',
        inputCostUsd: cost,
        outputCostUsd: 0,
        cacheReadCostUsd: 0,
        cacheWriteCostUsd: 0,
        totalCostUsd: cost,
        costSource: 'model_price',
      })
      db.metrics.finishTurn({ turnId: lin.turnId, finishedAt: at + 100, status: 'succeeded' })
    }

    const pruned = db.metrics.pruneMetrics({ now })
    expect(pruned.rawExchanges).toBe(2) // ancient + old raw deleted; recent stays
    expect(pruned.rollups).toBeGreaterThanOrEqual(2) // ancient hour+day rollups deleted

    // Querying 120-day range must combine old rollup (500 tok) + recent raw (300 tok) = 800 tok (no double count!)
    const longDash = db.metrics.queryDashboard({
      from: now - 120 * 86_400_000,
      to: now,
      bucket: 'day',
    })
    expect(longDash.kpis.usedRollups).toBe(true)
    expect(longDash.kpis.requestCount).toBe(2)
    expect(longDash.kpis.totalTokens).toBe(800)
    expect(longDash.kpis.knownCostUsd).toBeCloseTo(0.008, 6)
  })

  it('qualifies rollup filter columns in joined queries (model/parentBotId) and clamps rollupToExclusive to toMs + 1', () => {
    const dir = makeTempDir()
    const db = openBotsDb(path.join(dir, 'bots.sqlite'))
    cleanups.push(() => db.close())

    // Populate bots table so JOINs against bots expose bots.model and bots.parent_bot_id
    db.insertBot({
      id: 'bot-parent1111',
      name: 'ParentBot',
      createdAt: 1000,
      updatedAt: 1000,
      about: 'Parent',
      model: { provider: 'anthropic', id: 'claude-sonnet' },
      reasoningEffort: null,
      settings: { showThinkingAndTools: false },
      piSessionFile: null,
      greeted: false,
      lastMessage: null,
      lastMessageAt: null,
      unread: 0,
    })
    db.insertBot({
      id: 'bot-child22222',
      name: 'ChildBot',
      createdAt: 1000,
      updatedAt: 1000,
      about: 'Child',
      parentBotId: 'bot-parent1111',
      model: { provider: 'openai', id: 'gpt-4o' },
      reasoningEffort: null,
      settings: { showThinkingAndTools: false },
      piSessionFile: null,
      greeted: false,
      lastMessage: null,
      lastMessageAt: null,
      unread: 0,
    })

    const now = 1_800_000_000_000
    const dayMs = 86_400_000
    // Record two historical delegated exchanges (110 days ago and 95 days ago) plus a recent raw exchange (3 days ago).
    const tsOldEarly = now - 110 * dayMs
    const tsOldLate = now - 95 * dayMs
    const tsRecent = now - 3 * dayMs

    for (const [id, at, model, tokens, costSource, cost] of [
      ['ex-hist-early', tsOldEarly, 'gpt-4o', 250, 'unknown', null],
      ['ex-hist-late', tsOldLate, 'gpt-4o', 600, 'model_price', 0.006],
      ['ex-recent-raw', tsRecent, 'claude-sonnet', 400, 'model_price', 0.004],
    ] as const) {
      const rootLin = createRootLineage({
        botId: 'bot-parent1111',
        botName: 'ParentBot',
        causeKind: 'user_prompt',
        triggerKind: 'user',
        now: at,
      })
      const isChild = id !== 'ex-recent-raw'
      db.metrics.recordExchangeMetric({
        exchangeId: id,
        botId: isChild ? 'bot-child22222' : 'bot-parent1111',
        botName: isChild ? 'ChildBot' : 'ParentBot',
        traceId: rootLin.traceId,
        turnId: isChild ? `turn-child-${id}` : rootLin.turnId,
        parentTurnId: isChild ? rootLin.turnId : null,
        parentBotId: isChild ? 'bot-parent1111' : null,
        causeKind: isChild ? 'bot_message' : 'user_prompt',
        triggerKind: 'user',
        delegationDepth: isChild ? 1 : 0,
        source: 'chat',
        provider: isChild ? 'openai' : 'anthropic',
        model,
        api: 'openai-completions',
        reasoningLevel: 'off',
        status: 'ok',
        createdAt: at,
        completedAt: at + 100,
        durationMs: 100,
        httpAttemptCount: 1,
        messageCount: 1,
        toolCount: 0,
        inputTokens: tokens,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: tokens,
        usageSource: 'provider',
        inputCostUsd: cost,
        outputCostUsd: cost !== null ? 0 : null,
        cacheReadCostUsd: cost !== null ? 0 : null,
        cacheWriteCostUsd: cost !== null ? 0 : null,
        totalCostUsd: cost,
        costSource,
      })
    }

    // Prune raw rows older than 90 days -> ex-hist-early & ex-hist-late remain ONLY in rollups; ex-recent-raw stays in raw
    const pruned = db.metrics.pruneMetrics({ now })
    expect(pruned.rawExchanges).toBe(2)

    // 1. Filtering by model AND parentBotId across a range where useRollupsBeforeRaw === true must NOT throw ambiguous column errors!
    const filteredDash = db.metrics.queryDashboard({
      from: now - 120 * dayMs,
      to: now,
      bucket: 'day',
      model: 'gpt-4o',
      parentBotId: 'bot-parent1111',
    })
    expect(filteredDash.kpis.usedRollups).toBe(true)
    expect(filteredDash.kpis.requestCount).toBe(2)
    expect(filteredDash.kpis.totalTokens).toBe(850)
    expect(filteredDash.kpis.delegatedRequestCount).toBe(2)
    expect(filteredDash.kpis.delegatedUnknownCostCount).toBe(1)
    expect(filteredDash.botLeaderboard).toHaveLength(1)
    expect(filteredDash.botLeaderboard[0].botId).toBe('bot-child22222')
    expect(filteredDash.edges).toHaveLength(1)
    expect(filteredDash.edges[0].parentBotId).toBe('bot-parent1111')
    expect(filteredDash.edges[0].childBotId).toBe('bot-child22222')
    expect(filteredDash.timeSeries.length).toBeGreaterThanOrEqual(2)

    // 2. Historical custom window [now - 115d, now - 105d] ending strictly before tsOldLate (now - 95d) and alignedMinRaw (now - 3d):
    // must include ONLY ex-hist-early (250 tok) and strictly exclude ex-hist-late (600 tok) and ex-recent-raw (400 tok)!
    const boundedHist = db.metrics.queryDashboard({
      from: now - 115 * dayMs,
      to: now - 105 * dayMs,
      bucket: 'day',
      model: 'gpt-4o',
      parentBotId: 'bot-parent1111',
    })
    expect(boundedHist.kpis.usedRollups).toBe(true)
    expect(boundedHist.kpis.requestCount).toBe(1)
    expect(boundedHist.kpis.totalTokens).toBe(250)
    expect(boundedHist.kpis.delegatedRequestCount).toBe(1)
    expect(boundedHist.kpis.delegatedUnknownCostCount).toBe(1)
    expect(
      formatUsdCost(boundedHist.kpis.delegatedCostUsd, {
        hasUnknown: boundedHist.kpis.delegatedUnknownCostCount > 0,
        unknownCount: boundedHist.kpis.delegatedUnknownCostCount,
        totalCount: boundedHist.kpis.delegatedRequestCount,
      }),
    ).toBe('Unknown')
    expect(boundedHist.timeSeries).toHaveLength(1)
    expect(boundedHist.edges).toHaveLength(1)
    expect(boundedHist.edges[0].totalTokens).toBe(250)
  })
})

describe('correlation/causation lineage propagation across inbox, message_bot, sub-bot settle, routines, background jobs, CLI watches, and preferences toggle', () => {
  it('propagates lineage across routine scheduled root, manual bot trigger, and retries across restart', async () => {
    const dir = makeTempDir()
    const opengitDb = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite') })
    cleanups.push(() => opengitDb.close())
    const botsDb = openBotsDb(path.join(dir, 'bots.sqlite'))
    cleanups.push(() => botsDb.close())
    const eventBus = createEventBus({ sharedDb: opengitDb })
    cleanups.push(() => eventBus.dispose())
    const jobs = createJobsService({ sharedDb: opengitDb, eventBus })
    cleanups.push(() => jobs.shutdown())

    botsDb.insertBot({
      id: 'bot-1111111111',
      name: 'RoutineBot',
      createdAt: 1000,
      updatedAt: 1000,
      about: 'Runs routines',
      model: null,
      reasoningEffort: null,
      settings: { showThinkingAndTools: false },
      piSessionFile: null,
      greeted: false,
      lastMessage: null,
      lastMessageAt: null,
      unread: 0,
    })

    const delivered: Array<{ runId: string; lineage?: unknown }> = []
    let activeLineage: BotTurnLineage | null = null
    let currentNow = 2_000_000_000_000

    const routines = createRoutineService({
      getDb: () => botsDb,
      jobs,
      bots: {
        deliverRoutineTrigger: async (input) => {
          delivered.push({ runId: input.runId, lineage: input.lineage })
          return { status: 'dispatched' }
        },
        hasQueuedRoutinePrompt: () => false,
        getBotName: () => 'RoutineBot',
        getActiveTurnLineage: () => activeLineage,
      },
      getTimezone: () => 'UTC',
      now: () => currentNow,
      retryBackoffMs: [1_000, 2_000],
    })

    const { routine } = routines.createRoutine(
      'bot-1111111111',
      {
        name: 'Check status',
        instructions: 'Check repo',
        schedule: { kind: 'once', at: new Date(currentNow + 60_000).toISOString() },
      },
      'user',
    )

    // 1. Bot manual trigger captures active caller lineage!
    activeLineage = createRootLineage({
      botId: 'bot-1111111111',
      botName: 'RoutineBot',
      causeKind: 'user_prompt',
      triggerKind: 'user',
      now: currentNow,
    })
    const manualRes = await routines.runRoutineNow('bot-1111111111', routine.id, 'bot')
    expect(manualRes.run.traceId).toBe(activeLineage.traceId)
    const manualDelivered = parseBotQueuedLineage(delivered.at(-1)?.lineage)
    expect(manualDelivered?.traceId).toBe(activeLineage.traceId)
    expect(manualDelivered?.parentTurnId).toBe(activeLineage.turnId)
    expect(manualDelivered?.causeKind).toBe('routine')
    expect(manualDelivered?.delegationDepth).toBe(1)

    // 2. Scheduled routine fire starts a new root trace, and retry inherits original traceId!
    activeLineage = null
    const run1 = botsDb.createRoutineRun({
      id: 'run-orig-1',
      routineId: routine.id,
      scheduledFor: currentNow + 60_000,
      attempt: 1,
      maxAttempts: 3,
      status: 'running',
      triggerKind: 'scheduled',
      startedAt: currentNow + 60_000,
      traceId: 'trace-orig-routine',
      lineage: {
        traceId: 'trace-orig-routine',
        parentTurnId: null,
        causeKind: 'routine',
        causeRef: `routine:${routine.id}/run:run-orig-1`,
        triggerKind: 'routine',
        delegationDepth: 0,
        rootBotId: 'bot-1111111111',
        rootBotName: 'RoutineBot',
      },
    })
    expect(run1.traceId).toBe('trace-orig-routine')
    // Simulate startup recovery of interrupted run -> schedules retry inheriting trace-orig-routine!
    routines.reconcileOnStartup()
    const scheduledRetry = jobs.getScheduled(`routine.fire:${routine.id}`)
    const retryPayload = scheduledRetry?.payload as { lineage?: { traceId?: string } } | undefined
    expect(retryPayload?.lineage?.traceId).toBe('trace-orig-routine')
  })

  it('propagates lineage across background job registration -> wake and CLI agent watch registration -> timeout wake across restart', async () => {
    const dir = makeTempDir()
    const opengitDb = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite') })
    cleanups.push(() => opengitDb.close())
    const eventBus = createEventBus({ sharedDb: opengitDb })
    cleanups.push(() => eventBus.dispose())
    const queues = createQueuesService({ sharedDb: opengitDb, eventBus })
    cleanups.push(() => queues.shutdown())
    const jobs = createJobsService({ sharedDb: opengitDb, eventBus })
    cleanups.push(() => jobs.shutdown())

    const regLineage = createRootLineage({
      botId: 'bot-2222222222',
      botName: 'RunnerBot',
      causeKind: 'user_prompt',
      triggerKind: 'user',
      now: 1_700_000_000_000,
    })

    // Background job wake propagation
    const bgWakes: Array<{ botId: string; lineage?: unknown }> = []
    const bgService = createBotBackgroundJobsService({
      jobs,
      queues,
      getBotContext: () => ({ botId: 'bot-2222222222', botName: 'RunnerBot', homeDir: dir }),
      getActiveTurnLineage: () => regLineage,
      coalesceWindowMs: 0,
      executor: async () => ({
        status: 'exited',
        exitCode: 0,
        signal: null,
        timedOut: false,
        durationMs: 10,
        outputBytes: 2,
        truncated: false,
        outputPreview: 'ok',
        outputPath: null,
        summary: 'Exit 0',
      }),
      deliverWake: async (botId, items) => {
        bgWakes.push({ botId, lineage: items[0]?.lineage })
        return { status: 'delivered' }
      },
    })
    cleanups.push(() => bgService.shutdown())
    bgService.register()

    // Register a bot command via the registered tool
    const { BotToolRegistry } = await import('../src/main/botToolRegistry')
    const reg = new BotToolRegistry()
    bgService.registerTools(reg)

    // CLI agent watch registration -> timeout wake propagation
    let fakeNow = 1_700_000_000_000
    const watchWakes: Array<{ botId: string; lineage?: unknown; timedOut: boolean }> = []
    const fakeSnap = {
      record: {
        id: 'cli-agent-1',
        harnessId: 'codex',
        repoPath: dir,
        worktreePath: null,
        cwd: dir,
        branch: 'main',
        task: 'work',
        sessionName: 'Worker',
        harnessSessionId: null,
        status: 'working' as const,
        activity: 'working',
        lastSeq: 1,
        createdAt: fakeNow,
        updatedAt: fakeNow,
        endedAt: null,
        exitCode: null,
        exitReason: null,
        messageCount: 0,
        lastMessageAt: null,
        config: null,
      },
      status: 'working' as const,
      lifecycle: 'working' as const,
      startupState: 'ready' as const,
      pendingTurn: true,
      activity: 'working',
      liveActivity: 'working' as const,
      liveDetail: null,
      live: true,
      resumable: false,
      hasSeenHook: true,
      latestTurnCompletedSeq: 0,
    }
    const watchService = createCliAgentWatchService({
      sharedDb: opengitDb,
      queues,
      cliAgents: {
        cliAgentsApi: {
          messages: async () => ({ messages: [], hasMore: false, nextAfterId: null, turnCompletions: [] }),
        } as never,
        isRecordingEnabled: () => true,
        getSyncStateInfo: () => null,
        syncAgentTranscript: async () => undefined,
      },
      runtime: {
        getSessionSnapshot: async () => fakeSnap,
        onSessionChange: () => () => undefined,
      },
      getBotContext: () => ({ botId: 'bot-2222222222', botName: 'RunnerBot', homeDir: dir }),
      getActiveTurnLineage: () => regLineage,
      coalesceWindowMs: 0,
      pruneIntervalMs: 0,
      now: () => fakeNow,
      deliverWake: async (botId, items) => {
        watchWakes.push({ botId, lineage: items[0]?.lineage, timedOut: Boolean(items[0]?.timedOut) })
        return { status: 'delivered' }
      },
    })
    cleanups.push(() => watchService.shutdown())
    watchService.register()
    queues.start()
    jobs.start()
    await watchService.start()

    const bgRes = await reg.executeTool(
      'run_in_background',
      { command: 'echo ok' },
      {
        botId: 'bot-2222222222',
        botName: 'RunnerBot',
        homeDir: dir,
        profileIdentity: {
          profileId: 'default',
          profileName: 'Default',
          authorName: 'Test',
          email: 'test@example.com',
        },
        emit: () => undefined,
      },
    )
    expect(bgRes.isError).not.toBe(true)

    // Register watch (captures regLineage into persisted baseline_json)
    const wReg = await watchService.registerWatch({
      botId: 'bot-2222222222',
      cliAgentId: 'cli-agent-1',
      until: 'turn_complete',
      timeoutSeconds: 10,
    })
    expect(wReg.ok && !wReg.matched).toBe(true)

    // Advance clock past watch timeout and trigger checkTimeouts
    fakeNow += 15_000
    await watchService.checkTimeouts()

    // Wait briefly for queue delivery
    await new Promise((r) => setTimeout(r, 150))

    expect(bgWakes.length).toBeGreaterThanOrEqual(1)
    const parsedBgLineage = parseBotQueuedLineage(bgWakes[0].lineage)
    expect(parsedBgLineage?.traceId).toBe(regLineage.traceId)
    expect(parsedBgLineage?.parentTurnId).toBe(regLineage.turnId)
    expect(parsedBgLineage?.causeKind).toBe('background_job')
    expect(parsedBgLineage?.delegationDepth).toBe(1)

    expect(watchWakes.length).toBeGreaterThanOrEqual(1)
    expect(watchWakes[0].timedOut).toBe(true)
    const parsedWatchLineage = parseBotQueuedLineage(watchWakes[0].lineage)
    expect(parsedWatchLineage?.traceId).toBe(regLineage.traceId)
    expect(parsedWatchLineage?.parentTurnId).toBe(regLineage.turnId)
    expect(parsedWatchLineage?.causeKind).toBe('cli_agent_watch')
    expect(parsedWatchLineage?.causeRef).toContain('agent:cli-agent-1')
    expect(parsedWatchLineage?.delegationDepth).toBe(1)
  })

  it('persists lineage in durable bot.inbox across restart and records independent metrics vs full capture toggle and degraded DB handling', async () => {
    const dir = makeTempDir()
    const opengitDb = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite') })
    cleanups.push(() => opengitDb.close())
    const queues = createQueuesService({ sharedDb: opengitDb })
    cleanups.push(() => queues.shutdown())

    const rootLin = createRootLineage({
      botId: 'bot-aaaaaaaaaa',
      botName: 'Alpha',
      causeKind: 'user_prompt',
      triggerKind: 'user',
    })
    const childLin = createChildQueuedLineage({
      parent: rootLin,
      parentBotId: 'bot-aaaaaaaaaa',
      parentBotName: 'Alpha',
      causeKind: 'bot_message',
      causeRef: 'chain:c1/from:bot-aaaaaaaaaa',
    })
    const inboxItem: BotInboxItem = {
      version: BOT_INBOX_PAYLOAD_VERSION,
      botId: 'bot-bbbbbbbbbb',
      kind: 'bot',
      text: 'Please analyze',
      origin: { kind: 'bot', botId: 'bot-aaaaaaaaaa', botName: 'Alpha' },
      lineage: childLin,
      createdAt: Date.now(),
    }
    const msgId = queues.push(BOT_INBOX_QUEUE_NAME, inboxItem, {
      partitionKey: botInboxPartitionKey('bot-bbbbbbbbbb'),
    })
    const reloaded = queues.getCore()!.getMessage<BotInboxItem>(msgId)
    expect(reloaded && isBotInboxItem(reloaded.payload)).toBe(true)
    expect(reloaded?.payload.lineage?.traceId).toBe(rootLin.traceId)
    expect(reloaded?.payload.lineage?.parentTurnId).toBe(rootLin.turnId)
    expect(reloaded?.payload.lineage?.causeKind).toBe('bot_message')

    // Test independent preference toggles via createBotsApi with fake backend
    const sessions = new Map<string, {
      listeners: Set<(event: AgentChatSessionEvent) => void>
      traceSink?: Parameters<AiBackend['createChatSession']>[0]['traceSink']
    }>()
    const fakeBackend: AiBackend = {
      listCatalogProviders: async () => [],
      listAvailableModels: async () => [{ provider: 'anthropic', id: 'claude-sonnet', name: 'Claude', images: true }],
      listChatModels: async () => [{ provider: 'anthropic', id: 'claude-sonnet', name: 'Claude', images: true }],
      resolveModel: async () => ({ provider: 'anthropic', id: 'claude-sonnet', name: 'Claude', images: true }),
      complete: async () => ({
        text: 'ok',
        model: { provider: 'anthropic', id: 'claude-sonnet', name: 'Claude', images: true },
      }),
      runReadOnlyTask: async () => ({
        text: 'ok',
        model: { provider: 'anthropic', id: 'claude-sonnet', name: 'Claude', images: true },
      }),
      syncSettings: async () => undefined,
      shutdown: () => undefined,
      createChatSession: async (opts) => {
        const listeners = new Set<(event: AgentChatSessionEvent) => void>()
        const entry = { listeners, traceSink: opts.traceSink }
        sessions.set(opts.sessionId ?? opts.cwd, entry)
        const emitEv = (ev: AgentChatSessionEvent) => {
          for (const l of listeners) l(ev)
        }
        const handle: AgentChatSessionHandle = {
          model: { provider: 'anthropic', id: 'claude-sonnet', name: 'Claude', images: true },
          isStreaming: false,
          subscribe: (l) => {
            listeners.add(l)
            return () => listeners.delete(l)
          },
          prepareAttachments: async () => ({ text: '', images: [], shown: [] }),
          prompt: async (msg) => {
            const started = Date.now()
            if (entry.traceSink?.isEnabled?.() !== false) {
              entry.traceSink?.recordExchange({
                source: 'chat',
                sessionId: opts.sessionId ?? null,
                provider: 'anthropic',
                model: 'claude-sonnet',
                api: 'anthropic-messages',
                reasoningLevel: 'off',
                status: 'ok',
                createdAt: started,
                completedAt: started + 120,
                durationMs: 120,
                httpStatuses: [{ attempt: 1, status: 200, at: started + 120 }],
                canonicalContext: { messages: [{ role: 'user', content: msg }] },
                providerPayload: { messages: [{ role: 'user', content: msg }] },
                response: {
                  role: 'assistant',
                  content: [{ type: 'text', text: 'Done!' }],
                  usage: { input: 200, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 250 },
                },
                error: null,
                activeOrigin: entry.traceSink?.getActiveOrigin?.() ?? null,
                activeLineage: entry.traceSink?.getActiveLineage?.() ?? null,
                modelPricing: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
              })
            }
            emitEv({ type: 'text', delta: 'Done!' })
            emitEv({ type: 'message_end' })
            emitEv({ type: 'settled', aborted: false })
          },
          steer: async () => undefined,
          abort: async () => undefined,
          setModel: async () => ({ provider: 'anthropic', id: 'claude-sonnet', name: 'Claude', images: true }),
          syncModel: async () => undefined,
          dispose: () => undefined,
        }
        return handle
      },
    }

    const botsDir = makeTempDir('opengit-bots-metrics-toggle-')
    const emittedEvents: Array<{ channel: string; payload: unknown }> = []
    const manager = createBotsApi({
      backend: fakeBackend,
      dataDir: () => botsDir,
      emitEvent: (channel, payload) => {
        emittedEvents.push({ channel, payload })
      },
      initialBotsSettings: {
        ...DEFAULT_BOTS_SETTINGS,
        recordAiExchanges: false,
        recordAiMetrics: true,
      },
    })
    cleanups.push(() => manager.shutdown())
    await manager.ready

    const bot = await manager.api.create({ name: 'MetricOnlyBot', about: 'Tests independent toggle' })
    await manager.api.prompt(bot.id, 'First prompt with full capture off and metrics on')
    await new Promise((r) => setTimeout(r, 80))

    // Full AI exchanges must be empty while lightweight metrics recorded 1 request!
    expect(await manager.api.listAiExchanges(bot.id)).toHaveLength(0)
    expect(emittedEvents.some((e) => e.channel === 'bots:metrics')).toBe(true)
    const dash1 = await manager.api.getMetricsDashboard({ from: Date.now() - 60_000, to: Date.now() + 60_000 })
    expect(dash1.kpis.requestCount).toBe(1)
    expect(dash1.kpis.totalTokens).toBe(250)
    expect(dash1.kpis.knownCostUsd).toBeCloseTo((200 * 3 + 50 * 15) / 1_000_000, 8)
    expect(dash1.recordingEnabled).toBe(true)

    // Turn metrics OFF and full capture ON -> existing metrics stay, new prompt records exchange ONLY!
    manager.syncBotsSettings(normalizeBotsSettings({ recordAiExchanges: true, recordAiMetrics: false }))
    await manager.api.prompt(bot.id, 'Second prompt with metrics off and full capture on')
    await new Promise((r) => setTimeout(r, 80))

    expect(await manager.api.listAiExchanges(bot.id)).toHaveLength(1)
    const dash2 = await manager.api.getMetricsDashboard({ from: Date.now() - 60_000, to: Date.now() + 60_000 })
    expect(dash2.kpis.requestCount).toBe(1) // Existing metric preserved, new prompt not added!
    expect(dash2.recordingEnabled).toBe(false)
  })

  it('propagates lineage across message_bot, sub-bot settle, steer, and queued user vs system prompts, and handles degraded DB gracefully', async () => {
    const botsDir = makeTempDir('opengit-bots-delegation-lineage-')
    const sessionsByBot = new Map<string, {
      listeners: Set<(event: AgentChatSessionEvent) => void>
      traceSink?: Parameters<AiBackend['createChatSession']>[0]['traceSink']
      promptDelay?: () => Promise<void>
      onPrompt?: (msg: string) => Promise<void> | void
      steers: string[]
    }>()
    let betaBotId = ''
    let subBotId = ''
    const pendingGate: { resolve: (() => void) | null } = { resolve: null }

    const fakeBackend: AiBackend = {
      listCatalogProviders: async () => [],
      listAvailableModels: async () => [{ provider: 'anthropic', id: 'claude-sonnet', name: 'Claude', images: true }],
      listChatModels: async () => [{ provider: 'anthropic', id: 'claude-sonnet', name: 'Claude', images: true }],
      resolveModel: async () => ({ provider: 'anthropic', id: 'claude-sonnet', name: 'Claude', images: true }),
      complete: async () => ({
        text: 'ok',
        model: { provider: 'anthropic', id: 'claude-sonnet', name: 'Claude', images: true },
      }),
      runReadOnlyTask: async () => ({
        text: 'ok',
        model: { provider: 'anthropic', id: 'claude-sonnet', name: 'Claude', images: true },
      }),
      syncSettings: async () => undefined,
      shutdown: () => undefined,
      createChatSession: async (opts) => {
        const listeners = new Set<(event: AgentChatSessionEvent) => void>()
        const key = opts.sessionId ?? opts.cwd
        const entry = {
          listeners,
          traceSink: opts.traceSink,
          steers: [] as string[],
        }
        sessionsByBot.set(key, entry)
        const emitEv = (ev: AgentChatSessionEvent) => {
          for (const l of listeners) l(ev)
        }
        let streaming = false
        const handle: AgentChatSessionHandle = {
          model: { provider: 'anthropic', id: 'claude-sonnet', name: 'Claude', images: true },
          get isStreaming() {
            return streaming
          },
          subscribe: (l) => {
            listeners.add(l)
            return () => listeners.delete(l)
          },
          prepareAttachments: async () => ({ text: '', images: [], shown: [] }),
          prompt: async (msg) => {
            streaming = true
            try {
              const started = Date.now()
              if (msg.includes('HOLD_FOR_STEER')) {
                await new Promise<void>((resolve) => {
                  pendingGate.resolve = resolve
                })
              }
              if (msg.includes('DELEGATE_TO_BETA') && betaBotId) {
                const msgBotTool = opts.customTools?.find((t) => t.name === 'message_bot')
                if (msgBotTool) {
                  emitEv({ type: 'tool_start', id: 'tc-msg-beta', name: 'message_bot', summary: 'Beta' })
                  const res = await msgBotTool.execute({ botId: betaBotId, text: 'Check status for Alpha' })
                  emitEv({ type: 'tool_end', id: 'tc-msg-beta', isError: Boolean(res.isError), output: res.text })
                }
              }
              if (msg.includes('DELEGATE_TO_SUB') && subBotId) {
                const postTeamTool = opts.customTools?.find((t) => t.name === 'post_team_message')
                if (postTeamTool) {
                  emitEv({ type: 'tool_start', id: 'tc-msg-sub', name: 'post_team_message', summary: 'WorkerSub' })
                  const res = await postTeamTool.execute({ text: `@${subBotId} Do sub task and report back` })
                  emitEv({ type: 'tool_end', id: 'tc-msg-sub', isError: Boolean(res.isError), output: res.text })
                }
              }
              if (msg.includes('Do sub task and report back')) {
                const respondTeamTool = opts.customTools?.find((t) => t.name === 'respond_to_team_message')
                if (respondTeamTool) {
                  await respondTeamTool.execute({ noResponse: true })
                }
              }
              entry.traceSink?.recordExchange({
                source: 'chat',
                sessionId: opts.sessionId ?? null,
                provider: 'anthropic',
                model: 'claude-sonnet',
                api: 'anthropic-messages',
                reasoningLevel: 'off',
                status: 'ok',
                createdAt: started,
                completedAt: started + 80,
                durationMs: 80,
                httpStatuses: [{ attempt: 1, status: 200, at: started + 80 }],
                canonicalContext: { messages: [{ role: 'user', content: msg }] },
                providerPayload: { messages: [{ role: 'user', content: msg }] },
                response: {
                  role: 'assistant',
                  content: [{ type: 'text', text: `Reply to ${msg.slice(0, 20)}` }],
                  usage: { input: 100, output: 40, cacheRead: 0, cacheWrite: 0, totalTokens: 140 },
                },
                error: null,
                activeOrigin: entry.traceSink?.getActiveOrigin?.() ?? null,
                activeLineage: entry.traceSink?.getActiveLineage?.() ?? null,
                modelPricing: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
              })
              emitEv({ type: 'text', delta: 'ok' })
              emitEv({ type: 'message_end' })
              emitEv({ type: 'settled', aborted: false })
            } finally {
              streaming = false
            }
          },
          steer: async (msg) => {
            entry.steers.push(msg)
            emitEv({ type: 'steer_delivered' })
          },
          abort: async () => undefined,
          setModel: async () => ({ provider: 'anthropic', id: 'claude-sonnet', name: 'Claude', images: true }),
          syncModel: async () => undefined,
          dispose: () => undefined,
        }
        return handle
      },
    }

    const manager = createBotsApi({
      backend: fakeBackend,
      dataDir: () => botsDir,
      emitEvent: () => undefined,
      initialBotsSettings: {
        ...DEFAULT_BOTS_SETTINGS,
        recordAiExchanges: false,
        recordAiMetrics: true,
      },
    })
    cleanups.push(() => manager.shutdown())
    await manager.ready

    const alpha = await manager.api.create({ name: 'Alpha', about: 'Coordinator' })
    const beta = await manager.api.create({ name: 'Beta', about: 'Worker' })
    const workerSub = await manager.api.create({ name: 'WorkerSub', about: 'Sub worker', parentBotId: alpha.id })
    betaBotId = beta.id
    subBotId = workerSub.id

    // 1. Alpha -> message_bot -> Beta shares traceId and creates parent->child edge
    await manager.api.prompt(alpha.id, 'DELEGATE_TO_BETA please')
    await new Promise((r) => setTimeout(r, 150))

    const tracesAfterMsg = await manager.api.listMetricsTraces({
      from: Date.now() - 60_000,
      to: Date.now() + 60_000,
    })
    expect(tracesAfterMsg.traces.length).toBe(1)
    const msgTrace = await manager.api.getMetricsTraceDetail(tracesAfterMsg.traces[0].traceId)
    expect(msgTrace?.roots).toHaveLength(1)
    expect(msgTrace?.roots[0].botId).toBe(alpha.id)
    expect(msgTrace?.roots[0].children.some((c) => c.botId === beta.id && c.causeKind === 'bot_message')).toBe(true)
    expect(msgTrace?.roots[0].directTokens).toBe(140)
    expect(msgTrace?.roots[0].inclusiveTokens).toBe(280)

    // 2. Steer keeps active turn's traceId/turnId and increments steerCount, while queued user prompt starts a new root trace
    const holdPromise = manager.api.prompt(alpha.id, 'HOLD_FOR_STEER')
    await new Promise((r) => setTimeout(r, 50))
    const activeBeforeSteer = manager.getActiveTurnLineage(alpha.id)
    expect(activeBeforeSteer).not.toBeNull()
    await manager.api.prompt(alpha.id, 'Focus on details')
    const openDuringHold = await manager.api.open(alpha.id)
    const steerQueueId = openDuringHold.transcript.queued?.find((q) => q.text.includes('Focus on details'))?.id
    expect(steerQueueId).toBeTruthy()
    await manager.api.steerQueued(alpha.id, steerQueueId!)
    const activeAfterSteer = manager.getActiveTurnLineage(alpha.id)
    expect(activeAfterSteer?.traceId).toBe(activeBeforeSteer?.traceId)
    expect(activeAfterSteer?.turnId).toBe(activeBeforeSteer?.turnId)
    // Queue a user follow-up while busy -> must create a NEW root trace after settle
    await manager.api.prompt(alpha.id, 'Queued user prompt')
    pendingGate.resolve?.()
    await holdPromise
    await new Promise((r) => setTimeout(r, 150))

    const steerTrace = await manager.api.getMetricsTraceDetail(activeBeforeSteer!.traceId)
    expect(steerTrace?.roots[0].steerCount).toBe(1)
    const tracesAfterQueue = await manager.api.listMetricsTraces({
      from: Date.now() - 60_000,
      to: Date.now() + 60_000,
    })
    // Now 3 distinct root traces: DELEGATE_TO_BETA, HOLD_FOR_STEER, Queued user prompt
    expect(tracesAfterQueue.traces.length).toBe(3)

    // 3. Sub-bot message + settle notification links parent turn -> child turn -> parent sub_bot_settle turn under same traceId
    await manager.api.prompt(alpha.id, 'DELEGATE_TO_SUB')
    await new Promise((r) => setTimeout(r, 250))
    const tracesAfterSub = await manager.api.listMetricsTraces({
      from: Date.now() - 60_000,
      to: Date.now() + 60_000,
    })
    expect(tracesAfterSub.traces.length).toBe(4)
    const subTraceDetail = await manager.api.getMetricsTraceDetail(tracesAfterSub.traces[0].traceId)
    const allSubTurns: Array<{ botName: string; causeKind: string; delegationDepth: number }> = []
    const walk = (n: NonNullable<typeof subTraceDetail>['roots'][number]) => {
      allSubTurns.push({ botName: n.botName, causeKind: n.causeKind, delegationDepth: n.delegationDepth })
      for (const ch of n.children) walk(ch)
    }
    for (const r of subTraceDetail?.roots ?? []) walk(r)
    expect(allSubTurns.some((t) => t.botName === 'WorkerSub' && t.causeKind === 'bot_message')).toBe(true)
    expect(allSubTurns.some((t) => t.botName === 'Alpha' && t.causeKind === 'sub_bot_settle')).toBe(true)

    // 4. Degraded DB handling: corrupt bots.sqlite so openBotsDb fails -> metrics endpoints never throw and report degraded=true
    const corruptDir = makeTempDir('opengit-bots-degraded-metrics-')
    writeFileSync(path.join(corruptDir, 'bots.sqlite'), 'NOT_A_VALID_SQLITE_HEADER_12345')
    const degradedManager = createBotsApi({
      backend: fakeBackend,
      dataDir: () => corruptDir,
      emitEvent: () => undefined,
    })
    cleanups.push(() => degradedManager.shutdown())
    await degradedManager.ready

    const degradedDash = await degradedManager.api.getMetricsDashboard({
      from: Date.now() - 60_000,
      to: Date.now() + 60_000,
    })
    expect(degradedDash.degraded).toBe(true)
    expect(degradedDash.kpis.requestCount).toBe(0)
    const degradedTraces = await degradedManager.api.listMetricsTraces({
      from: Date.now() - 60_000,
      to: Date.now() + 60_000,
    })
    expect(degradedTraces.degraded).toBe(true)
    expect(degradedTraces.traces).toEqual([])
    expect(await degradedManager.api.getMetricsTraceDetail('nonexistent')).toBeNull()
  })
})
