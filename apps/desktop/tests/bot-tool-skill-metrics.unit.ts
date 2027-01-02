import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BOT_METRICS_MAX_OFFERED_TOOLS_PER_TURN,
  BOT_METRICS_RAW_RETENTION_MS,
  BOT_METRICS_ROLLUP_RETENTION_MS,
  classifyToolErrorCategory,
  extractOfferedToolNamesFromPayload,
  extractSkillUsageMetrics,
  formatMetricToolDisplayName,
  normalizeMetricToolName,
  normalizeOfferedToolNames,
  parseSkillToolCallInput,
} from '../src/shared/botMetrics'
import type { AgentChatSessionEvent, AgentChatSessionHandle, AiBackend, AiExchangeTraceSink } from '../src/main/aiBackend'
import { createBotsApi } from '../src/main/bots'
import { BOTS_MIGRATIONS, BOTS_SCHEMA_VERSION, openBotsDb } from '../src/main/botsDb'
import { migrateDatabase } from '../src/main/db/migrator'
import { configureSqliteConnection, openSqliteConnection } from '../src/main/db/sqlite'
import { createEventBus } from '../src/main/events'

const tempDirs: string[] = []
const cleanups: Array<() => void> = []

function makeTempDir(prefix = 'opengit-tool-skill-metrics-'): string {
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

describe('shared tool & skill metrics normalization and privacy helpers', () => {
  it('normalizes, deduplicates, sorts, and bounds offered tool names without schemas or descriptions', () => {
    const fromOpenAi = extractOfferedToolNamesFromPayload({
      model: 'gpt-test',
      tools: [
        { type: 'function', function: { name: 'write', description: 'SECRET DESCRIPTION', parameters: { type: 'object' } } },
        { type: 'function', function: { name: 'bash', description: 'SECRET SHELL' } },
        { type: 'function', function: { name: 'write' } },
        { name: 'mcp__github__list_issues', description: 'Anthropic-style tool' },
      ],
    })
    expect(fromOpenAi).toEqual(['bash', 'mcp__github__list_issues', 'write'])

    const hugeList = Array.from({ length: BOT_METRICS_MAX_OFFERED_TOOLS_PER_TURN + 50 }, (_, i) =>
      `tool_${String(i).padStart(4, '0')}`,
    )
    const bounded = normalizeOfferedToolNames(hugeList)
    expect(bounded.length).toBe(BOT_METRICS_MAX_OFFERED_TOOLS_PER_TURN)
    expect(bounded[0]).toBe('tool_0000')

    expect(normalizeMetricToolName('  read\x00\n  ')).toBe('read')
    expect(normalizeMetricToolName('   ')).toBeNull()
    expect(formatMetricToolDisplayName('mcp__my_server__search_docs')).toEqual({
      displayName: 'my_server/search_docs',
      mcpServer: 'my_server',
    })
  })

  it('classifies tool error categories strictly into bounded allowlisted tokens (no raw error payloads)', () => {
    expect(classifyToolErrorCategory('ok', 'anything')).toBeNull()
    expect(classifyToolErrorCategory('denied', 'secret token ghp_123456')).toBe('user_denied')
    expect(classifyToolErrorCategory('aborted', 'secret token ghp_123456')).toBe('aborted')
    expect(classifyToolErrorCategory('blocked', 'Tool "bash" is not available in read-only mode.')).toBe('read_only')
    expect(classifyToolErrorCategory('blocked', 'MCP tool "mcp__x__y" belongs to a server that is not enabled or assigned')).toBe('mcp_unassigned')
    expect(classifyToolErrorCategory('blocked', 'Communication depth limit (5) reached.')).toBe('communication_limit')
    expect(classifyToolErrorCategory('error', 'Bearer sk-secret-9999999 timed out after 30000ms')).toBe('timeout')
    expect(classifyToolErrorCategory('error', 'ENOENT: /Users/alice/secret.env not found')).toBe('not_found')
    expect(classifyToolErrorCategory('error', 'weird error with sk-ant-secret-key', { timedOut: true })).toBe('timeout')
    expect(classifyToolErrorCategory('error', 'weird error', { runtimeUnavailable: true })).toBe('runtime_unavailable')
    expect(classifyToolErrorCategory('error', 'weird error', { concurrencyLimited: true })).toBe('concurrency_limit')
    const generic = classifyToolErrorCategory('error', 'API_KEY=ghp_supersecret12345 failed unexpectedly')
    expect(generic).toBe('execution_error')
    expect(generic).not.toContain('supersecret')
  })

  it('parses skill tool inputs using allowlisted identifiers only (never stores query text, instructions, or args)', () => {
    const listFiltered = parseSkillToolCallInput('list_skills', { query: 'SUPER_SECRET_SEARCH_QUERY', limit: 10 })
    expect(listFiltered).toEqual({ action: 'list_skills', queryFiltered: true })
    expect(JSON.stringify(listFiltered)).not.toContain('SUPER_SECRET_SEARCH_QUERY')

    const listRecent = parseSkillToolCallInput('list_skills', { query: '   ' })
    expect(listRecent).toEqual({ action: 'list_skills', queryFiltered: false })

    const getByName = parseSkillToolCallInput('get_skill', { name: 'deploy-checklist' })
    expect(getByName).toEqual({ action: 'get_skill', requestedSkillId: null, requestedSkillName: 'deploy-checklist' })

    const scriptCall = parseSkillToolCallInput('run_skill_script', {
      skill: 'release-tools',
      script: 'nested/dir/publish.py',
      args: ['--token', 'ghp_NEVER_STORE_ME'],
    })
    expect(scriptCall).toEqual({
      action: 'run_skill_script',
      requestedSkillId: null,
      requestedSkillName: 'release-tools',
      requestedScriptName: 'publish.py',
    })
    expect(JSON.stringify(scriptCall)).not.toContain('NEVER_STORE_ME')

    const addCall = parseSkillToolCallInput('add_skill', {
      name: 'secret-skill',
      description: 'SECRET_DESC_TEXT',
      content: 'SECRET_INSTRUCTIONS_MARKDOWN',
    })
    expect(addCall).toEqual({ action: 'add_skill', requestedSkillName: 'secret-skill' })
    expect(JSON.stringify(addCall)).not.toContain('SECRET_DESC_TEXT')
    expect(JSON.stringify(addCall)).not.toContain('SECRET_INSTRUCTIONS_MARKDOWN')
  })

  it('extracts accurate skill usage outcomes for list_skills, get_skill, run_skill_script, and management tools', () => {
    const found = extractSkillUsageMetrics({
      toolName: 'get_skill',
      toolStatus: 'ok',
      parsedInput: parseSkillToolCallInput('get_skill', { name: 'deploy' }),
      resultDetails: {
        found: true,
        skill: { id: 42, name: 'deploy', description: 'DO_NOT_STORE', content: 'DO_NOT_STORE_CONTENT' },
      },
      durationMs: 12,
    })
    expect(found).toMatchObject({
      action: 'get_skill',
      skillId: 42,
      skillName: 'deploy',
      targetKey: 'id:42',
      resolved: true,
      outcome: 'found',
      durationMs: 12,
    })
    expect(JSON.stringify(found)).not.toContain('DO_NOT_STORE')

    const miss = extractSkillUsageMetrics({
      toolName: 'get_skill',
      toolStatus: 'error',
      parsedInput: parseSkillToolCallInput('get_skill', { name: 'missing-skill' }),
      resultDetails: { found: false },
      durationMs: 5,
    })
    expect(miss).toMatchObject({
      action: 'get_skill',
      skillId: null,
      skillName: 'missing-skill',
      targetKey: 'miss:name:missing-skill',
      resolved: false,
      outcome: 'not_found',
    })

    const timedOutScript = extractSkillUsageMetrics({
      toolName: 'run_skill_script',
      toolStatus: 'error',
      parsedInput: parseSkillToolCallInput('run_skill_script', { skill: 'deploy', script: 'run.sh', args: ['secret'] }),
      resultDetails: {
        ok: false,
        skillId: 42,
        skillName: 'deploy',
        scriptName: 'run.sh',
        runtime: 'bash',
        timedOut: true,
        durationMs: 30_000,
        stdout: 'SECRET_STDOUT',
      },
      durationMs: 30_010,
    })
    expect(timedOutScript).toMatchObject({
      action: 'run_skill_script',
      skillId: 42,
      skillName: 'deploy',
      targetKey: 'id:42',
      resolved: true,
      scriptName: 'run.sh',
      scriptRuntime: 'bash',
      outcome: 'timedOut',
      durationMs: 30_000,
    })
    expect(JSON.stringify(timedOutScript)).not.toContain('SECRET_STDOUT')

    const blockedScript = extractSkillUsageMetrics({
      toolName: 'run_skill_script',
      toolStatus: 'blocked',
      parsedInput: parseSkillToolCallInput('run_skill_script', { skill: 'deploy', script: 'run.sh' }),
      durationMs: 1,
    })
    expect(blockedScript?.outcome).toBe('blocked')
  })
})

describe('bots.sqlite migration v22 -> v23', () => {
  it('migrates cleanly from v22 to v23, preserving existing v22 data and creating all required tables and indexes', () => {
    const dir = makeTempDir('opengit-v22-v23-')
    const dbPath = path.join(dir, 'bots.sqlite')

    // Build a real v22 database first
    const raw = openSqliteConnection(dbPath)
    configureSqliteConnection(raw)
    migrateDatabase(raw, {
      name: 'bots',
      filePath: dbPath,
      migrations: BOTS_MIGRATIONS.filter((m) => m.version <= 22),
      maxKnownVersion: 22,
    })
    const t0 = 1_700_000_000_000
    raw
      .prepare(
        `INSERT INTO bots (id, name, created_at, updated_at, about) VALUES ('bot-a', 'Alpha', ?, ?, 'helper')`,
      )
      .run(t0, t0)
    raw
      .prepare(
        `INSERT INTO bot_traces (trace_id, root_bot_id, root_bot_name, trigger_kind, root_cause_kind, started_at, created_at, updated_at)
         VALUES ('tr-1', 'bot-a', 'Alpha', 'user', 'user_prompt', ?, ?, ?)`,
      )
      .run(t0, t0, t0)
    raw.close()

    // Now open with current schema (v23)
    const db = openBotsDb(dbPath)
    cleanups.push(() => db.close())

    expect(BOTS_SCHEMA_VERSION).toBe(43)
    expect(db.getSchemaVersion()).toBe(43)
    expect(db.getBot('bot-a')?.name).toBe('Alpha')

    const checkRaw = openSqliteConnection(dbPath)
    cleanups.push(() => checkRaw.close())

    const tables = checkRaw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((r) => String(r.name))
    expect(tables).toContain('bot_tool_call_metrics')
    expect(tables).toContain('bot_turn_offered_tools')
    expect(tables).toContain('bot_tool_metrics_rollups')
    expect(tables).toContain('bot_skill_usage_metrics')
    expect(tables).toContain('bot_skill_metrics_rollups')

    const indexes = checkRaw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
      .all()
      .map((r) => String(r.name))
    for (const required of [
      'idx_bot_tool_calls_bot_created',
      'idx_bot_tool_calls_tool_created',
      'idx_bot_tool_calls_turn',
      'idx_bot_tool_calls_trace',
      'idx_bot_tool_calls_created',
      'idx_bot_offered_tools_bot_created',
      'idx_bot_offered_tools_tool_created',
      'idx_bot_offered_tools_turn',
      'idx_bot_offered_tools_trace',
      'idx_bot_offered_tools_created',
      'idx_bot_tool_rollups_gran_bucket',
      'idx_bot_tool_rollups_tool_bucket',
      'idx_bot_tool_rollups_bot_bucket',
      'idx_bot_skill_usage_bot_created',
      'idx_bot_skill_usage_skill_created',
      'idx_bot_skill_usage_target_created',
      'idx_bot_skill_usage_action_created',
      'idx_bot_skill_usage_turn',
      'idx_bot_skill_usage_trace',
      'idx_bot_skill_usage_created',
      'idx_bot_skill_rollups_gran_bucket',
      'idx_bot_skill_rollups_bot_bucket',
      'idx_bot_skill_rollups_target',
    ]) {
      expect(indexes).toContain(required)
    }
  })
})

describe('BotMetricsStore tool & skill analytics queries, idempotency, retention, and rollups', () => {
  it('computes per-tool KPIs, statuses, latency avg/p95, offered-never-called vs not-offered vs not-called-in-range, time series, filters, and period comparisons without double counting', () => {
    const dir = makeTempDir('opengit-tool-queries-')
    const db = openBotsDb(path.join(dir, 'bots.sqlite'))
    cleanups.push(() => db.close())

    const DAY = 24 * 60 * 60 * 1_000
    const baseDay = Date.UTC(2026, 11, 20, 12, 0, 0)
    const prevDay = baseDay - 2 * DAY

    db.insertBot({
      id: 'bot-a',
      name: 'Alpha',
      parentBotId: null,
      groupId: null,
      createdAt: prevDay,
      updatedAt: prevDay,
      about: '',
      model: null,
      reasoningEffort: null,
      settings: { showThinkingAndTools: false },
      mcpServers: [],
      piSessionFile: null,
      greeted: false,
      lastMessage: null,
      lastMessageAt: null,
      unread: 0,
      pinned: false,
      avatarKind: 'emoji',
      avatarColor: 'blue',
      avatarEmoji: '🤖',
      avatarImageVersion: null,
    })
    db.insertBot({
      id: 'bot-b',
      name: 'Beta',
      parentBotId: null,
      groupId: null,
      createdAt: prevDay,
      updatedAt: prevDay,
      about: '',
      model: null,
      reasoningEffort: null,
      settings: { showThinkingAndTools: false },
      mcpServers: [],
      piSessionFile: null,
      greeted: false,
      lastMessage: null,
      lastMessageAt: null,
      unread: 0,
      pinned: false,
      avatarKind: 'emoji',
      avatarColor: 'green',
      avatarEmoji: '⚡',
      avatarImageVersion: null,
    })

    // Prior period: `write` was called once in prevDay (so in current range it is "not called in range", NOT "never called all-time"!)
    db.metrics.startTurn({
      turnId: 'turn-prev-1',
      traceId: 'trace-prev-1',
      parentTurnId: null,
      botId: 'bot-a',
      botName: 'Alpha',
      causeKind: 'user_prompt',
      triggerKind: 'user',
      delegationDepth: 0,
      startedAt: prevDay,
    })
    db.metrics.recordTurnOfferedTools({
      turnId: 'turn-prev-1',
      traceId: 'trace-prev-1',
      botId: 'bot-a',
      botName: 'Alpha',
      tools: [
        { toolName: 'read', category: 'sandbox', source: 'builtin', mutating: false },
        { toolName: 'write', category: 'sandbox', source: 'builtin', mutating: true },
        { toolName: 'edit', category: 'sandbox', source: 'builtin', mutating: true },
      ],
      provider: 'openai',
      model: 'gpt-4o',
      createdAt: prevDay,
    })
    db.metrics.recordToolCallMetric({
      callId: 'turn-prev-1:c1',
      turnId: 'turn-prev-1',
      traceId: 'trace-prev-1',
      botId: 'bot-a',
      botName: 'Alpha',
      toolName: 'write',
      category: 'sandbox',
      source: 'builtin',
      mutating: true,
      status: 'ok',
      durationMs: 50,
      provider: 'openai',
      model: 'gpt-4o',
      createdAt: prevDay + 100,
    })

    // Current period: Turn 1 (Alpha) & Turn 2 (Beta)
    db.metrics.startTurn({
      turnId: 'turn-cur-1',
      traceId: 'trace-cur-1',
      parentTurnId: null,
      botId: 'bot-a',
      botName: 'Alpha',
      causeKind: 'user_prompt',
      triggerKind: 'user',
      delegationDepth: 0,
      startedAt: baseDay,
    })
    // Record offered tools twice for same turn -> idempotent, counted once!
    const offeredRes1 = db.metrics.recordTurnOfferedTools({
      turnId: 'turn-cur-1',
      traceId: 'trace-cur-1',
      botId: 'bot-a',
      botName: 'Alpha',
      tools: [
        { toolName: 'read', category: 'sandbox', source: 'builtin', mutating: false },
        { toolName: 'write', category: 'sandbox', source: 'builtin', mutating: true },
        { toolName: 'edit', category: 'sandbox', source: 'builtin', mutating: true },
        { toolName: 'bash', category: 'sandbox', source: 'builtin', mutating: true },
        { toolName: 'mcp__github__search_code', category: 'mcp', source: 'mcp', mutating: false },
      ],
      provider: 'openai',
      model: 'gpt-4o',
      createdAt: baseDay,
    })
    const offeredRes2 = db.metrics.recordTurnOfferedTools({
      turnId: 'turn-cur-1',
      traceId: 'trace-cur-1',
      botId: 'bot-a',
      botName: 'Alpha',
      tools: [
        { toolName: 'read', category: 'sandbox', source: 'builtin', mutating: false },
        { toolName: 'edit', category: 'sandbox', source: 'builtin', mutating: true },
      ],
      provider: 'openai',
      model: 'gpt-4o',
      createdAt: baseDay + 500,
    })
    expect(offeredRes1.insertedCount).toBe(5)
    expect(offeredRes2.insertedCount).toBe(0)

    // Tool calls in current period with all 5 statuses + duplicate idempotency check
    const c1 = db.metrics.recordToolCallMetric({
      callId: 'turn-cur-1:call-1',
      turnId: 'turn-cur-1',
      traceId: 'trace-cur-1',
      botId: 'bot-a',
      botName: 'Alpha',
      toolName: 'read',
      category: 'sandbox',
      source: 'builtin',
      mutating: false,
      status: 'ok',
      durationMs: 100,
      provider: 'openai',
      model: 'gpt-4o',
      createdAt: baseDay + 1_000,
    })
    const c1Dup = db.metrics.recordToolCallMetric({
      callId: 'turn-cur-1:call-1',
      turnId: 'turn-cur-1',
      traceId: 'trace-cur-1',
      botId: 'bot-a',
      botName: 'Alpha',
      toolName: 'read',
      category: 'sandbox',
      source: 'builtin',
      mutating: false,
      status: 'ok',
      durationMs: 100,
      provider: 'openai',
      model: 'gpt-4o',
      createdAt: baseDay + 1_000,
    })
    expect(c1.inserted).toBe(true)
    expect(c1Dup.inserted).toBe(false)

    db.metrics.recordToolCallMetric({
      callId: 'turn-cur-1:call-2',
      turnId: 'turn-cur-1',
      traceId: 'trace-cur-1',
      botId: 'bot-a',
      botName: 'Alpha',
      toolName: 'bash',
      category: 'sandbox',
      source: 'builtin',
      mutating: true,
      status: 'error',
      errorCategory: 'execution_error',
      durationMs: 400,
      provider: 'openai',
      model: 'gpt-4o',
      createdAt: baseDay + 2_000,
    })
    db.metrics.recordToolCallMetric({
      callId: 'turn-cur-1:call-3',
      turnId: 'turn-cur-1',
      traceId: 'trace-cur-1',
      botId: 'bot-a',
      botName: 'Alpha',
      toolName: 'bash',
      category: 'sandbox',
      source: 'builtin',
      mutating: true,
      status: 'denied',
      errorCategory: 'user_denied',
      durationMs: 20,
      provider: 'openai',
      model: 'gpt-4o',
      createdAt: baseDay + 3_000,
    })
    db.metrics.recordToolCallMetric({
      callId: 'turn-cur-1:call-4',
      turnId: 'turn-cur-1',
      traceId: 'trace-cur-1',
      botId: 'bot-a',
      botName: 'Alpha',
      toolName: 'mcp__github__search_code',
      category: 'mcp',
      source: 'mcp',
      mutating: false,
      status: 'ok',
      durationMs: 250,
      provider: 'openai',
      model: 'gpt-4o',
      createdAt: baseDay + 4_000,
    })

    // Turn 2 (Beta, delegated)
    db.metrics.startTurn({
      turnId: 'turn-cur-2',
      traceId: 'trace-cur-1',
      parentTurnId: 'turn-cur-1',
      parentBotId: 'bot-a',
      parentBotName: 'Alpha',
      botId: 'bot-b',
      botName: 'Beta',
      causeKind: 'bot_message',
      triggerKind: 'user',
      delegationDepth: 1,
      startedAt: baseDay + 5_000,
    })
    db.metrics.recordToolCallMetric({
      callId: 'turn-cur-2:call-1',
      turnId: 'turn-cur-2',
      traceId: 'trace-cur-1',
      botId: 'bot-b',
      botName: 'Beta',
      toolName: 'read',
      category: 'sandbox',
      source: 'builtin',
      mutating: false,
      status: 'aborted',
      errorCategory: 'aborted',
      durationMs: 30,
      provider: 'anthropic',
      model: 'claude-3-7',
      causeKind: 'bot_message',
      triggerKind: 'user',
      delegationDepth: 1,
      parentBotId: 'bot-a',
      createdAt: baseDay + 6_000,
    })
    db.metrics.recordToolCallMetric({
      callId: 'turn-cur-2:call-2',
      turnId: 'turn-cur-2',
      traceId: 'trace-cur-1',
      botId: 'bot-b',
      botName: 'Beta',
      toolName: 'message_bot',
      category: 'communication',
      source: 'custom',
      mutating: false,
      status: 'blocked',
      errorCategory: 'communication_limit',
      durationMs: 5,
      provider: 'anthropic',
      model: 'claude-3-7',
      causeKind: 'bot_message',
      triggerKind: 'user',
      delegationDepth: 1,
      parentBotId: 'bot-a',
      createdAt: baseDay + 7_000,
    })

    const knownTools = [
      { toolName: 'read', category: 'sandbox', source: 'builtin' as const, mutating: false },
      { toolName: 'write', category: 'sandbox', source: 'builtin' as const, mutating: true },
      { toolName: 'edit', category: 'sandbox', source: 'builtin' as const, mutating: true },
      { toolName: 'bash', category: 'sandbox', source: 'builtin' as const, mutating: true },
      { toolName: 'powershell', category: 'sandbox', source: 'builtin' as const, mutating: true },
      { toolName: 'message_bot', category: 'communication', source: 'custom' as const, mutating: false },
      { toolName: 'mcp__github__search_code', category: 'mcp', source: 'mcp' as const, mutating: false },
    ]

    const dash = db.metrics.queryToolsDashboard(
      {
        from: baseDay - 1_000,
        to: baseDay + DAY,
        bucket: 'day',
        groupBy: 'outcome',
        compare: { mode: 'custom', from: prevDay - 1_000, to: prevDay + DAY },
      },
      { knownTools },
    )

    expect(dash.degraded).toBe(false)
    expect(dash.kpis.totalCalls).toBe(6)
    expect(dash.kpis.distinctToolsUsed).toBe(4) // read, bash, mcp__github__search_code, message_bot
    expect(dash.kpis.okCount).toBe(2)
    expect(dash.kpis.errorCount).toBe(1)
    expect(dash.kpis.deniedCount).toBe(1)
    expect(dash.kpis.blockedCount).toBe(1)
    expect(dash.kpis.abortedCount).toBe(1)
    expect(dash.kpis.errorDeniedRate).toBeCloseTo(2 / 6, 5)
    expect(dash.kpis.turnCount).toBe(2)
    expect(dash.kpis.callsPerTurn).toBeCloseTo(3, 5)
    expect(dash.kpis.p95DurationMs).toBe(400)

    // Unused-tool distinctions!
    // - `edit`: offered in range (1 turn), 0 calls in range, 0 calls all-time -> offeredNeverCalled = true
    const editRow = dash.tools.find((r) => r.toolName === 'edit')!
    expect(editRow.offeredTurns).toBe(1)
    expect(editRow.calls).toBe(0)
    expect(editRow.offeredNeverCalled).toBe(true)
    expect(editRow.notCalledInRange).toBe(true)
    expect(editRow.neverCalledAllTime).toBe(true)
    expect(editRow.notOfferedInRange).toBe(false)

    // - `write`: offered in range (1 turn), 0 calls in range, 1 call in prior period -> NOT offeredNeverCalled, IS notCalledInRange!
    const writeRow = dash.tools.find((r) => r.toolName === 'write')!
    expect(writeRow.offeredTurns).toBe(1)
    expect(writeRow.calls).toBe(0)
    expect(writeRow.offeredNeverCalled).toBe(false)
    expect(writeRow.notCalledInRange).toBe(true)
    expect(writeRow.neverCalledAllTime).toBe(false)
    expect(writeRow.allTimeCalls).toBe(1)

    // - `powershell`: 0 offered turns in range, 0 calls -> notOfferedInRange = true, neverCalledAllTime = true
    const psRow = dash.tools.find((r) => r.toolName === 'powershell')!
    expect(psRow.offeredTurns).toBe(0)
    expect(psRow.calls).toBe(0)
    expect(psRow.notOfferedInRange).toBe(true)
    expect(psRow.offeredNeverCalled).toBe(false)
    expect(psRow.neverCalledAllTime).toBe(true)

    expect(dash.unused.offeredNeverCalledAllTime.map((r) => r.toolName)).toEqual(['edit'])
    expect(dash.unused.offeredNotCalledInRange.map((r) => r.toolName).sort()).toEqual(['edit', 'write'])
    expect(dash.unused.notOfferedInRange.map((r) => r.toolName)).toEqual(['powershell'])

    // Unique bots for `read` = 2 (Alpha + Beta)
    const readRow = dash.tools.find((r) => r.toolName === 'read')!
    expect(readRow.uniqueBots).toBe(2)

    // MCP display name formatting
    const mcpRow = dash.tools.find((r) => r.toolName === 'mcp__github__search_code')!
    expect(mcpRow.displayName).toBe('github/search_code')
    expect(mcpRow.mcpServer).toBe('github')
    expect(mcpRow.category).toBe('mcp')

    // Period comparison deltas (current 6 calls vs previous 1 call -> +5 / +500%)
    expect(dash.comparison).not.toBeNull()
    expect(dash.comparison!.kpis.totalCalls).toBe(1)
    expect(dash.comparison!.deltas.totalCalls.absolute).toBe(5)
    expect(dash.comparison!.deltas.totalCalls.percent).toBeCloseTo(5, 5)

    // Multi-dimensional filter (by botIds = ['bot-b'], delegationDepth = 1)
    const betaOnly = db.metrics.queryToolsDashboard(
      {
        from: baseDay - 1_000,
        to: baseDay + DAY,
        botIds: ['bot-b'],
        delegationDepth: 1,
      },
      { knownTools },
    )
    expect(betaOnly.kpis.totalCalls).toBe(2)
    expect(betaOnly.tools.find((r) => r.toolName === 'bash')?.calls).toBe(0)
  })

  it('tracks skill lookups, list_skills, run_skill_script outcomes, never-looked-up skills, deleted/renamed history, and unresolved misses', () => {
    const dir = makeTempDir('opengit-skill-queries-')
    const db = openBotsDb(path.join(dir, 'bots.sqlite'))
    cleanups.push(() => db.close())

    const DAY = 24 * 60 * 60 * 1_000
    const baseDay = Date.UTC(2026, 11, 22, 10, 0, 0)

    db.insertBot({
      id: 'bot-a',
      name: 'Alpha',
      parentBotId: null,
      groupId: null,
      createdAt: baseDay - DAY,
      updatedAt: baseDay - DAY,
      about: '',
      model: null,
      reasoningEffort: null,
      settings: { showThinkingAndTools: false },
      mcpServers: [],
      piSessionFile: null,
      greeted: false,
      lastMessage: null,
      lastMessageAt: null,
      unread: 0,
      pinned: false,
      avatarKind: 'emoji',
      avatarColor: 'blue',
      avatarEmoji: '🤖',
      avatarImageVersion: null,
    })

    // Create 3 skills:
    // 1. `deploy-v1` (will be renamed to `deploy-v2` after a lookup!)
    // 2. `legacy-skill` (will be deleted after a lookup!)
    // 3. `unused-skill` (never looked up!)
    const deploySkill = db.upsertKnowledge('bot-a', {
      kind: 'skill',
      name: 'deploy-v1',
      description: 'SECRET_DEPLOY_DESCRIPTION',
      content: 'SECRET_DEPLOY_INSTRUCTIONS',
      now: baseDay - DAY,
    }).item
    const legacySkill = db.upsertKnowledge('bot-a', {
      kind: 'skill',
      name: 'legacy-skill',
      description: 'Legacy workflow',
      content: 'Old instructions',
      now: baseDay - DAY,
    }).item
    const unusedSkill = db.upsertKnowledge('bot-a', {
      kind: 'skill',
      name: 'unused-skill',
      description: 'Never used',
      content: 'Still here',
      now: baseDay - DAY,
    }).item

    // 1. Lookup deploy-v1
    db.metrics.recordSkillUsageMetric({
      eventId: 'ev-1',
      callId: 'ev-1',
      turnId: 't-1',
      traceId: 'tr-1',
      botId: 'bot-a',
      botName: 'Alpha',
      action: 'get_skill',
      skillId: deploySkill.id,
      skillName: 'deploy-v1',
      targetKey: `id:${deploySkill.id}`,
      resolved: true,
      outcome: 'found',
      durationMs: 10,
      createdAt: baseDay + 1_000,
    })

    // Rename deploy-v1 -> deploy-v2
    db.upsertKnowledge('bot-a', {
      kind: 'skill',
      id: deploySkill.id,
      name: 'deploy-v2',
      description: 'Updated description',
      content: 'Updated instructions',
      now: baseDay + 2_000,
    })

    // 2. Second lookup after rename + script runs (ok + timedOut)
    db.metrics.recordSkillUsageMetric({
      eventId: 'ev-2',
      callId: 'ev-2',
      turnId: 't-1',
      traceId: 'tr-1',
      botId: 'bot-a',
      botName: 'Alpha',
      action: 'get_skill',
      skillId: deploySkill.id,
      skillName: 'deploy-v2',
      targetKey: `id:${deploySkill.id}`,
      resolved: true,
      outcome: 'found',
      durationMs: 8,
      createdAt: baseDay + 3_000,
    })
    db.metrics.recordSkillUsageMetric({
      eventId: 'ev-3',
      callId: 'ev-3',
      turnId: 't-1',
      traceId: 'tr-1',
      botId: 'bot-a',
      botName: 'Alpha',
      action: 'run_skill_script',
      skillId: deploySkill.id,
      skillName: 'deploy-v2',
      targetKey: `id:${deploySkill.id}`,
      resolved: true,
      scriptName: 'release.py',
      scriptRuntime: 'python',
      outcome: 'ok',
      durationMs: 120,
      createdAt: baseDay + 4_000,
    })
    db.metrics.recordSkillUsageMetric({
      eventId: 'ev-4',
      callId: 'ev-4',
      turnId: 't-1',
      traceId: 'tr-1',
      botId: 'bot-a',
      botName: 'Alpha',
      action: 'run_skill_script',
      skillId: deploySkill.id,
      skillName: 'deploy-v2',
      targetKey: `id:${deploySkill.id}`,
      resolved: true,
      scriptName: 'release.py',
      scriptRuntime: 'python',
      outcome: 'timedOut',
      durationMs: 30_000,
      createdAt: baseDay + 5_000,
    })

    // 3. Lookup legacy-skill then delete it
    db.metrics.recordSkillUsageMetric({
      eventId: 'ev-5',
      callId: 'ev-5',
      turnId: 't-1',
      traceId: 'tr-1',
      botId: 'bot-a',
      botName: 'Alpha',
      action: 'get_skill',
      skillId: legacySkill.id,
      skillName: 'legacy-skill',
      targetKey: `id:${legacySkill.id}`,
      resolved: true,
      outcome: 'found',
      durationMs: 6,
      createdAt: baseDay + 6_000,
    })
    db.deleteKnowledge('bot-a', legacySkill.id, 'skill')

    // 4. list_skills (1 filtered, 1 recent) + get_skill miss + add_skill management event
    db.metrics.recordSkillUsageMetric({
      eventId: 'ev-6',
      callId: 'ev-6',
      turnId: 't-1',
      traceId: 'tr-1',
      botId: 'bot-a',
      botName: 'Alpha',
      action: 'list_skills',
      queryFiltered: true,
      outcome: 'ok',
      durationMs: 4,
      createdAt: baseDay + 7_000,
    })
    db.metrics.recordSkillUsageMetric({
      eventId: 'ev-7',
      callId: 'ev-7',
      turnId: 't-1',
      traceId: 'tr-1',
      botId: 'bot-a',
      botName: 'Alpha',
      action: 'list_skills',
      queryFiltered: false,
      outcome: 'ok',
      durationMs: 3,
      createdAt: baseDay + 8_000,
    })
    db.metrics.recordSkillUsageMetric({
      eventId: 'ev-8',
      callId: 'ev-8',
      turnId: 't-1',
      traceId: 'tr-1',
      botId: 'bot-a',
      botName: 'Alpha',
      action: 'get_skill',
      skillId: null,
      skillName: 'ghost-skill',
      targetKey: 'miss:name:ghost-skill',
      resolved: false,
      outcome: 'not_found',
      durationMs: 3,
      createdAt: baseDay + 9_000,
    })
    db.metrics.recordSkillUsageMetric({
      eventId: 'ev-9',
      callId: 'ev-9',
      turnId: 't-1',
      traceId: 'tr-1',
      botId: 'bot-a',
      botName: 'Alpha',
      action: 'add_skill',
      skillId: deploySkill.id,
      skillName: 'deploy-v2',
      targetKey: `id:${deploySkill.id}`,
      resolved: true,
      outcome: 'ok',
      durationMs: 9,
      createdAt: baseDay + 10_000,
    })

    // Duplicate eventId -> idempotent
    const dup = db.metrics.recordSkillUsageMetric({
      eventId: 'ev-1',
      callId: 'ev-1',
      turnId: 't-1',
      traceId: 'tr-1',
      botId: 'bot-a',
      botName: 'Alpha',
      action: 'get_skill',
      skillId: deploySkill.id,
      skillName: 'deploy-v1',
      targetKey: `id:${deploySkill.id}`,
      resolved: true,
      outcome: 'found',
      durationMs: 10,
      createdAt: baseDay + 1_000,
    })
    expect(dup.inserted).toBe(false)

    const dash = db.metrics.querySkillsDashboard({
      from: baseDay,
      to: baseDay + DAY,
      bucket: 'day',
      groupBy: 'skill',
      compare: { mode: 'previous' },
    })

    expect(dash.kpis.totalLookups).toBe(4) // 2 deploy + 1 legacy + 1 miss
    expect(dash.kpis.lookupHitCount).toBe(3)
    expect(dash.kpis.lookupMissCount).toBe(1)
    expect(dash.kpis.lookupHitRate).toBeCloseTo(0.75, 5)
    expect(dash.kpis.listSkillsCalls).toBe(2)
    expect(dash.kpis.listSkillsFilteredCalls).toBe(1)
    expect(dash.kpis.listSkillsRecentCalls).toBe(1)
    expect(dash.kpis.uniqueSkillsLookedUp).toBe(2) // deploy + legacy
    expect(dash.kpis.scriptRuns).toBe(2)
    expect(dash.kpis.scriptOkCount).toBe(1)
    expect(dash.kpis.scriptTimedOutCount).toBe(1)
    expect(dash.kpis.skillManagementCalls).toBe(1)
    expect(dash.kpis.addSkillCalls).toBe(1)
    expect(dash.kpis.savedSkillCount).toBe(2) // deploy-v2 + unused-skill
    expect(dash.kpis.savedSkillsNeverLookedUpCount).toBe(1) // unused-skill
    expect(dash.kpis.unresolvedTargetCount).toBe(1)

    // Renamed skill merges both lookups under current name `deploy-v2`!
    const deployRow = dash.skills.find((s) => s.skillId === deploySkill.id)!
    expect(deployRow.skillName).toBe('deploy-v2')
    expect(deployRow.deleted).toBe(false)
    expect(deployRow.lookups).toBe(2)
    expect(deployRow.scriptRuns).toBe(2)
    expect(deployRow.scripts[0]).toMatchObject({ scriptName: 'release.py', runs: 2, okCount: 1, timedOutCount: 1 })

    // Deleted skill remains intelligible via historical snapshot
    const legacyRow = dash.skills.find((s) => s.skillId === legacySkill.id)!
    expect(legacyRow.skillName).toBe('legacy-skill')
    expect(legacyRow.deleted).toBe(true)
    expect(legacyRow.lookups).toBe(1)

    // Never-looked-up saved skill is flagged
    const unusedRow = dash.skills.find((s) => s.skillId === unusedSkill.id)!
    expect(unusedRow.neverLookedUp).toBe(true)
    expect(unusedRow.notLookedUpInPeriod).toBe(true)

    // Unresolved target is separate from saved skills
    expect(dash.skills.some((s) => s.skillName === 'ghost-skill')).toBe(false)
    expect(dash.unresolvedTargets).toHaveLength(1)
    expect(dash.unresolvedTargets[0]).toMatchObject({
      targetLabel: 'ghost-skill',
      missCount: 1,
      uniqueBots: 1,
    })

    // Privacy invariant: zero skill descriptions or instructions in skill metrics tables
    const checkRaw = openSqliteConnection(path.join(dir, 'bots.sqlite'))
    cleanups.push(() => checkRaw.close())
    const allRawRows = JSON.stringify(checkRaw.prepare('SELECT * FROM bot_skill_usage_metrics').all())
    const allRollups = JSON.stringify(checkRaw.prepare('SELECT * FROM bot_skill_metrics_rollups').all())
    expect(allRawRows).not.toContain('SECRET_DEPLOY_DESCRIPTION')
    expect(allRawRows).not.toContain('SECRET_DEPLOY_INSTRUCTIONS')
    expect(allRollups).not.toContain('SECRET_DEPLOY_DESCRIPTION')
    expect(allRollups).not.toContain('SECRET_DEPLOY_INSTRUCTIONS')
  })

  it('prunes raw rows at 90d while retaining 2y rollups and combines non-overlapping historical rollup + raw queries without double counting', () => {
    const dir = makeTempDir('opengit-tool-skill-retention-')
    const db = openBotsDb(path.join(dir, 'bots.sqlite'))
    cleanups.push(() => db.close())

    const DAY = 24 * 60 * 60 * 1_000
    const nowMs = Date.UTC(2026, 11, 27, 12, 0, 0)
    const oldTs = nowMs - 120 * DAY // >90d raw, <2y rollup
    const veryOldTs = nowMs - 800 * DAY // >2y rollup
    const recentTs = nowMs - 2 * DAY // within 90d raw

    db.insertBot({
      id: 'bot-a',
      name: 'Alpha',
      parentBotId: null,
      groupId: null,
      createdAt: veryOldTs,
      updatedAt: veryOldTs,
      about: '',
      model: null,
      reasoningEffort: null,
      settings: { showThinkingAndTools: false },
      mcpServers: [],
      piSessionFile: null,
      greeted: false,
      lastMessage: null,
      lastMessageAt: null,
      unread: 0,
      pinned: false,
      avatarKind: 'emoji',
      avatarColor: 'blue',
      avatarEmoji: '🤖',
      avatarImageVersion: null,
    })

    for (const [id, at] of [
      ['c-very-old', veryOldTs],
      ['c-old', oldTs],
      ['c-recent', recentTs],
    ] as const) {
      db.metrics.recordToolCallMetric({
        callId: id,
        turnId: `t-${id}`,
        traceId: `tr-${id}`,
        botId: 'bot-a',
        botName: 'Alpha',
        toolName: 'read',
        category: 'sandbox',
        source: 'builtin',
        mutating: false,
        status: 'ok',
        durationMs: 25,
        createdAt: at,
      })
      db.metrics.recordTurnOfferedTools({
        turnId: `t-${id}`,
        traceId: `tr-${id}`,
        botId: 'bot-a',
        botName: 'Alpha',
        tools: [{ toolName: 'read', category: 'sandbox', source: 'builtin', mutating: false }],
        createdAt: at,
      })
      db.metrics.recordSkillUsageMetric({
        eventId: `s-${id}`,
        turnId: `t-${id}`,
        traceId: `tr-${id}`,
        botId: 'bot-a',
        botName: 'Alpha',
        action: 'get_skill',
        skillId: 9,
        skillName: 'old-skill',
        targetKey: 'id:9',
        resolved: true,
        outcome: 'found',
        durationMs: 10,
        createdAt: at,
      })
    }

    const pruned = db.metrics.pruneMetrics({
      now: nowMs,
      rawRetentionMs: BOT_METRICS_RAW_RETENTION_MS,
      rollupRetentionMs: BOT_METRICS_ROLLUP_RETENTION_MS,
    })
    expect(pruned.rawToolCalls).toBe(2) // veryOld + old pruned; recent retained
    expect(pruned.rawOfferedTools).toBe(2)
    expect(pruned.rawSkillUsage).toBe(2)
    expect(pruned.toolRollups).toBeGreaterThanOrEqual(2) // hour + day for veryOld
    expect(pruned.skillRollups).toBeGreaterThanOrEqual(2)

    // Spanning query covering old (from rollup) + recent (from raw) -> exact sum = 2, no double counting!
    const toolsDash = db.metrics.queryToolsDashboard({
      from: oldTs - DAY,
      to: nowMs,
      bucket: 'day',
    })
    expect(toolsDash.kpis.usedRollups).toBe(true)
    expect(toolsDash.kpis.totalCalls).toBe(2)
    expect(toolsDash.tools.find((r) => r.toolName === 'read')?.offeredTurns).toBe(2)

    // Historical-only query strictly ending before raw window -> exact sum = 1, excludes recent!
    const histOnly = db.metrics.queryToolsDashboard({
      from: oldTs - DAY,
      to: oldTs + DAY,
      bucket: 'day',
    })
    expect(histOnly.kpis.totalCalls).toBe(1)

    const skillsDash = db.metrics.querySkillsDashboard({
      from: oldTs - DAY,
      to: nowMs,
      bucket: 'day',
    })
    expect(skillsDash.kpis.usedRollups).toBe(true)
    expect(skillsDash.kpis.totalLookups).toBe(2)
    expect(skillsDash.kpis.lookupHitCount).toBe(2)

    // Renamed-then-deleted skill spanning older pruned rollup snapshot and newer rollup/raw snapshot:
    // latest historical snapshot name must always win deterministically regardless of SQLite GROUP BY order!
    db.metrics.recordSkillUsageMetric({
      eventId: 'rename-old-1',
      turnId: 't-ren-1',
      traceId: 'tr-ren-1',
      botId: 'bot-a',
      botName: 'Alpha',
      action: 'get_skill',
      skillId: 77,
      skillName: 'zz-original-name',
      targetKey: 'id:77',
      resolved: true,
      outcome: 'found',
      durationMs: 5,
      createdAt: oldTs - 10 * DAY,
    })
    db.metrics.recordSkillUsageMetric({
      eventId: 'rename-new-2',
      turnId: 't-ren-2',
      traceId: 'tr-ren-2',
      botId: 'bot-a',
      botName: 'Alpha',
      action: 'get_skill',
      skillId: 77,
      skillName: 'aa-latest-name',
      targetKey: 'id:77',
      resolved: true,
      outcome: 'found',
      durationMs: 5,
      createdAt: oldTs - 2 * DAY,
    })
    db.metrics.pruneMetrics({
      now: nowMs,
      rawRetentionMs: BOT_METRICS_RAW_RETENTION_MS,
      rollupRetentionMs: BOT_METRICS_ROLLUP_RETENTION_MS,
    })

    // Rollup-only query: both snapshots live only in rollups; `aa-latest-name` (later last_used_at) must win over `zz-original-name`!
    const rollupRenamedDash = db.metrics.querySkillsDashboard({
      from: oldTs - 15 * DAY,
      to: oldTs,
      bucket: 'day',
    })
    const renamedRow = rollupRenamedDash.skills.find((s) => s.skillId === 77)
    expect(renamedRow?.deleted).toBe(true)
    expect(renamedRow?.skillName).toBe('aa-latest-name')
    expect(renamedRow?.lookups).toBe(2)

    // Spanning raw + rollup query: a newer raw snapshot must NOT be overwritten by an older rollup snapshot!
    db.metrics.recordSkillUsageMetric({
      eventId: 'rename-newest-3',
      turnId: 't-ren-3',
      traceId: 'tr-ren-3',
      botId: 'bot-a',
      botName: 'Alpha',
      action: 'get_skill',
      skillId: 77,
      skillName: 'final-raw-name',
      targetKey: 'id:77',
      resolved: true,
      outcome: 'found',
      durationMs: 5,
      createdAt: recentTs,
    })
    const spanningRenamedDash = db.metrics.querySkillsDashboard({
      from: oldTs - 15 * DAY,
      to: nowMs,
      bucket: 'day',
    })
    const spanningRow = spanningRenamedDash.skills.find((s) => s.skillId === 77)
    expect(spanningRow?.skillName).toBe('final-raw-name')
    expect(spanningRow?.lookups).toBe(3)
  })
})

describe('createBotsApi live tool & skill instrumentation, preference toggle, parallel/aborted/denied/blocked calls, and failure isolation', () => {
  function createInstrumentedBotsHarness(opts?: {
    initialRecordAiMetrics?: boolean
    degradedDb?: boolean
    registerTools?: Parameters<typeof createBotsApi>[0]['registerTools']
  }) {
    const dataDir = makeTempDir('opengit-bots-tool-metrics-')
    if (opts?.degradedDb) {
      writeFileSync(path.join(dataDir, 'bots.sqlite'), 'NOT_A_VALID_SQLITE_DATABASE_HEADER')
    }
    const eventBus = createEventBus()
    let activeToolNames = ['read', 'write', 'bash', 'list_skills', 'get_skill', 'run_skill_script', 'mcp__docs__search']
    let nextPromptRunner: ((ctx: {
      botId: string
      sessionOptions: Parameters<AiBackend['createChatSession']>[0]
      emit: (ev: AgentChatSessionEvent) => void
      beforeToolCall: Parameters<AiBackend['createChatSession']>[0]['beforeToolCall']
      traceSink: AiExchangeTraceSink
    }) => Promise<void>) | null = null

    let activeSettledResolve: (() => void) | null = null
    let settledPromise: Promise<void> = Promise.resolve()

    const resetSettledWaiter = () => {
      settledPromise = new Promise<void>((resolve) => {
        activeSettledResolve = resolve
      })
    }

    const mockBackend: AiBackend = {
      listCatalogProviders: async () => [],
      listAvailableModels: async () => [
        { provider: 'openai', providerName: 'OpenAI', id: 'gpt-test', name: 'GPT Test', images: false, reasoning: false },
      ],
      listChatModels: async () => [
        { provider: 'openai', providerName: 'OpenAI', id: 'gpt-test', name: 'GPT Test', images: false, reasoning: false },
      ],
      resolveModel: async () => ({
        provider: 'openai',
        providerName: 'OpenAI',
        id: 'gpt-test',
        name: 'GPT Test',
        images: false,
        reasoning: false,
      }),
      complete: async () => ({
        text: 'ok',
        model: { provider: 'openai', providerName: 'OpenAI', id: 'gpt-test', name: 'GPT Test', images: false, reasoning: false },
      }),
      runReadOnlyTask: async () => ({
        text: 'ok',
        model: { provider: 'openai', providerName: 'OpenAI', id: 'gpt-test', name: 'GPT Test', images: false, reasoning: false },
      }),
      syncSettings: async () => undefined,
      createChatSession: async (sessionOpts) => {
        const localTraceSink = sessionOpts.traceSink ?? null
        const localBeforeToolCall = sessionOpts.beforeToolCall
        let localListener: ((event: AgentChatSessionEvent) => void) | null = null
        const handle: AgentChatSessionHandle = {
          model: { provider: 'openai', providerName: 'OpenAI', id: 'gpt-test', name: 'GPT Test', images: false, reasoning: false },
          reasoningEffort: 'off',
          isStreaming: false,
          subscribe(listener) {
            localListener = listener
            return () => {
              localListener = null
            }
          },
          prepareAttachments: async () => ({ text: '', images: [], shown: [] }),
          getActiveToolNames: () => [...activeToolNames],
          async prompt() {
            if (nextPromptRunner && localListener && localTraceSink) {
              await nextPromptRunner({
                botId: sessionOpts.sessionId ?? '',
                sessionOptions: sessionOpts,
                emit: localListener,
                beforeToolCall: localBeforeToolCall,
                traceSink: localTraceSink,
              })
            }
            localListener?.({ type: 'settled', aborted: false })
            activeSettledResolve?.()
            activeSettledResolve = null
          },
          steer: async () => undefined,
          abort: async () => undefined,
          setModel: async () => ({
            provider: 'openai',
            providerName: 'OpenAI',
            id: 'gpt-test',
            name: 'GPT Test',
            images: false,
            reasoning: false,
          }),
          syncModel: async () => undefined,
          dispose: () => undefined,
        }
        return handle
      },
      shutdown: () => undefined,
    }

    const bots = createBotsApi({
      dataDir: () => dataDir,
      backend: mockBackend,
      eventBus,
      ...(opts?.registerTools ? { registerTools: opts.registerTools } : {}),
      initialBotsSettings: {
        resumeCompactIdleMs: 0,
        resumeCompactMinTokens: 100_000,
        proactiveIdleCompact: false,
        recordAiExchanges: true,
        recordAiMetrics: opts?.initialRecordAiMetrics ?? true,
        messageMaxHops: 5,
        messageCollapseMaxLines: 30,
      },
    })
    cleanups.push(() => bots.shutdown())

    return {
      bots,
      dataDir,
      eventBus,
      setActiveToolNames: (names: string[]) => {
        activeToolNames = names
      },
      setPromptRunner: (fn: typeof nextPromptRunner) => {
        nextPromptRunner = fn
      },
      async promptAndWait(botId: string, text: string) {
        resetSettledWaiter()
        await bots.api.prompt(botId, text)
        await settledPromise
      },
    }
  }

  it('records offered tools, parallel calls, blocked/error/aborted calls, skill lookups/misses, respects recordAiMetrics toggle, and stores zero args/outputs', async () => {
    const harness = createInstrumentedBotsHarness()
    const created = await harness.bots.api.create({ name: 'BuilderBot', about: 'Runs tools' })
    const savedSkill = await harness.bots.api.saveSkill(created.id, {
      name: 'release-check',
      description: 'SECRET_SKILL_DESCRIPTION_162',
      content: 'SECRET_SKILL_BODY_162',
    })
    await harness.bots.api.saveSkill(created.id, {
      name: 'never-used-skill',
      description: 'Never invoked',
      content: 'Unused body',
    })

    const nowMs = Date.now()

    harness.setPromptRunner(async ({ beforeToolCall, traceSink }) => {
      // Exchange with offeredTools snapshot
      await traceSink.recordExchange({
        source: 'chat',
        provider: 'openai',
        model: 'gpt-test',
        api: 'openai-completions',
        reasoningLevel: 'off',
        status: 'ok',
        createdAt: nowMs,
        completedAt: nowMs + 100,
        durationMs: 100,
        httpStatuses: [{ attempt: 1, status: 200, at: nowMs + 90 }],
        canonicalContext: { messages: [{ role: 'user', content: 'run checks' }] },
        providerPayload: { tools: [{ type: 'function', function: { name: 'read' } }] },
        response: { usage: { input: 100, output: 40, totalTokens: 140 } },
        offeredTools: ['bash', 'get_skill', 'list_skills', 'mcp__docs__search', 'read', 'write'],
      })

      // Parallel calls: call-p1 (`read`, ok) + call-p2 (`mcp__docs__search`, error) + call-p3 (`message_bot` self-message -> blocked!)
      await beforeToolCall({ toolCallId: 'call-p1', toolName: 'read', input: { path: '/etc/SECRET_ARG_PATH' } })
      await beforeToolCall({ toolCallId: 'call-p2', toolName: 'mcp__docs__search', input: { q: 'SECRET_MCP_ARG' } })
      const blockRes = await beforeToolCall({
        toolCallId: 'call-p3',
        toolName: 'message_bot',
        input: { botId: created.id, text: 'self message' },
      })
      expect(blockRes?.block).toBe(true)

      traceSink.recordToolCall?.({
        toolCallId: 'call-p1',
        toolName: 'read',
        startedAt: nowMs + 10,
        completedAt: nowMs + 55,
        durationMs: 45,
        isError: false,
        provider: 'openai',
        model: 'gpt-test',
      })
      traceSink.recordToolCall?.({
        toolCallId: 'call-p2',
        toolName: 'mcp__docs__search',
        startedAt: nowMs + 12,
        completedAt: nowMs + 162,
        durationMs: 150,
        isError: true,
        errorText: 'Bearer sk-SECRET_ERROR_PAYLOAD timeout',
        provider: 'openai',
        model: 'gpt-test',
      })
      traceSink.recordToolCall?.({
        toolCallId: 'call-p3',
        toolName: 'message_bot',
        startedAt: nowMs + 15,
        completedAt: nowMs + 16,
        durationMs: 1,
        isError: true,
        errorText: blockRes?.reason,
        provider: 'openai',
        model: 'gpt-test',
      })

      // Skill calls: list_skills (filtered), get_skill (hit), get_skill (miss)
      await beforeToolCall({ toolCallId: 'call-s1', toolName: 'list_skills', input: { query: 'SECRET_SKILL_QUERY' } })
      traceSink.recordToolCall?.({
        toolCallId: 'call-s1',
        toolName: 'list_skills',
        startedAt: nowMs + 200,
        completedAt: nowMs + 205,
        durationMs: 5,
        isError: false,
        resultDetails: { count: 1 },
        provider: 'openai',
        model: 'gpt-test',
      })

      await beforeToolCall({ toolCallId: 'call-s2', toolName: 'get_skill', input: { name: 'release-check' } })
      traceSink.recordToolCall?.({
        toolCallId: 'call-s2',
        toolName: 'get_skill',
        startedAt: nowMs + 210,
        completedAt: nowMs + 218,
        durationMs: 8,
        isError: false,
        resultDetails: { found: true, skill: { id: savedSkill.id, name: 'release-check', content: 'SECRET_SKILL_BODY_162' } },
        provider: 'openai',
        model: 'gpt-test',
      })

      await beforeToolCall({ toolCallId: 'call-s3', toolName: 'get_skill', input: { name: 'does-not-exist' } })
      traceSink.recordToolCall?.({
        toolCallId: 'call-s3',
        toolName: 'get_skill',
        startedAt: nowMs + 220,
        completedAt: nowMs + 224,
        durationMs: 4,
        isError: true,
        resultDetails: { found: false },
        provider: 'openai',
        model: 'gpt-test',
      })
    })

    await harness.promptAndWait(created.id, 'Run diagnostics')

    const toolsDash = await harness.bots.api.getToolsMetricsDashboard({
      from: nowMs - 60_000,
      to: nowMs + 60_000,
    })
    expect(toolsDash.degraded).toBe(false)
    expect(toolsDash.kpis.totalCalls).toBe(6)
    expect(toolsDash.kpis.okCount).toBe(3) // read, list_skills, get_skill(hit)
    expect(toolsDash.kpis.blockedCount).toBe(2) // message_bot(self) + mcp__docs__search(unassigned MCP server -> blocked!)
    expect(toolsDash.kpis.errorCount).toBe(1) // get_skill(miss)
    expect(toolsDash.unused.offeredNeverCalledAllTime.map((r) => r.toolName).sort()).toEqual(['bash', 'write'])

    const skillsDash = await harness.bots.api.getSkillsMetricsDashboard({
      from: nowMs - 60_000,
      to: nowMs + 60_000,
    })
    expect(skillsDash.kpis.listSkillsCalls).toBe(1)
    expect(skillsDash.kpis.listSkillsFilteredCalls).toBe(1)
    expect(skillsDash.kpis.totalLookups).toBe(2)
    expect(skillsDash.kpis.lookupHitCount).toBe(1)
    expect(skillsDash.kpis.lookupMissCount).toBe(1)
    expect(skillsDash.kpis.savedSkillsNeverLookedUpCount).toBe(1)
    expect(skillsDash.unresolvedTargets[0]?.targetLabel).toBe('does-not-exist')

    // Privacy check across ALL new metrics tables
    const checkRaw = openSqliteConnection(path.join(harness.dataDir, 'bots.sqlite'))
    cleanups.push(() => checkRaw.close())
    const dump = JSON.stringify({
      toolCalls: checkRaw.prepare('SELECT * FROM bot_tool_call_metrics').all(),
      offered: checkRaw.prepare('SELECT * FROM bot_turn_offered_tools').all(),
      toolRollups: checkRaw.prepare('SELECT * FROM bot_tool_metrics_rollups').all(),
      skillUsage: checkRaw.prepare('SELECT * FROM bot_skill_usage_metrics').all(),
      skillRollups: checkRaw.prepare('SELECT * FROM bot_skill_metrics_rollups').all(),
    })
    for (const secret of [
      'SECRET_ARG_PATH',
      'SECRET_MCP_ARG',
      'SECRET_ERROR_PAYLOAD',
      'SECRET_SKILL_QUERY',
      'SECRET_SKILL_DESCRIPTION_162',
      'SECRET_SKILL_BODY_162',
    ]) {
      expect(dump).not.toContain(secret)
    }

    // Turning recordAiMetrics OFF stops new writes while preserving existing metrics
    harness.bots.syncBotsSettings({
      resumeCompactIdleMs: 0,
      resumeCompactMinTokens: 100_000,
      proactiveIdleCompact: false,
      recordAiExchanges: true,
      recordAiMetrics: false,
      messageMaxHops: 5,
      messageCollapseMaxLines: 30,
    })

    harness.setPromptRunner(async ({ beforeToolCall, traceSink }) => {
      await beforeToolCall({ toolCallId: 'call-off-1', toolName: 'read', input: { path: '/tmp/a' } })
      traceSink.recordToolCall?.({
        toolCallId: 'call-off-1',
        toolName: 'read',
        startedAt: nowMs + 500,
        completedAt: nowMs + 510,
        durationMs: 10,
        isError: false,
      })
    })
    await harness.promptAndWait(created.id, 'Metrics disabled turn')

    const afterOff = await harness.bots.api.getToolsMetricsDashboard({
      from: nowMs - 60_000,
      to: nowMs + 60_000,
    })
    expect(afterOff.recordingEnabled).toBe(false)
    expect(afterOff.kpis.totalCalls).toBe(6) // Unchanged!
  })

  it('records denied and aborted tool calls accurately, avoids stale pendingToolMetrics on mid-turn toggle, and isolates metrics write failures from tool execution', async () => {
    const harness = createInstrumentedBotsHarness({
      registerTools: (registry) => {
        registry.register({
          name: 'restricted_deploy',
          label: 'Restricted deploy',
          description: 'Requires explicit approval',
          category: 'opengit-action',
          approval: 'required',
          parameters: { type: 'object', properties: {} },
          handler: async () => ({ text: 'deployed' }),
        })
      },
    })
    const created = await harness.bots.api.create({ name: 'GuardBot', about: 'Tests denied/aborted/failure isolation' })
    const nowMs = Date.now()

    // 1. Live user denial path: approval: 'required' -> approval event -> bots.api.answer(requestId, 'deny') -> recordToolCall -> status: 'denied'
    const pendingApprovalIds: string[] = []
    const unsubEvents = harness.eventBus.subscribe('bot.event', (payload) => {
      if (payload.event.type === 'approval') {
        pendingApprovalIds.push(payload.event.requestId)
        void harness.bots.api.answer(payload.event.requestId, 'deny')
      }
    })
    cleanups.push(unsubEvents)

    harness.setPromptRunner(async ({ beforeToolCall, traceSink }) => {
      const decision = await beforeToolCall({
        toolCallId: 'call-deny-1',
        toolName: 'restricted_deploy',
        input: { target: 'prod' },
      })
      expect(decision?.block).toBe(true)
      traceSink.recordToolCall?.({
        toolCallId: 'call-deny-1',
        toolName: 'restricted_deploy',
        startedAt: nowMs + 10,
        completedAt: nowMs + 25,
        durationMs: 15,
        isError: true,
        errorText: decision?.reason,
        provider: 'openai',
        model: 'gpt-test',
      })
    })

    await harness.promptAndWait(created.id, 'Please run restricted_deploy')
    expect(pendingApprovalIds).toHaveLength(1)

    const afterDeny = await harness.bots.api.getToolsMetricsDashboard({
      from: nowMs - 60_000,
      to: nowMs + 60_000,
    })
    const deployRow = afterDeny.tools.find((r) => r.toolName === 'restricted_deploy')
    expect(deployRow?.calls).toBe(1)
    expect(deployRow?.deniedCount).toBe(1)
    expect(afterDeny.kpis.deniedCount).toBe(1)

    const checkRaw = openSqliteConnection(path.join(harness.dataDir, 'bots.sqlite'))
    cleanups.push(() => checkRaw.close())
    const denyDbRow = checkRaw
      .prepare("SELECT status, error_category FROM bot_tool_call_metrics WHERE tool_name = 'restricted_deploy'")
      .get() as { status: string; error_category: string } | undefined
    expect(denyDbRow).toEqual({ status: 'denied', error_category: 'user_denied' })

    // 2. Aborted in-flight tool call (started without tool_end -> flushed on aborted settle)
    harness.setPromptRunner(async ({ emit, beforeToolCall }) => {
      await beforeToolCall({ toolCallId: 'call-abort-1', toolName: 'bash', input: { command: 'sleep 99' } })
      emit({ type: 'tool_start', id: 'call-abort-1', name: 'bash', summary: 'sleep 99' })
      // Intentionally do NOT emit tool_end — simulate abrupt turn abort!
      emit({ type: 'settled', aborted: true })
    })

    await harness.promptAndWait(created.id, 'Aborting turn')

    const toolsDash = await harness.bots.api.getToolsMetricsDashboard({
      from: nowMs - 60_000,
      to: nowMs + 60_000,
    })
    const bashRow = toolsDash.tools.find((r) => r.toolName === 'bash')
    expect(bashRow?.calls).toBe(1)
    expect(bashRow?.abortedCount).toBe(1)

    // 3. Mid-turn recordAiMetrics toggle (off -> on after a tool completes) must NOT falsely record
    //    the already-completed tool call as failed on settled!
    harness.bots.syncBotsSettings({
      resumeCompactIdleMs: 0,
      resumeCompactMinTokens: 100_000,
      proactiveIdleCompact: false,
      recordAiExchanges: true,
      recordAiMetrics: false,
      messageMaxHops: 5,
      messageCollapseMaxLines: 30,
    })
    harness.setPromptRunner(async ({ emit, beforeToolCall, traceSink }) => {
      await beforeToolCall({ toolCallId: 'call-midturn-off', toolName: 'read', input: { path: 'a.txt' } })
      emit({ type: 'tool_start', id: 'call-midturn-off', name: 'read', summary: 'a.txt' })
      traceSink.recordToolCall?.({
        toolCallId: 'call-midturn-off',
        toolName: 'read',
        startedAt: nowMs + 200,
        completedAt: nowMs + 210,
        durationMs: 10,
        isError: false,
      })
      emit({ type: 'tool_end', id: 'call-midturn-off', isError: false, output: 'ok', durationMs: 10 })
      // Now re-enable metrics mid-turn before settled!
      harness.bots.syncBotsSettings({
        resumeCompactIdleMs: 0,
        resumeCompactMinTokens: 100_000,
        proactiveIdleCompact: false,
        recordAiExchanges: true,
        recordAiMetrics: true,
        messageMaxHops: 5,
        messageCollapseMaxLines: 30,
      })
    })
    await harness.promptAndWait(created.id, 'Mid-turn toggle turn')

    const afterMidToggle = await harness.bots.api.getToolsMetricsDashboard({
      from: nowMs - 60_000,
      to: nowMs + 60_000,
    })
    const readAfterMidToggle = afterMidToggle.tools.find((r) => r.toolName === 'read')
    expect(readAfterMidToggle?.calls ?? 0).toBe(0)
    expect(readAfterMidToggle?.errorCount ?? 0).toBe(0)

    // 4. Metrics failure isolation: monkey-patch db.metrics.recordToolCallMetric to throw and verify turn still succeeds
    const db = harness.bots.getDb()
    expect(db).not.toBeNull()
    const origRecordTool = db!.metrics.recordToolCallMetric
    db!.metrics.recordToolCallMetric = () => {
      throw new Error('SQLITE_FULL simulated metrics disk failure')
    }
    try {
      harness.setPromptRunner(async ({ beforeToolCall, traceSink }) => {
        await beforeToolCall({ toolCallId: 'call-fail-iso', toolName: 'read', input: { path: 'a.txt' } })
        // Must NOT throw even though metrics store throws!
        expect(() =>
          traceSink.recordToolCall?.({
            toolCallId: 'call-fail-iso',
            toolName: 'read',
            startedAt: nowMs + 1_000,
            completedAt: nowMs + 1_020,
            durationMs: 20,
            isError: false,
          }),
        ).not.toThrow()
      })
      await expect(harness.promptAndWait(created.id, 'Resilient turn')).resolves.toBeUndefined()
    } finally {
      db!.metrics.recordToolCallMetric = origRecordTool
    }
  })

  it('offers message_bot and respond_to_message to sub-bots, blocks disallowed sibling message_bot targets, and tracks post_channel_message normally', async () => {
    const harness = createInstrumentedBotsHarness()
    const nowMs = Date.now()
    const owner = await harness.bots.api.create({ name: 'Channel Owner', about: 'Root bot.' })
    const sub = await harness.bots.api.create({ name: 'Sub Worker', about: 'Child bot.', parentBotId: owner.id })
    const sibling = await harness.bots.api.create({ name: 'Sub Sibling', about: 'Sibling bot.', parentBotId: owner.id })

    let capturedSubOffered: string[] = []
    harness.setPromptRunner(async ({ botId, beforeToolCall, traceSink, sessionOptions }) => {
      const activeTools = sessionOptions.toolSet?.activeTools ?? []
      if (botId === sub.id) {
        capturedSubOffered = [...activeTools]
        traceSink.recordExchange({
          source: 'chat',
          sessionId: sub.id,
          provider: 'openai',
          model: 'gpt-test',
          api: 'openai-completions',
          reasoningLevel: 'off',
          status: 'ok',
          createdAt: nowMs,
          completedAt: nowMs + 80,
          durationMs: 80,
          httpStatuses: [{ attempt: 1, status: 200, at: nowMs + 70 }],
          canonicalContext: { messages: [{ role: 'user', content: 'channel check' }] },
          providerPayload: {},
          response: { usage: { input: 80, output: 20, totalTokens: 100 } },
          offeredTools: activeTools,
        })

        // 1. Sub-bot attempts message_bot to sibling -> blocked server-side and recorded as blocked!
        const blockedRes = await beforeToolCall({
          toolCallId: 'call-sub-msgbot',
          toolName: 'message_bot',
          input: { botId: sibling.id, text: 'Not allowed to sibling' },
        })
        expect(blockedRes?.block).toBe(true)
        traceSink.recordToolCall?.({
          toolCallId: 'call-sub-msgbot',
          toolName: 'message_bot',
          startedAt: nowMs + 10,
          completedAt: nowMs + 12,
          durationMs: 2,
          isError: true,
          errorText: blockedRes?.reason,
          provider: 'openai',
          model: 'gpt-test',
        })

        // 2. Sub-bot uses post_team_message -> allowed and recorded as ok!
        const allowedRes = await beforeToolCall({
          toolCallId: 'call-sub-postch',
          toolName: 'post_team_message',
          input: { text: '@channel-owner Status update via team' },
        })
        expect(allowedRes?.block).toBeFalsy()
        traceSink.recordToolCall?.({
          toolCallId: 'call-sub-postch',
          toolName: 'post_team_message',
          startedAt: nowMs + 20,
          completedAt: nowMs + 35,
          durationMs: 15,
          isError: false,
          provider: 'openai',
          model: 'gpt-test',
        })
      }
    })

    await harness.promptAndWait(sub.id, 'Report status')

    // Canonical team tools are offered (never legacy channel tool names).
    expect(capturedSubOffered).toContain('message_bot')
    expect(capturedSubOffered).toContain('respond_to_message')
    expect(capturedSubOffered).toContain('post_team_message')
    expect(capturedSubOffered).toContain('read_team')
    expect(capturedSubOffered).not.toContain('post_channel_message')
    expect(capturedSubOffered).not.toContain('read_channel')

    const subToolsDash = await harness.bots.api.getToolsMetricsDashboard({
      from: nowMs - 60_000,
      to: nowMs + 60_000,
      botIds: [sub.id],
    })
    expect(subToolsDash.degraded).toBe(false)
    expect(subToolsDash.kpis.totalCalls).toBe(2)
    expect(subToolsDash.kpis.okCount).toBe(1)
    expect(subToolsDash.kpis.blockedCount).toBe(1)

    const msgBotRow = subToolsDash.tools.find((r) => r.toolName === 'message_bot')
    expect(msgBotRow).toMatchObject({
      toolName: 'message_bot',
      category: 'communication',
      calls: 1,
      okCount: 0,
      blockedCount: 1,
    })

    const postTeamRow = subToolsDash.tools.find((r) => r.toolName === 'post_team_message')
    expect(postTeamRow).toMatchObject({
      toolName: 'post_team_message',
      category: 'communication',
      calls: 1,
      okCount: 1,
      blockedCount: 0,
    })

    // Confirm bot_turn_offered_tools recorded message_bot, respond_to_message, post_team_message, and read_team.
    const raw = openSqliteConnection(path.join(harness.dataDir, 'bots.sqlite'))
    cleanups.push(() => raw.close())
    const offeredNames = (
      raw.prepare('SELECT tool_name FROM bot_turn_offered_tools WHERE bot_id = ?').all(sub.id) as Array<{
        tool_name: string
      }>
    ).map((r) => r.tool_name)
    expect(offeredNames).toContain('message_bot')
    expect(offeredNames).toContain('respond_to_message')
    expect(offeredNames).toContain('post_team_message')
    expect(offeredNames).toContain('read_team')
  })

  it('handles degraded bots.sqlite cleanly without throwing on Tools and Skills dashboard queries', async () => {
    const harness = createInstrumentedBotsHarness({ degradedDb: true })
    const nowMs = Date.now()
    const toolsDash = await harness.bots.api.getToolsMetricsDashboard({ from: nowMs - 10_000, to: nowMs })
    const skillsDash = await harness.bots.api.getSkillsMetricsDashboard({ from: nowMs - 10_000, to: nowMs })
    expect(toolsDash.degraded).toBe(true)
    expect(toolsDash.tools).toEqual([])
    expect(skillsDash.degraded).toBe(true)
    expect(skillsDash.skills).toEqual([])
  })
})
