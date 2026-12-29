/**
 * Comprehensive unit & integration test suite for Issue #176:
 * Persistent interactive terminal-backed CLI bots with native `/compact`,
 * diagnostic terminal attach/detach, manual control serialization,
 * conversation reset, interruption semantics, model/effort restart, and
 * duplicate-free transcript reconciliation.
 */
import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentChatEvent, AgentModelInfo } from '../src/shared/agentChat'
import { buildAntigravityBotInteractiveArgs, redactCliBotLaunchCommand } from '../src/shared/agents'
import type { CliBotTerminalStateEvent } from '../src/shared/bots'
import { sanitizeBotSummaryForWeb } from '../src/shared/remoteWeb'
import { DEFAULT_BOTS_SETTINGS } from '../src/shared/settings'
import type { AiBackend, AgentChatSessionHandle } from '../src/main/aiBackend'
import { createBotsApi } from '../src/main/bots'
import { openBotsDb } from '../src/main/botsDb'
import { createBotMcpBridgeServer } from '../src/main/botMcpBridge'
import { BotToolRegistry, defaultBotProfileIdentity } from '../src/main/botToolRegistry'
import {
  cliBotLifecycleLogFilePath,
  createAntigravityCliBotAdapter,
  createCliBotSessionHandle,
  DEFAULT_PROMPT_ACCEPTANCE_TIMEOUT_MS,
  type CliBotLifecycleDiagnosticEvent,
  type CliBotTimingOptions,
} from '../src/main/cliBotBackend'
import { createCliAgentsService } from '../src/main/cliAgents'
import { createSharedOpengitDb } from '../src/main/db/opengitDb'
import {
  createHiddenPtySession,
  type CreateHiddenPtyOptions,
  type HiddenPtySession,
  type SessionExitInfo,
} from '../src/main/terminal'
import { createFakeInteractiveAntigravityBin } from './fakeInteractiveAgy'

const tempDirs: string[] = []
const closeables: Array<() => Promise<void> | void> = []

async function makeTempDir(prefix = 'opengit-cli-interactive-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const close of closeables.splice(0).reverse()) {
    try {
      await close()
    } catch {
      // Ignore cleanup errors.
    }
  }
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

const TEST_PI_MODEL: AgentModelInfo = {
  provider: 'standin',
  providerName: 'Stand-in',
  id: 'stand-in',
  name: 'Stand-in Model',
  images: true,
  reasoning: false,
}

function createMinimalPiBackend(): AiBackend {
  return {
    async listCatalogProviders() {
      return []
    },
    async listAvailableModels() {
      return [TEST_PI_MODEL]
    },
    async listChatModels() {
      return [TEST_PI_MODEL]
    },
    async resolveModel() {
      return TEST_PI_MODEL
    },
    async complete() {
      return { text: 'ok', model: TEST_PI_MODEL }
    },
    async runReadOnlyTask() {
      return { text: '', model: TEST_PI_MODEL }
    },
    async syncSettings() {},
    async createChatSession(): Promise<AgentChatSessionHandle> {
      throw new Error('Pi chat session should not be invoked for CLI-backed bots')
    },
    shutdown() {},
  }
}

const FAST_TIMINGS = {
  readyFallbackMs: 800,
  readyAfterOutputMs: 120,
  cancelGraceMs: 450,
  compactionTimeoutMs: 4_000,
  slashCommandSettleMs: 180,
  activeSyncPollMs: 60,
  submitDelayMs: 25,
}

describe('Persistent interactive CLI-backed bots (Issue #176)', () => {
  it('builds interactive Antigravity launch args without --print and redacts secrets cleanly (FR-1, FR-4, FR-5)', () => {
    const args = buildAntigravityBotInteractiveArgs({
      conversationId: 'conv-abc-123',
      model: 'gemini-2.5-pro',
      reasoningEffort: 'high',
      logFilePath: '/tmp/bot/logs/antigravity.log',
      trustWorkspacePath: '/tmp/bot',
      platform: 'darwin',
    })
    expect(args).not.toContain('--print')
    expect(args).not.toContain('--output-format')
    expect(args).not.toContain('--disable-slash-commands')
    expect(args).toContain('--dangerously-skip-permissions')
    expect(args).toContain('--conversation')
    expect(args).toContain('conv-abc-123')
    expect(args).toContain('--model')
    expect(args).toContain('gemini-2.5-pro')
    expect(args).toContain('--effort')
    expect(args).toContain('high')
    expect(args).toContain('--log-file')
    expect(args).toContain('/tmp/bot/logs/antigravity.log')

    const redacted = redactCliBotLaunchCommand('agy', [...args, '--token=Bearer secret_token_1234567890'])
    expect(redacted.commandLine).not.toContain('secret_token_1234567890')
    expect(redacted.commandLine).toContain('[REDACTED]')
  })

  it('runs multiple turns in ONE persistent interactive process, stays hidden from managed CLI agents, surfaces per-bot --log-file, and emits zero fake restart notices (FR-1, FR-2, FR-5, FR-12)', async () => {
    const dir = await makeTempDir()
    const binDir = await makeTempDir('opengit-fake-agy-persist-')
    const fakeCli = await createFakeInteractiveAntigravityBin(binDir)
    const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite') })
    sharedDb.open()
    const cliAgents = createCliAgentsService({ dataDir: () => dir, sharedDb })
    cliAgents.open()
    closeables.push(() => {
      cliAgents.shutdown()
      sharedDb.close()
    })

    const svc = createBotsApi({
      backend: createMinimalPiBackend(),
      dataDir: () => dir,
      toolCatalog: new BotToolRegistry(),
      antigravityCliBin: fakeCli.binPath,
      cliBotTimings: FAST_TIMINGS,
      emitEvent: () => undefined,
    })
    closeables.push(() => svc.shutdown())

    await fakeCli.setScript({
      conversationId: 'agy-persist-single-pid',
      turns: [
        { response: 'Turn 1 answer.' },
        { response: 'Turn 2 answer.' },
        { response: 'Turn 3 answer.' },
      ],
    })

    const bot = await svc.api.create({
      name: 'Persistent Bot',
      about: 'Runs in one PTY.',
      backend: 'cli-agent',
      harnessId: 'antigravity',
      cliModel: 'gemini-2.5-pro',
      cliReasoningEffort: 'medium',
    })

    expect(bot.cliLogFilePath).toBe(path.join(bot.homeDir, 'logs', 'antigravity.log'))
    // Remote Web summary must never leak local log file path.
    const webDto = sanitizeBotSummaryForWeb(bot)
    expect('cliLogFilePath' in webDto).toBe(false)

    // Run 3 sequential turns -> all 3 MUST run in ONE process (same PID), with zero --print!
    for (const [idx, text] of ['First message', 'Second message', 'Third message'].entries()) {
      await svc.api.prompt(bot.id, text)
      await vi.waitFor(async () => {
        const d = await svc.api.open(bot.id)
        expect(d.bot.busy).toBe(false)
        expect(d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes(`Turn ${idx + 1} answer.`))).toBe(
          true,
        )
      })
    }

    const procs = await fakeCli.readProcesses()
    const turns = await fakeCli.readTurns()
    expect(procs).toHaveLength(1)
    expect(procs[0].argv).not.toContain('--print')
    expect(procs[0].argv).not.toContain('--disable-slash-commands')
    expect(procs[0].argv).toContain('--log-file')
    expect(procs[0].logFileArg).toBe(path.join(bot.homeDir, 'logs', 'antigravity.log'))
    expect(procs[0].envHookPresent).toBe(false)
    expect(procs[0].botSpoolPresent).toBe(true)
    expect(procs[0].hasHooks).toBe(true)
    expect(turns).toHaveLength(3)
    expect(new Set(turns.map((t) => t.pid)).size).toBe(1)

    // Per-bot log file exists on disk and contains no secrets/tokens.
    const logContent = await fs.readFile(procs[0].logFileArg!, 'utf8')
    expect(logContent).toContain('[fake-agy] started')
    expect(logContent).not.toMatch(/Bearer\s+[A-Za-z0-9]{16,}/)

    // Hidden from managed CLI agents registry!
    await expect(cliAgents.cliAgentsApi.list()).resolves.toEqual([])

    // Zero duplicate user/assistant entries and zero fake "server restart" notices!
    const finalDetail = await svc.api.open(bot.id)
    const userItems = finalDetail.transcript.items.filter((i) => i.kind === 'user')
    const assistantItems = finalDetail.transcript.items.filter((i) => i.kind === 'assistant')
    expect(userItems).toHaveLength(3)
    expect(assistantItems).toHaveLength(3)
    expect(
      finalDetail.transcript.items.some(
        (i) => i.kind === 'notice' && /server restart/i.test(i.text),
      ),
    ).toBe(false)
  })

  it('attaches to existing PTY preserving scrollback across detach/reattach, keeps process alive on close, and blocks idle disposal while attached (FR-3, FR-4, TR-2)', async () => {
    const dir = await makeTempDir()
    const binDir = await makeTempDir('opengit-fake-agy-attach-')
    const fakeCli = await createFakeInteractiveAntigravityBin(binDir)
    let clock = 1_700_000_000_000
    const terminalChunks: string[] = []
    const terminalStates: CliBotTerminalStateEvent[] = []

    const svc = createBotsApi({
      backend: createMinimalPiBackend(),
      dataDir: () => dir,
      toolCatalog: new BotToolRegistry(),
      antigravityCliBin: fakeCli.binPath,
      cliBotTimings: FAST_TIMINGS,
      now: () => clock,
      idleSessionDisposeMs: 250,
      emitEvent: () => undefined,
      emitCliTerminalEvent: (event, payload) => {
        if (event === 'bots:cli-terminal-data') {
          terminalChunks.push((payload as { data: string }).data)
        } else {
          terminalStates.push(payload as CliBotTerminalStateEvent)
        }
      },
    })
    closeables.push(() => svc.shutdown())

    await fakeCli.setScript({
      conversationId: 'agy-attach-conv-1',
      turns: [
        { response: 'Before attach output marker.' },
        { response: 'While attached live marker.' },
        { response: 'After detach still same pid.' },
      ],
    })

    const bot = await svc.api.create({
      name: 'Attach Bot',
      about: '',
      backend: 'cli-agent',
      harnessId: 'antigravity',
    })

    // Run turn 1 before ever opening terminal.
    await svc.api.prompt(bot.id, 'First prompt')
    await vi.waitFor(
      async () => {
        const d = await svc.api.open(bot.id)
        expect(d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Before attach output marker'))).toBe(
          true,
        )
      },
      { timeout: 6000 },
    )

    // Attach terminal -> binds to EXISTING PTY (no 2nd process spawned!) and returns scrollback!
    const snap1 = await svc.api.attachCliTerminal(bot.id, { cols: 100, rows: 30 })
    expect(snap1.live).toBe(true)
    expect(snap1.pid).toBeGreaterThan(0)
    expect(snap1.conversationId).toBe('agy-attach-conv-1')
    expect(snap1.logFilePath).toBe(path.join(bot.homeDir, 'logs', 'antigravity.log'))
    expect(snap1.scrollback).toContain('Before attach output marker.')
    expect((await fakeCli.readProcesses())).toHaveLength(1)

    // Resize PTY safely.
    await svc.api.resizeCliTerminal(bot.id, 130, 40)

    // While attached, advance idle clock past idleSessionDisposeMs -> MUST NOT dispose live session!
    clock += 5_000
    await new Promise((r) => setTimeout(r, 350))
    expect(svc.getLiveSessionStats().activeCount).toBe(1)

    // Run turn 2 while attached -> terminal stays attached and streams live output!
    await svc.api.prompt(bot.id, 'Second prompt while attached')
    await vi.waitFor(async () => {
      const d = await svc.api.open(bot.id)
      expect(d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('While attached live marker'))).toBe(
        true,
      )
    })
    expect(terminalChunks.join('')).toContain('While attached live marker.')
    expect(terminalStates.length).toBeGreaterThan(0)

    // Detach terminal -> MUST NOT kill the persistent process!
    await svc.api.detachCliTerminal(bot.id)
    await svc.api.prompt(bot.id, 'Third prompt after detach')
    await vi.waitFor(async () => {
      const d = await svc.api.open(bot.id)
      expect(d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('After detach still same pid'))).toBe(
        true,
      )
    })
    expect((await fakeCli.readProcesses())).toHaveLength(1)

    // Reattach -> scrollback preserved across detach/reattach!
    const snap2 = await svc.api.attachCliTerminal(bot.id)
    expect(snap2.pid).toBe(snap1.pid)
    expect(snap2.scrollback).toContain('Before attach output marker.')
    expect(snap2.scrollback).toContain('After detach still same pid.')
    await svc.api.detachCliTerminal(bot.id)
  })

  it('pauses durable inbox dispatch on manual terminal input, mirrors manual turn without duplicates, and drains queued prompts after settle (FR-6, FR-7)', async () => {
    const dir = await makeTempDir()
    const binDir = await makeTempDir('opengit-fake-agy-manual-')
    const fakeCli = await createFakeInteractiveAntigravityBin(binDir)

    const svc = createBotsApi({
      backend: createMinimalPiBackend(),
      dataDir: () => dir,
      toolCatalog: new BotToolRegistry(),
      antigravityCliBin: fakeCli.binPath,
      cliBotTimings: FAST_TIMINGS,
      emitEvent: () => undefined,
    })
    closeables.push(() => svc.shutdown())

    await fakeCli.setScript({
      conversationId: 'agy-manual-conv-1',
      turns: [
        { delayMs: 250, response: 'Manual turn reply from TUI.' },
        { response: 'Queued inbox prompt drained after manual settle.' },
      ],
    })

    const bot = await svc.api.create({
      name: 'Manual Control Bot',
      about: '',
      backend: 'cli-agent',
      harnessId: 'antigravity',
    })

    // Attach terminal and start typing a manual prompt (not yet submitted -> manual control active!).
    await svc.api.attachCliTerminal(bot.id)
    await svc.api.writeCliTerminal(bot.id, 'Inspect manual status')

    const midManualSummary = (await svc.api.list()).bots.find((b) => b.id === bot.id)
    expect(midManualSummary?.cliManualControl).toBe(true)

    // Queue an automatic inbox prompt while user is typing -> MUST stay queued, NOT interleave!
    await svc.api.prompt(bot.id, 'Queued automated follow-up')
    await new Promise((r) => setTimeout(r, 120))
    const queuedWhileManual = await svc.api.open(bot.id)
    expect(queuedWhileManual.transcript.queued?.length).toBe(1)
    // Manual compaction via API must also reject while manual control is active.
    await expect(svc.api.compact(bot.id)).rejects.toThrow(/finish its current task/i)

    // Submit the manual prompt with Enter (`\r`)!
    await svc.api.writeCliTerminal(bot.id, '\r')

    // Wait for BOTH the manual turn AND the subsequently drained queued prompt to complete in order!
    await vi.waitFor(
      async () => {
        const d = await svc.api.open(bot.id)
        expect(d.bot.busy).toBe(false)
        expect(d.bot.cliManualControl).toBe(false)
        expect(
          d.transcript.items.some(
            (i) => i.kind === 'assistant' && i.text.includes('Queued inbox prompt drained after manual settle.'),
          ),
        ).toBe(true)
      },
      { timeout: 6_000 },
    )

    const turns = await fakeCli.readTurns()
    expect(turns).toHaveLength(2)
    expect(turns[0].prompt).toBe('Inspect manual status')
    expect(turns[1].prompt).toContain('Queued automated follow-up')

    // Verify zero duplicate user or assistant messages in mirrored transcript!
    const detail = await svc.api.open(bot.id)
    const manualUserMatches = detail.transcript.items.filter(
      (i) => i.kind === 'user' && i.text.includes('Inspect manual status'),
    )
    const manualReplyMatches = detail.transcript.items.filter(
      (i) => i.kind === 'assistant' && i.text.includes('Manual turn reply from TUI.'),
    )
    expect(manualUserMatches).toHaveLength(1)
    expect(manualReplyMatches).toHaveLength(1)

    // Custom slash command (e.g. `/help\r`) settles manual control cleanly without wedging.
    await svc.api.writeCliTerminal(bot.id, '/help\r')
    await vi.waitFor(async () => {
      const list = await svc.api.list()
      expect(list.bots.find((b) => b.id === bot.id)?.cliManualControl).toBe(false)
    })
    await svc.api.detachCliTerminal(bot.id)
  })

  it('supports manual, lazy compact-on-resume, proactive idle, failure attempt-guard, and Esc/Stop cancelled /compact with #174 anchor rules (FR-8, FR-9, FR-10)', async () => {
    const dir = await makeTempDir()
    const binDir = await makeTempDir('opengit-fake-agy-compact-')
    const fakeCli = await createFakeInteractiveAntigravityBin(binDir)
    let clock = Date.UTC(2026, 6, 1, 12, 0, 0)
    const HOUR = 60 * 60 * 1_000

    const svc = createBotsApi({
      backend: createMinimalPiBackend(),
      dataDir: () => dir,
      toolCatalog: new BotToolRegistry(),
      antigravityCliBin: fakeCli.binPath,
      cliBotTimings: FAST_TIMINGS,
      now: () => clock,
      initialBotsSettings: {
        ...DEFAULT_BOTS_SETTINGS,
        resumeCompactIdleMs: HOUR,
        resumeCompactMinTokens: 5,
        proactiveIdleCompact: false, // test lazy compact-on-resume first
      },
      emitEvent: () => undefined,
    })
    closeables.push(() => svc.shutdown())

    await fakeCli.setScript({
      conversationId: 'agy-compact-conv-1',
      turns: [
        { response: 'Turn 1 with plenty of text to exceed 5 token floor.' },
        { response: 'Turn 2 after lazy compaction completed.' },
        { response: 'Turn 3 after failed compaction proceeded without blocking.' },
        { response: 'Turn 4 after cancelled compaction.' },
      ],
      compactions: [
        { summary: 'Manual compaction 0 ok.' }, // #0: explicit manual compact
        { summary: 'Lazy resume compaction 1 ok.' }, // #1: lazy compact-on-resume
        { fail: 'backend quota temporarily exhausted' }, // #2: failure -> must NOT advance anchor, retains attempt guard
        { delayMs: 600 }, // #3: cancelled via Stop/Esc
      ],
    })

    const bot = await svc.api.create({
      name: 'Compact CLI Bot',
      about: '',
      backend: 'cli-agent',
      harnessId: 'antigravity',
    })

    // Turn 1 at t = 0
    await svc.api.prompt(bot.id, 'Initial conversation content for compaction testing.')
    await vi.waitFor(async () => {
      const d = await svc.api.open(bot.id)
      expect(d.bot.busy).toBe(false)
      expect(d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Turn 1'))).toBe(true)
    })
    const db = openBotsDb(path.join(dir, 'bots.sqlite'))
    closeables.push(() => db.close())
    expect(db.getBot(bot.id)?.idleCompactionAnchorAt).toBe(clock)

    // 1. Explicit manual compaction via API at t = +10m -> sends `/compact` alone and resets anchor!
    clock += 10 * 60 * 1_000
    const manualRes = await svc.api.compact(bot.id)
    expect(manualRes.summary).toBeTruthy()
    expect(db.getBot(bot.id)?.idleCompactionAnchorAt).toBe(clock)

    // Immediately compacting again with no new turns is rejected ("Nothing to compact yet").
    await expect(svc.api.compact(bot.id)).rejects.toThrow(/nothing to compact/i)

    const sendRoutineWake = async (routineId: string, prompt: string) => {
      const store = svc.getDb()!
      const nowAt = clock
      if (!store.getRoutine(routineId)) {
        store.createRoutine({
          id: routineId,
          botId: bot.id,
          name: routineId,
          instructions: prompt,
          scheduleKind: 'cron',
          cronExpression: '*/5 * * * *',
          runAt: null,
          enabled: true,
          nextRunAt: nowAt + 5 * 60 * 1_000,
          createdAt: nowAt,
          updatedAt: nowAt,
        })
      }
      const runId = `${routineId}-run-${nowAt}`
      store.createRoutineRun({
        id: runId,
        routineId,
        triggerKind: 'scheduled',
        scheduledFor: nowAt,
        status: 'running',
        attempt: 1,
        maxAttempts: 3,
        startedAt: nowAt,
        finishedAt: null,
        error: null,
      })
      const res = await svc.deliverRoutineTrigger({
        botId: bot.id,
        routineId,
        runId,
        text: prompt,
        triggerKind: 'scheduled',
        scheduledFor: nowAt,
        attempt: 1,
        maxAttempts: 3,
        origin: {
          kind: 'system',
          source: 'routine',
          label: `Routine · ${routineId}`,
          routineId,
          routineName: routineId,
          runId,
          triggerKind: 'scheduled',
          scheduledFor: nowAt,
          attempt: 1,
          maxAttempts: 3,
        },
      })
      expect(res.status === 'dispatched' || res.status === 'queued').toBe(true)
    }

    // 2. Lazy compact-on-resume: deliver an automated routine wake at t=+15m
    // which adds uncompacted history WITHOUT resetting the anchor (t=+10m)!
    clock += 5 * 60 * 1_000
    const anchorBeforeRoutine = db.getBot(bot.id)?.idleCompactionAnchorAt
    await sendRoutineWake('rtn-1', 'Routine status check with enough tokens to compact.')
    await vi.waitFor(async () => {
      const d = await svc.api.open(bot.id)
      expect(d.bot.busy).toBe(false)
      expect(d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Turn 2'))).toBe(true)
    })
    // Automated routine wake MUST NOT reset idleCompactionAnchorAt!
    expect(db.getBot(bot.id)?.idleCompactionAnchorAt).toBe(anchorBeforeRoutine)

    // Advance 65 minutes past anchorBeforeRoutine -> send prompt with attachment!
    clock = (anchorBeforeRoutine ?? clock) + HOUR + 5 * 60 * 1_000
    const lazyAnchorExpected = clock
    await svc.api.prompt(bot.id, 'Follow-up after idle threshold with attachment.', {
      attachments: [
        { name: 'notes.txt', mimeType: 'text/plain', data: Buffer.from('attached content').toString('base64') },
      ],
    })
    await vi.waitFor(
      async () => {
        const d = await svc.api.open(bot.id)
        expect(d.bot.busy).toBe(false)
        expect(d.bot.compacting).toBe(false)
        expect(d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Turn 3'))).toBe(true)
      },
      { timeout: 6_000 },
    )
    const turnsAfterLazy = await fakeCli.readTurns()
    const compactTurns = turnsAfterLazy.filter((t) => t.kind === 'compact')
    expect(compactTurns).toHaveLength(2)
    expect(compactTurns[1].prompt).toBe('/compact')
    // Original prompt dispatched separately with attachment preserved!
    const turn3 = turnsAfterLazy.filter((t) => t.kind === 'prompt')[2]
    expect(turn3.prompt).toContain('Follow-up after idle threshold with attachment.')
    expect(turn3.prompt).toContain('notes.txt')
    expect(db.getBot(bot.id)?.idleCompactionAnchorAt).toBe(lazyAnchorExpected)

    // 3. Compaction failure (#2): advance 70m -> trigger routine wake -> compaction fails ->
    // MUST NOT advance anchor, MUST still proceed with the wake, and MUST retain attempt guard (no retry loop on next wake)!
    clock += HOUR + 10 * 60 * 1_000
    const anchorBeforeFail = db.getBot(bot.id)?.idleCompactionAnchorAt
    await sendRoutineWake('rtn-2', 'Wake after failure threshold.')
    await vi.waitFor(
      async () => {
        const d = await svc.api.open(bot.id)
        expect(d.bot.busy).toBe(false)
        expect(d.bot.compacting).toBe(false)
        expect(d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Turn 4'))).toBe(true)
      },
      { timeout: 6_000 },
    )
    // Anchor was NOT advanced by failed compaction!
    expect(db.getBot(bot.id)?.idleCompactionAnchorAt).toBe(anchorBeforeFail)
    expect((await fakeCli.readTurns()).filter((t) => t.kind === 'compact')).toHaveLength(3)

    // Another routine wake at same anchor must NOT retry compaction (attempt guard held)!
    clock += 5 * 60 * 1_000
    await sendRoutineWake('rtn-3', 'Second wake should not retry failed compaction.')
    await vi.waitFor(async () => {
      const turns = await fakeCli.readTurns()
      expect(turns.filter((t) => t.kind === 'prompt').length).toBeGreaterThanOrEqual(5)
    })
    await vi.waitFor(async () => {
      expect((await svc.api.open(bot.id)).bot.busy).toBe(false)
    })
    expect((await fakeCli.readTurns()).filter((t) => t.kind === 'compact')).toHaveLength(3)

    // 4. Cancel running compaction (#3) via api.abort(bot.id) (sends Esc, process stays alive, anchor NOT advanced!).
    const anchorBeforeCancel = db.getBot(bot.id)?.idleCompactionAnchorAt
    const compactOutcome = svc.api.compact(bot.id).then(
      () => null,
      (err: unknown) => err,
    )
    await vi.waitFor(async () => {
      expect((await svc.api.list()).bots.find((b) => b.id === bot.id)?.compacting).toBe(true)
    })
    await svc.api.abort(bot.id)
    const compactErr = await compactOutcome
    expect(compactErr).toBeInstanceOf(Error)
    expect((compactErr as Error).message).toMatch(/cancel/i)
    expect(db.getBot(bot.id)?.idleCompactionAnchorAt).toBe(anchorBeforeCancel)
    const afterCancel = await svc.api.open(bot.id)
    expect(afterCancel.bot.compacting).toBe(false)
    expect(afterCancel.transcript.items.some((i) => i.kind === 'notice' && i.text === 'Compaction cancelled.')).toBe(
      true,
    )
    // All turns + compactions ran in ONE single persistent process!
    expect((await fakeCli.readProcesses())).toHaveLength(1)
  })

  it('triggers proactive idle compaction automatically when enabled and respects resumeCompactIdleMs = 0 (FR-8, FR-9)', async () => {
    const dir = await makeTempDir()
    const binDir = await makeTempDir('opengit-fake-agy-proactive-')
    const fakeCli = await createFakeInteractiveAntigravityBin(binDir)

    const svc = createBotsApi({
      backend: createMinimalPiBackend(),
      dataDir: () => dir,
      toolCatalog: new BotToolRegistry(),
      antigravityCliBin: fakeCli.binPath,
      cliBotTimings: FAST_TIMINGS,
      initialBotsSettings: {
        ...DEFAULT_BOTS_SETTINGS,
        resumeCompactIdleMs: 180,
        resumeCompactMinTokens: 4,
        proactiveIdleCompact: true,
      },
      emitEvent: () => undefined,
    })
    closeables.push(() => svc.shutdown())

    await fakeCli.setScript({
      conversationId: 'agy-proactive-conv-1',
      turns: [{ response: 'Enough history text to trigger proactive compaction.' }],
      compactions: [{ summary: 'Proactive compaction succeeded.' }],
    })

    const bot = await svc.api.create({
      name: 'Proactive Bot',
      about: '',
      backend: 'cli-agent',
      harnessId: 'antigravity',
    })

    await svc.api.prompt(bot.id, 'Start a conversation that will become idle.')
    await vi.waitFor(
      async () => {
        const turns = await fakeCli.readTurns()
        expect(turns.filter((t) => t.kind === 'compact')).toHaveLength(1)
      },
      { timeout: 5_000 },
    )
    await vi.waitFor(async () => {
      const d = await svc.api.open(bot.id)
      expect(d.bot.compacting).toBe(false)
      expect(d.transcript.items.some((i) => i.kind === 'notice' && i.text === 'Conversation compacted.')).toBe(true)
    })

    // Disabling idle compaction (`resumeCompactIdleMs = 0`) clears timers cleanly.
    svc.syncBotsSettings({
      ...DEFAULT_BOTS_SETTINGS,
      resumeCompactIdleMs: 0,
      resumeCompactMinTokens: 4,
      proactiveIdleCompact: true,
    })
    await svc.api.prompt(bot.id, 'Another message while compaction is disabled.')
    await vi.waitFor(async () => {
      const d = await svc.api.open(bot.id)
      expect(d.bot.busy).toBe(false)
      expect(d.transcript.items.filter((i) => i.kind === 'user')).toHaveLength(2)
    })
    await new Promise((r) => setTimeout(r, 300))
    expect((await fakeCli.readTurns()).filter((t) => t.kind === 'compact')).toHaveLength(1)
  })

  it('clears CLI conversation via newConversation while preserving rules, skills, and AGENTS.md (TR-4)', async () => {
    const dir = await makeTempDir()
    const binDir = await makeTempDir('opengit-fake-agy-reset-')
    const fakeCli = await createFakeInteractiveAntigravityBin(binDir)

    const svc = createBotsApi({
      backend: createMinimalPiBackend(),
      dataDir: () => dir,
      toolCatalog: new BotToolRegistry(),
      antigravityCliBin: fakeCli.binPath,
      cliBotTimings: FAST_TIMINGS,
      emitEvent: () => undefined,
    })
    closeables.push(() => svc.shutdown())

    await fakeCli.setScript({
      conversationId: 'agy-old-conv-1',
      turns: [
        {
          mcpCalls: [{ name: 'add_rule', args: { content: 'Keep responses concise.' } }],
          response: 'Old conversation reply.',
        },
        {
          conversationId: 'agy-fresh-conv-2',
          response: 'Fresh conversation reply.',
        },
      ],
    })

    const bot = await svc.api.create({
      name: 'Resettable Bot',
      about: 'Tests conversation reset.',
      backend: 'cli-agent',
      harnessId: 'antigravity',
    })
    await svc.api.saveSkill(bot.id, {
      name: 'triage-helper',
      description: 'Helper skill.',
      content: 'Triage carefully.',
    })
    await svc.api.prompt(bot.id, 'Message with attachment in old conversation.', {
      attachments: [{ name: 'spec.txt', mimeType: 'text/plain', data: Buffer.from('hello').toString('base64') }],
    })
    await vi.waitFor(async () => {
      const d = await svc.api.open(bot.id)
      expect(d.bot.busy).toBe(false)
      expect(d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Old conversation reply'))).toBe(
        true,
      )
    })

    const clearRes = await svc.api.newConversation(bot.id)
    expect(clearRes.previousCliSessionId).toBe('agy-old-conv-1')
    expect(clearRes.deletedMessages).toBeGreaterThanOrEqual(2)
    expect(clearRes.deletedAttachments).toBe(1)

    // Verify DB cliSessionId/cliLaunchConfig/messages/message-owned attachments cleared,
    // no persisted notice appended, and rules/skills/AGENTS.md preserved!
    const db = openBotsDb(path.join(dir, 'bots.sqlite'))
    closeables.push(() => db.close())
    expect(db.getBot(bot.id)?.cliSessionId).toBeNull()
    expect(db.getBot(bot.id)?.cliLaunchConfig).toBeNull()
    expect(existsSync(path.join(bot.homeDir, 'AGENTS.md'))).toBe(true)
    expect((await svc.api.listAttachments(bot.id)).attachments).toHaveLength(0)
    const knowledge = await svc.api.listKnowledge(bot.id)
    expect(knowledge.some((k) => k.kind === 'rule' && k.content.includes('concise'))).toBe(true)
    expect(knowledge.some((k) => k.kind === 'skill' && k.name === 'triage-helper')).toBe(true)

    const detailAfterReset = await svc.api.open(bot.id)
    expect(detailAfterReset.transcript.items).toHaveLength(0)
    expect(detailAfterReset.bot.lastMessage).toBeNull()
    expect(detailAfterReset.bot.lastMessageAt).toBeNull()
    expect(detailAfterReset.bot.unread).toBe(0)

    // Next turn starts a fresh process WITHOUT `--conversation`!
    await svc.api.prompt(bot.id, 'First prompt in fresh conversation.')
    await vi.waitFor(async () => {
      const d = await svc.api.open(bot.id)
      expect(d.bot.busy).toBe(false)
      expect(d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Fresh conversation reply'))).toBe(
        true,
      )
    })
    const procs = await fakeCli.readProcesses()
    expect(procs).toHaveLength(2)
    expect(procs[1].conversationArg).toBeNull()
  })

  it('prefers interactive Esc on Stop, falls back to kill on hung process, and applies mid-turn model/effort edits only after turn settles (FR-12, FR-13)', async () => {
    const dir = await makeTempDir()
    const binDir = await makeTempDir('opengit-fake-agy-stop-')
    const fakeCli = await createFakeInteractiveAntigravityBin(binDir)
    const events: AgentChatEvent[] = []

    const svc = createBotsApi({
      backend: createMinimalPiBackend(),
      dataDir: () => dir,
      toolCatalog: new BotToolRegistry(),
      antigravityCliBin: fakeCli.binPath,
      cliBotTimings: FAST_TIMINGS,
      emitEvent: (ch, payload) => {
        if (ch === 'bots:event') events.push((payload as { event: AgentChatEvent }).event)
      },
    })
    closeables.push(() => svc.shutdown())

    await fakeCli.setScript({
      conversationId: 'agy-stop-conv-1',
      emitServerRestartBanner: true,
      turns: [
        { delayMs: 2_000, response: 'Should be cancelled via Esc.' },
        { delayMs: 400, response: 'Completed before mid-turn model switch.' },
        { response: 'Ran with newly updated model and effort.' },
        { delayMs: 5_000, ignoreEsc: true, response: 'Hung turn ignoring Esc.' },
        { response: 'Resumed cleanly after fallback kill.' },
      ],
    })

    const bot = await svc.api.create({
      name: 'Stop & Edit Bot',
      about: '',
      backend: 'cli-agent',
      harnessId: 'antigravity',
      cliModel: 'gemini-2.5-pro',
      cliReasoningEffort: 'high',
    })

    // 1. Start slow turn 0 -> abort via api.abort() -> cancels interactively via Esc, keeping SAME PID alive!
    await svc.api.prompt(bot.id, 'Slow turn to cancel')
    await vi.waitFor(async () => {
      expect((await fakeCli.readTurns()).length).toBe(1)
    })
    await svc.api.abort(bot.id)
    await vi.waitFor(async () => {
      expect((await svc.api.open(bot.id)).bot.busy).toBe(false)
    })
    expect((await fakeCli.readProcesses())).toHaveLength(1)

    // 2. Start turn 1 -> update model/effort MID-TURN -> must NOT restart mid-turn, must finish turn 1 with old flags
    // and then restart cleanly with new flags + same --conversation before turn 2!
    await svc.api.prompt(bot.id, 'Active turn during config change')
    await vi.waitFor(async () => {
      expect((await fakeCli.readTurns()).length).toBe(2)
    })
    await svc.api.update(bot.id, { cliModel: 'gemini-2.5-flash', cliReasoningEffort: 'low' })
    // Process count MUST still be 1 while turn 1 is active!
    expect((await fakeCli.readProcesses())).toHaveLength(1)

    await vi.waitFor(
      async () => {
        const d = await svc.api.open(bot.id)
        expect(d.bot.busy).toBe(false)
        expect(
          d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Completed before mid-turn')),
        ).toBe(true)
      },
      { timeout: 5_000 },
    )

    // Now send turn 2 -> runs with updated flags and SAME conversationId!
    await svc.api.prompt(bot.id, 'Turn after mid-turn config edit')
    await vi.waitFor(
      async () => {
        const d = await svc.api.open(bot.id)
        expect(d.bot.busy).toBe(false)
        expect(
          d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Ran with newly updated model')),
        ).toBe(true)
      },
      { timeout: 5_000 },
    )
    const procsAfterEdit = await fakeCli.readProcesses()
    expect(procsAfterEdit).toHaveLength(2)
    expect(procsAfterEdit[1].conversationArg).toBe('agy-stop-conv-1')
    expect(procsAfterEdit[1].modelArg).toBe('gemini-2.5-flash')
    expect(procsAfterEdit[1].effortArg).toBe('low')

    // 3. Hung turn ignoring Esc -> abort() falls back to terminating process and next turn resumes cleanly
    // without emitting a fake server restart notice!
    await svc.api.prompt(bot.id, 'Hung turn')
    await vi.waitFor(async () => {
      expect((await fakeCli.readTurns()).length).toBe(4)
    })
    await svc.api.abort(bot.id)
    await vi.waitFor(async () => {
      expect((await svc.api.open(bot.id)).bot.busy).toBe(false)
    })

    await svc.api.prompt(bot.id, 'Resume after forced stop')
    await vi.waitFor(
      async () => {
        const d = await svc.api.open(bot.id)
        expect(d.bot.busy).toBe(false)
        expect(
          d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Resumed cleanly after fallback')),
        ).toBe(true)
      },
      { timeout: 5_000 },
    )
    expect(
      (await svc.api.open(bot.id)).transcript.items.some(
        (i) => i.kind === 'notice' && /server restart/i.test(i.text),
      ),
    ).toBe(false)
  })

  it('handles manual terminal /compact, manual Esc intervention mid-turn, and genuine process crash recovery (FR-6, FR-7, FR-8, FR-12)', async () => {
    const dir = await makeTempDir()
    const binDir = await makeTempDir('opengit-fake-agy-edge-')
    const fakeCli = await createFakeInteractiveAntigravityBin(binDir)
    let clock = Date.UTC(2026, 6, 1, 14, 0, 0)

    const svc = createBotsApi({
      backend: createMinimalPiBackend(),
      dataDir: () => dir,
      toolCatalog: new BotToolRegistry(),
      antigravityCliBin: fakeCli.binPath,
      cliBotTimings: FAST_TIMINGS,
      now: () => clock,
      emitEvent: () => undefined,
    })
    closeables.push(() => svc.shutdown())

    await fakeCli.setScript({
      conversationId: 'agy-edge-conv-1',
      turns: [
        { response: 'Seed turn complete.' },
        { response: 'Queued after manual terminal /compact.' },
        { delayMs: 2_000, response: 'Interrupted mid-turn by manual Esc.' },
        { exitCode: 42 },
        { response: 'Recovered cleanly after genuine crash.' },
      ],
      compactions: [{ delayMs: 200, summary: 'Manual TUI /compact complete.' }],
    })

    const bot = await svc.api.create({
      name: 'Edge Case Bot',
      about: '',
      backend: 'cli-agent',
      harnessId: 'antigravity',
    })

    // Seed turn 0
    await svc.api.prompt(bot.id, 'Seed turn')
    await vi.waitFor(async () => {
      const d = await svc.api.open(bot.id)
      expect(d.bot.busy).toBe(false)
      expect(d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Seed turn complete'))).toBe(true)
    })

    // 1. Manual `/compact\r` typed in terminal pauses queued inbox prompt until compaction completes,
    // updates anchor, records compaction notice, and then drains the queued prompt!
    await svc.api.attachCliTerminal(bot.id)
    clock += 20 * 60 * 1_000
    await svc.api.writeCliTerminal(bot.id, '/compact\r')
    await svc.api.prompt(bot.id, 'Prompt queued behind manual /compact')

    await vi.waitFor(
      async () => {
        const d = await svc.api.open(bot.id)
        expect(d.bot.busy).toBe(false)
        expect(d.bot.compacting).toBe(false)
        expect(
          d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Queued after manual terminal /compact')),
        ).toBe(true)
      },
      { timeout: 6_000 },
    )
    const afterManualCompact = await svc.api.open(bot.id)
    expect(
      afterManualCompact.transcript.items.some((i) => i.kind === 'notice' && i.text === 'Conversation compacted.'),
    ).toBe(true)

    // 2. Manual `Esc` sent in terminal while a dispatched bot turn is actively working reconciles abort
    // cleanly from `Stop` hook without killing the process!
    await svc.api.prompt(bot.id, 'Long turn for manual Esc intervention')
    await vi.waitFor(async () => {
      expect((await fakeCli.readTurns()).filter((t) => t.kind === 'prompt').length).toBe(3)
    })
    await svc.api.writeCliTerminal(bot.id, '\x1b')
    await vi.waitFor(async () => {
      const d = await svc.api.open(bot.id)
      expect(d.bot.busy).toBe(false)
      expect(d.bot.cliManualControl).toBe(false)
    })
    expect((await fakeCli.readProcesses())).toHaveLength(1)

    // 3. Genuine unexpected crash during turn 3 -> surfaces clear error, and turn 4 resumes automatically via --conversation!
    await svc.api.prompt(bot.id, 'Turn that triggers genuine process crash')
    await vi.waitFor(async () => {
      const d = await svc.api.open(bot.id)
      expect(d.bot.busy).toBe(false)
      expect(
        d.transcript.items.some(
          (i) => i.kind === 'assistant' && typeof i.error === 'string' && /exited unexpectedly/i.test(i.error),
        ),
      ).toBe(true)
    })

    await svc.api.prompt(bot.id, 'Turn after crash resumes conversation')
    await vi.waitFor(
      async () => {
        const d = await svc.api.open(bot.id)
        expect(d.bot.busy).toBe(false)
        expect(
          d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Recovered cleanly after genuine crash')),
        ).toBe(true)
      },
      { timeout: 5_000 },
    )
    const procs = await fakeCli.readProcesses()
    expect(procs).toHaveLength(2)
    expect(procs[1].conversationArg).toBe('agy-edge-conv-1')
    await svc.api.detachCliTerminal(bot.id)
  })

  it('resolves writePrompt() promptly as false if hidden PTY exits during submitDelayMs', async () => {
    const dir = await makeTempDir('opengit-hidden-pty-exit-')
    const pty = createHiddenPtySession({
      command: process.execPath,
      args: ['-e', 'setTimeout(() => process.exit(0), 120);'],
      cwd: dir,
      cols: 80,
      rows: 24,
    })
    closeables.push(() => pty.kill({ force: true }))

    const startedAt = Date.now()
    const written = await pty.writePrompt('trigger immediate exit', { submitDelayMs: 5_000 })
    const elapsedMs = Date.now() - startedAt
    expect(written).toBe(false)
    expect(elapsedMs).toBeLessThan(2_500)
  })

  it('clears manualControlActive when cancelling programmatic compaction via terminal Esc and drains queued prompts (FR-10)', async () => {
    const dir = await makeTempDir('opengit-cli-compact-esc-')
    const binDir = await makeTempDir('opengit-fake-agy-compact-esc-')
    let clock = 1_700_000_000_000
    const fakeCli = await createFakeInteractiveAntigravityBin(binDir)
    await fakeCli.setScript({
      conversationId: 'agy-compact-esc-conv-1',
      turns: [
        { response: 'Turn 1 establishes compactable history.' },
        { response: 'Queued prompt drained cleanly after Esc-cancelled compaction.' },
      ],
      compactions: [
        { delayMs: 2_500, summary: 'Should be cancelled.' },
      ],
    })

    const svc = createBotsApi({
      backend: createMinimalPiBackend(),
      dataDir: () => dir,
      toolCatalog: new BotToolRegistry(),
      antigravityCliBin: fakeCli.binPath,
      cliBotTimings: FAST_TIMINGS,
      now: () => clock,
      initialBotsSettings: {
        ...DEFAULT_BOTS_SETTINGS,
        proactiveIdleCompact: false,
        resumeCompactIdleMs: 0,
      },
      emitEvent: () => undefined,
    })
    closeables.push(() => svc.shutdown())

    const bot = await svc.api.create({
      name: 'Compact Esc Bot',
      about: '',
      backend: 'cli-agent',
      harnessId: 'antigravity',
    })

    await svc.api.prompt(bot.id, 'Seed turn')
    await vi.waitFor(
      async () => {
        const d = await svc.api.open(bot.id)
        expect(d.bot.busy).toBe(false)
        expect(d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Turn 1 establishes'))).toBe(true)
      },
      { timeout: 6_000 },
    )
    const dbCheck = openBotsDb(path.join(dir, 'bots.sqlite'))
    const initialAnchor = dbCheck.getBot(bot.id)?.idleCompactionAnchorAt
    dbCheck.close()
    expect(initialAnchor).toBeTypeOf('number')

    await svc.api.attachCliTerminal(bot.id)
    clock += 10 * 60 * 1_000
    const compactOutcome = svc.api.compact(bot.id).then(
      () => null,
      (err: Error) => err,
    )
    await vi.waitFor(
      async () => {
        const d = await svc.api.open(bot.id)
        expect(d.bot.compacting).toBe(true)
      },
      { timeout: 5_000 },
    )

    // Queue an inbound prompt while programmatic compaction is running, then cancel via terminal Esc!
    await svc.api.prompt(bot.id, 'Queued prompt behind Esc-cancelled compaction')
    await svc.api.writeCliTerminal(bot.id, '\x1b')

    const compactErr = await compactOutcome
    expect(compactErr).toBeInstanceOf(Error)
    expect(compactErr?.message).toMatch(/cancel/i)
    const dbAfterCancel = openBotsDb(path.join(dir, 'bots.sqlite'))
    expect(dbAfterCancel.getBot(bot.id)?.idleCompactionAnchorAt).toBe(initialAnchor)
    dbAfterCancel.close()

    // Manual control must NOT remain wedged, and the queued prompt must drain cleanly!
    await vi.waitFor(
      async () => {
        const d = await svc.api.open(bot.id)
        expect(d.bot.busy).toBe(false)
        expect(d.bot.compacting).toBe(false)
        expect(d.bot.cliManualControl).toBe(false)
        expect(
          d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Queued prompt drained cleanly')),
        ).toBe(true)
      },
      { timeout: 6_000 },
    )
    await svc.api.detachCliTerminal(bot.id)
  })

  it('preserves and drains durable queued inbox prompts when a manual terminal turn is cancelled with Esc (FR-6)', async () => {
    const dir = await makeTempDir('opengit-cli-manual-esc-queue-')
    const binDir = await makeTempDir('opengit-fake-agy-manual-esc-')
    const fakeCli = await createFakeInteractiveAntigravityBin(binDir)
    await fakeCli.setScript({
      conversationId: 'agy-manual-esc-conv-1',
      turns: [
        { delayMs: 2_500, response: 'Should be cancelled by manual Esc.' },
        { response: 'Durable inbox prompt survived manual Esc and drained cleanly.' },
      ],
    })

    const svc = createBotsApi({
      backend: createMinimalPiBackend(),
      dataDir: () => dir,
      toolCatalog: new BotToolRegistry(),
      antigravityCliBin: fakeCli.binPath,
      cliBotTimings: FAST_TIMINGS,
      emitEvent: () => undefined,
    })
    closeables.push(() => svc.shutdown())

    const bot = await svc.api.create({
      name: 'Manual Esc Queue Bot',
      about: '',
      backend: 'cli-agent',
      harnessId: 'antigravity',
    })

    await svc.api.attachCliTerminal(bot.id)
    // Start a slow manual terminal turn.
    await svc.api.writeCliTerminal(bot.id, 'Slow manual prompt\r')
    await vi.waitFor(
      async () => {
        expect((await fakeCli.readTurns()).filter((t) => t.kind === 'prompt').length).toBe(1)
      },
      { timeout: 5_000 },
    )

    // Queue a durable inbox prompt while the manual turn is running.
    await svc.api.prompt(bot.id, 'Durable queued prompt')
    expect((await svc.api.open(bot.id)).bot.queuedCount).toBe(1)

    // Cancel the manual turn via terminal Esc -> must NOT purge the durable inbox queue!
    await svc.api.writeCliTerminal(bot.id, '\x1b')

    await vi.waitFor(
      async () => {
        const d = await svc.api.open(bot.id)
        expect(d.bot.busy).toBe(false)
        expect(d.bot.cliManualControl).toBe(false)
        expect(
          d.transcript.items.some(
            (i) => i.kind === 'assistant' && i.text.includes('Durable inbox prompt survived manual Esc'),
          ),
        ).toBe(true)
      },
      { timeout: 6_000 },
    )
    await svc.api.detachCliTerminal(bot.id)
  })

  it('holds manualControlActive across active-turn unsubmitted input, handles bracketed paste, releases on abort(), and times out stuck manual /compact', async () => {
    const dir = await makeTempDir('opengit-cli-state-edges-')
    const binDir = await makeTempDir('opengit-fake-agy-state-edges-')
    const fakeCli = await createFakeInteractiveAntigravityBin(binDir)
    await fakeCli.setScript({
      conversationId: 'agy-state-edges-conv-1',
      turns: [
        { delayMs: 400, response: 'Active turn 1 finished.' },
        { response: 'Queued inbox turn drained only after manual input cleared.' },
        { response: 'Bracketed paste multiline reply.' },
      ],
      compactions: [
        // Simulate a hung manual `/compact` that never finishes within compactionTimeoutMs.
        { delayMs: 10_000, summary: 'Too late.' },
      ],
    })

    const svc = createBotsApi({
      backend: createMinimalPiBackend(),
      dataDir: () => dir,
      toolCatalog: new BotToolRegistry(),
      antigravityCliBin: fakeCli.binPath,
      cliBotTimings: { ...FAST_TIMINGS, compactionTimeoutMs: 450 },
      emitEvent: () => undefined,
    })
    closeables.push(() => svc.shutdown())

    const bot = await svc.api.create({
      name: 'State Edges Bot',
      about: '',
      backend: 'cli-agent',
      harnessId: 'antigravity',
    })

    await svc.api.attachCliTerminal(bot.id, { attachmentId: 'win-1' })

    // 1. Active-turn manual intervention: user starts typing unsubmitted text during turn 1;
    // when turn 1 settles, manualControlActive MUST remain true so queued prompt 2 does NOT interleave!
    await svc.api.prompt(bot.id, 'Active turn 1')
    await vi.waitFor(
      async () => {
        expect((await fakeCli.readTurns()).filter((t) => t.kind === 'prompt').length).toBe(1)
      },
      { timeout: 5_000 },
    )
    await svc.api.writeCliTerminal(bot.id, 'partial unsubmitted note')
    await svc.api.prompt(bot.id, 'Queued behind unsubmitted manual input')

    await vi.waitFor(
      async () => {
        const d = await svc.api.open(bot.id)
        expect(d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Active turn 1 finished'))).toBe(
          true,
        )
      },
      { timeout: 5_000 },
    )
    // Manual control is still held because unsubmitted input remains; queued prompt has NOT interleaved
    // and CLI session status accurately reflects `'manual'` rather than `'working'`.
    const midDetail = await svc.api.open(bot.id)
    expect(midDetail.bot.cliManualControl).toBe(true)
    expect(midDetail.bot.cliSessionStatus).toBe('manual')
    expect(midDetail.bot.queuedCount).toBe(1)

    // Clearing via Ctrl-U + Esc releases manual control and drains the queued prompt!
    await svc.api.writeCliTerminal(bot.id, '\x15\x1b')
    await vi.waitFor(
      async () => {
        const d = await svc.api.open(bot.id)
        expect(d.bot.busy).toBe(false)
        expect(d.bot.cliManualControl).toBe(false)
        expect(
          d.transcript.items.some(
            (i) => i.kind === 'assistant' && i.text.includes('Queued inbox turn drained only after manual input cleared'),
          ),
        ).toBe(true)
      },
      { timeout: 6_000 },
    )

    // 2. Bracketed paste with embedded newline does NOT prematurely start manualTurnActive until Enter is pressed!
    await svc.api.writeCliTerminal(bot.id, '\x1b[200~line one\nline two\x1b[201~')
    const duringPaste = await svc.api.open(bot.id)
    expect(duringPaste.bot.cliManualControl).toBe(true)
    expect(duringPaste.bot.busy).toBe(false)

    // Explicit abort() while manualControlActive is held on unsubmitted input clears it cleanly!
    await svc.api.abort(bot.id)
    const afterAbort = await svc.api.open(bot.id)
    expect(afterAbort.bot.cliManualControl).toBe(false)

    // 3. Multi-attachment ref-counting + detach-before-attach safety.
    const snap2 = await svc.api.attachCliTerminal(bot.id, { attachmentId: 'win-2' })
    expect(snap2.attached).toBe(true)
    expect(snap2.attachmentId).toBe('win-2')
    expect(snap2.scrollbackSeq).toBeGreaterThan(0)
    await svc.api.detachCliTerminal(bot.id, 'win-1')
    expect((await svc.api.open(bot.id)).bot.cliTerminalAttached).toBe(true)

    // 4. Hung manual `/compact` times out cleanly via compactionTimeoutMs instead of wedging!
    await svc.api.writeCliTerminal(bot.id, '/compact\r')
    await vi.waitFor(
      async () => {
        const d = await svc.api.open(bot.id)
        expect(d.bot.compacting).toBe(false)
        expect(d.bot.cliManualControl).toBe(false)
        expect(
          d.transcript.items.some((i) => i.kind === 'notice' && /compaction failed:.*timed out/i.test(i.text)),
        ).toBe(true)
      },
      { timeout: 5_000 },
    )

    await svc.api.detachCliTerminal(bot.id, 'win-2')
    expect((await svc.api.open(bot.id)).bot.cliTerminalAttached).toBe(false)

    // 5. Fast hasCliCompactableHistory boundary check in botsDb.
    const db = openBotsDb(path.join(dir, 'bots.sqlite'))
    try {
      expect(db.hasCliCompactableHistory(bot.id)).toBe(true)
      await svc.api.newConversation(bot.id)
      expect(db.hasCliCompactableHistory(bot.id)).toBe(false)
    } finally {
      db.close()
    }
  })

  it('keeps terminal data seq strictly monotonically increasing across resetConversation() and model-edit PTY restarts', async () => {
    const dir = await makeTempDir('opengit-cli-seq-monotonic-')
    const binDir = await makeTempDir('opengit-fake-agy-seq-')
    const fakeCli = await createFakeInteractiveAntigravityBin(binDir)
    await fakeCli.setScript({
      conversationId: 'agy-seq-conv-1',
      turns: [
        { response: 'Turn 1 before reset.' },
        { response: 'Turn 2 after reset.' },
        { response: 'Turn 3 after model restart.' },
      ],
    })

    const receivedSeqs: Array<{ seq: number; data: string }> = []
    const svc = createBotsApi({
      backend: createMinimalPiBackend(),
      dataDir: () => dir,
      toolCatalog: new BotToolRegistry(),
      antigravityCliBin: fakeCli.binPath,
      cliBotTimings: FAST_TIMINGS,
      emitEvent: () => undefined,
      emitCliTerminalEvent: (channel, payload) => {
        if (channel === 'bots:cli-terminal-data') {
          const ev = payload as { botId: string; data: string; seq: number }
          receivedSeqs.push({ seq: ev.seq, data: ev.data })
        }
      },
    })
    closeables.push(() => svc.shutdown())

    const bot = await svc.api.create({
      name: 'Seq Monotonic Bot',
      about: '',
      backend: 'cli-agent',
      harnessId: 'antigravity',
      cliModel: 'gemini-2.5-pro',
    })

    const snap1 = await svc.api.attachCliTerminal(bot.id, { attachmentId: 'seq-win-1' })
    expect(snap1.scrollbackSeq).toBeGreaterThanOrEqual(0)
    const seqBeforeTurn1 = snap1.scrollbackSeq

    await svc.api.prompt(bot.id, 'First prompt before reset')
    await vi.waitFor(
      async () => {
        const d = await svc.api.open(bot.id)
        expect(d.bot.busy).toBe(false)
        expect(d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Turn 1 before reset'))).toBe(
          true,
        )
      },
      { timeout: 6_000 },
    )
    const maxSeqBeforeReset = Math.max(seqBeforeTurn1, ...receivedSeqs.map((e) => e.seq))
    expect(maxSeqBeforeReset).toBeGreaterThan(0)
    const countBeforeReset = receivedSeqs.length

    // New conversation while terminal remains attached -> spawns a new PTY process;
    // all new terminal output chunks MUST have strictly increasing seq > maxSeqBeforeReset!
    await svc.api.newConversation(bot.id)
    await vi.waitFor(
      () => {
        expect(receivedSeqs.length).toBeGreaterThan(countBeforeReset)
      },
      { timeout: 5_000 },
    )
    const afterResetSeqs = receivedSeqs.slice(countBeforeReset).map((e) => e.seq)
    expect(afterResetSeqs[0]).toBeGreaterThan(maxSeqBeforeReset)
    for (let i = 1; i < afterResetSeqs.length; i++) {
      expect(afterResetSeqs[i]).toBeGreaterThan(afterResetSeqs[i - 1])
    }

    // Model edit while idle & attached -> restarts PTY cleanly; seq continues strictly increasing!
    const maxSeqBeforeModelRestart = receivedSeqs[receivedSeqs.length - 1].seq
    const countBeforeModelRestart = receivedSeqs.length
    await svc.api.update(bot.id, { cliModel: 'gemini-2.5-flash' })
    await vi.waitFor(
      () => {
        expect(receivedSeqs.length).toBeGreaterThan(countBeforeModelRestart)
      },
      { timeout: 5_000 },
    )
    const afterModelRestartSeqs = receivedSeqs.slice(countBeforeModelRestart).map((e) => e.seq)
    expect(afterModelRestartSeqs[0]).toBeGreaterThan(maxSeqBeforeModelRestart)
    for (let i = 1; i < afterModelRestartSeqs.length; i++) {
      expect(afterModelRestartSeqs[i]).toBeGreaterThan(afterModelRestartSeqs[i - 1])
    }

    // Verify full received sequence array is strictly increasing from start to finish.
    for (let i = 1; i < receivedSeqs.length; i++) {
      expect(receivedSeqs[i].seq).toBeGreaterThan(receivedSeqs[i - 1].seq)
    }
    await svc.api.detachCliTerminal(bot.id, 'seq-win-1')
  })
})

interface ControlledFakePty {
  pty: HiddenPtySession
  launchOptions: CreateHiddenPtyOptions
  spoolPath: string
  writes: string[]
  promptWrites: Array<{ text: string; at: number }>
  emitData: (chunk: string) => void
  emitExit: (info?: SessionExitInfo) => void
  appendHook: (payload: Record<string, unknown>) => Promise<void>
}

async function createControlledSessionFixture(opts?: {
  botId?: string
  initialConversationId?: string | null
  timings?: CliBotTimingOptions
  correlation?: { turnId?: string | null; requestId?: string | null }
  writePromptImpl?: (
    text: string,
    promptOpts: { submitDelayMs?: number } | undefined,
    ctrl: ControlledFakePty,
  ) => Promise<boolean>
}) {
  const homeDir = await makeTempDir('opengit-cli-dispatch-212-')
  const mcpBridge = createBotMcpBridgeServer()
  closeables.push(() => mcpBridge.close())
  const registry = new BotToolRegistry()
  const adapter = createAntigravityCliBotAdapter({ antigravityBin: process.execPath })
  const diagnostics: CliBotLifecycleDiagnosticEvent[] = []
  const events: AgentChatEvent[] = []
  const terminalChunks: string[] = []
  const spawned: ControlledFakePty[] = []
  let pidSeq = 50_000

  const handle = await createCliBotSessionHandle({
    botId: opts?.botId ?? 'bot-dispatch-212',
    getBotName: () => 'Dispatch Bot',
    homeDir,
    harnessId: 'antigravity',
    adapter,
    mcpBridge,
    registry,
    getProfileIdentity: () => defaultBotProfileIdentity(),
    initialModel: 'gemini-2.5-pro',
    initialReasoningEffort: 'medium',
    initialConversationId: opts?.initialConversationId ?? null,
    getActiveTurnCorrelation: opts?.correlation ? () => opts.correlation! : undefined,
    onLifecycleDiagnostic: (ev) => diagnostics.push(ev),
    onTerminalData: (chunk) => terminalChunks.push(chunk),
    timings: {
      readyFallbackMs: 600,
      readyAfterOutputMs: 120,
      promptAcceptanceTimeoutMs: 220,
      cancelGraceMs: 200,
      compactionTimeoutMs: 1_500,
      activeSyncPollMs: 30,
      submitDelayMs: 5,
      ...opts?.timings,
    },
    createPty: (launchOptions) => {
      const pid = ++pidSeq
      let live = true
      let cols = launchOptions.cols ?? 120
      let rows = launchOptions.rows ?? 36
      let scrollback = ''
      let seq = 0
      const dataListeners = new Set<(data: string, seq: number) => void>()
      const exitListeners = new Set<(info: SessionExitInfo) => void>()
      const writes: string[] = []
      const promptWrites: Array<{ text: string; at: number }> = []
      const spoolPath = launchOptions.env?.OPENGIT_CLI_BOT_SPOOL ?? ''

      const ctrl: ControlledFakePty = {
        pty: null as unknown as HiddenPtySession,
        launchOptions,
        spoolPath,
        writes,
        promptWrites,
        emitData(chunk: string) {
          if (!live) return
          const sanitized = launchOptions.sanitizeOutput ? launchOptions.sanitizeOutput(chunk) : chunk
          scrollback += sanitized
          seq += 1
          for (const cb of [...dataListeners]) cb(sanitized, seq)
        },
        emitExit(info: SessionExitInfo = { exitCode: 0 }) {
          if (!live) return
          live = false
          for (const cb of [...exitListeners]) cb(info)
        },
        async appendHook(payload: Record<string, unknown>) {
          if (!spoolPath) throw new Error('Missing spoolPath on fake PTY')
          await fs.appendFile(spoolPath, `${JSON.stringify(payload)}\n`, 'utf8')
        },
      }

      const pty: HiddenPtySession = {
        get pid() {
          return pid
        },
        get cols() {
          return cols
        },
        get rows() {
          return rows
        },
        isLive: () => live,
        write(data: string) {
          if (!live) return
          writes.push(data)
        },
        async writePrompt(text: string, promptOpts?: { submitDelayMs?: number }): Promise<boolean> {
          if (opts?.writePromptImpl) {
            return opts.writePromptImpl(text, promptOpts, ctrl)
          }
          if (!live) return false
          promptWrites.push({ text, at: Date.now() })
          return true
        },
        resize(nextCols: number, nextRows: number) {
          cols = nextCols
          rows = nextRows
        },
        getScrollback: () => scrollback,
        getScrollbackSnapshot: () => ({ data: scrollback, seq }),
        onData(cb) {
          dataListeners.add(cb)
          return () => dataListeners.delete(cb)
        },
        onExit(cb) {
          exitListeners.add(cb)
          return () => exitListeners.delete(cb)
        },
        async kill() {
          if (!live) return
          live = false
          for (const cb of [...exitListeners]) cb({ exitCode: 0 })
        },
      }
      ctrl.pty = pty
      spawned.push(ctrl)
      return pty
    },
  })
  closeables.push(() => handle.dispose())
  handle.subscribe((ev) => {
    if ('type' in ev && ev.type !== 'settled' && ev.type !== 'steer_delivered') {
      events.push(ev as AgentChatEvent)
    }
  })
  return { homeDir, handle, diagnostics, events, terminalChunks, spawned }
}

describe('CLI bot prompt dispatch readiness, acceptance, and diagnostics (Issue #212)', () => {
  it('exposes a 30-second default prompt-acceptance timeout constant', () => {
    expect(DEFAULT_PROMPT_ACCEPTANCE_TIMEOUT_MS).toBe(30_000)
  })

  it('1. serializes concurrent prompt and compact callers behind in-flight launch readiness while streaming startup output to attached terminals (FR-1, FR-4)', async () => {
    const fixture = await createControlledSessionFixture({
      correlation: { turnId: 'turn-concurrent-1', requestId: 'req-1001' },
      timings: {
        readyFallbackMs: 2_000,
        readyAfterOutputMs: 600,
        promptAcceptanceTimeoutMs: 1_000,
      },
    })

    // Caller A starts launch via attachTerminal (activePty becomes live immediately, but NOT ready yet).
    const attachPromise = fixture.handle.attachTerminal({ attachmentId: 'att-1' })
    await vi.waitFor(() => expect(fixture.spawned).toHaveLength(1))
    const ptyCtrl = fixture.spawned[0]

    // Emit startup banner (no ready glyph yet) -> terminal viewer receives startup output live!
    ptyCtrl.emitData('Booting Antigravity workspace...\r\n')
    expect(fixture.terminalChunks.join('')).toContain('Booting Antigravity workspace...')

    // Caller B concurrently dispatches an automated prompt while launchPromise / readiness is still in flight.
    const promptPromise = fixture.handle.prompt('Automated prompt during launch')

    // Give microtasks & timers time to run — automated prompt MUST NOT write before readiness resolves!
    await new Promise((r) => setTimeout(r, 120))
    expect(ptyCtrl.promptWrites).toHaveLength(0)
    expect(fixture.diagnostics.some((d) => d.type === 'readiness_resolved')).toBe(false)

    // Now resolve readiness via explicit CLI hook (`SessionStart`).
    await ptyCtrl.appendHook({ hookEventName: 'SessionStart', conversationId: 'conv-concurrent-1' })

    const snap = await attachPromise
    expect(snap.attached).toBe(true)
    await vi.waitFor(() => expect(ptyCtrl.promptWrites).toHaveLength(1))

    // Verify readiness_resolved strictly preceded prompt_write.
    const readyIdx = fixture.diagnostics.findIndex((d) => d.type === 'readiness_resolved')
    const writeIdx = fixture.diagnostics.findIndex((d) => d.type === 'prompt_write')
    expect(readyIdx).toBeGreaterThanOrEqual(0)
    expect(writeIdx).toBeGreaterThan(readyIdx)
    expect(fixture.diagnostics[readyIdx].readinessSource).toBe('cli_hook')
    expect(fixture.diagnostics[readyIdx].sessionStartObserved).toBe(true)

    // Finish the turn cleanly.
    await ptyCtrl.appendHook({
      hookEventName: 'PreInvocation',
      conversationId: 'conv-concurrent-1',
      lastUserInput: 'Automated prompt during launch',
    })
    await ptyCtrl.appendHook({
      hookEventName: 'Stop',
      conversationId: 'conv-concurrent-1',
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      lastAssistantMessage: 'Serialized after readiness.',
    })
    await promptPromise
    fixture.handle.detachTerminal('att-1')

    // Also verify concurrent `compact()` behind an in-flight launch cannot write `/compact` early.
    const compactFixture = await createControlledSessionFixture({
      timings: { readyFallbackMs: 2_000, readyAfterOutputMs: 600, compactionTimeoutMs: 2_000 },
    })
    const attach2 = compactFixture.handle.attachTerminal({ attachmentId: 'att-2' })
    await vi.waitFor(() => expect(compactFixture.spawned).toHaveLength(1))
    const ptyCtrl2 = compactFixture.spawned[0]
    const compactPromise = compactFixture.handle.compact!()

    await new Promise((r) => setTimeout(r, 100))
    expect(ptyCtrl2.promptWrites).toHaveLength(0)

    ptyCtrl2.emitData('Antigravity ready\r\n❯ ')
    await attach2
    await vi.waitFor(() => expect(ptyCtrl2.promptWrites).toHaveLength(1))
    expect(ptyCtrl2.promptWrites[0].text).toBe('/compact')

    ptyCtrl2.emitData('\r\nConversation compacted\r\n❯ ')
    await compactPromise
    compactFixture.handle.detachTerminal('att-2')
  })

  it('2. supports cold --conversation resume without SessionStart across PTY-signal, fallback-timer, and PreInvocation readiness (FR-2, FR-4)', async () => {
    // (a) Full createBotsApi + real node-pty fake CLI cold resume with omitSessionStart: true & omitReadyPrompt: true (fallback timer)
    const dir = await makeTempDir('opengit-cli-cold-resume-')
    const binDir = await makeTempDir('opengit-fake-agy-cold-resume-')
    const fakeCli = await createFakeInteractiveAntigravityBin(binDir)
    const lifecycleEvents: CliBotLifecycleDiagnosticEvent[] = []

    await fakeCli.setScript({
      conversationId: 'agy-cold-resume-165',
      omitSessionStart: true,
      omitReadyPrompt: true,
      turns: [{ response: 'Resumed cleanly without SessionStart.' }],
    })

    const svc = createBotsApi({
      backend: createMinimalPiBackend(),
      dataDir: () => dir,
      toolCatalog: new BotToolRegistry(),
      antigravityCliBin: fakeCli.binPath,
      cliBotTimings: {
        ...FAST_TIMINGS,
        readyFallbackMs: 180,
        promptAcceptanceTimeoutMs: 2_000,
      },
      onCliLifecycleDiagnostic: (ev) => lifecycleEvents.push(ev),
      emitEvent: () => undefined,
    })
    closeables.push(() => svc.shutdown())

    const bot = await svc.api.create({
      name: 'Cold Resume Bot',
      about: '',
      backend: 'cli-agent',
      harnessId: 'antigravity',
    })
    // Seed persisted conversationId to simulate cold restart resume with `--conversation`.
    svc.getDb()!.updateBot(bot.id, { cliSessionId: 'agy-cold-resume-165', updatedAt: Date.now() })

    await svc.api.prompt(bot.id, 'Continue resumed conversation')
    await vi.waitFor(
      async () => {
        const d = await svc.api.open(bot.id)
        expect(d.bot.busy).toBe(false)
        expect(
          d.transcript.items.some(
            (i) => i.kind === 'assistant' && i.text.includes('Resumed cleanly without SessionStart.'),
          ),
        ).toBe(true)
      },
      { timeout: 6_000 },
    )

    const procs = await fakeCli.readProcesses()
    expect(procs).toHaveLength(1)
    expect(procs[0].conversationArg).toBe('agy-cold-resume-165')

    const readinessEvent = lifecycleEvents.find((e) => e.type === 'readiness_resolved')
    expect(readinessEvent).toBeDefined()
    expect(readinessEvent?.readinessSource).toBe('fallback_timer')
    expect(readinessEvent?.sessionStartObserved).toBe(false)
    expect(readinessEvent?.resumed).toBe(true)

    const acceptedEvent = lifecycleEvents.find((e) => e.type === 'prompt_accepted')
    expect(acceptedEvent).toBeDefined()
    expect(acceptedEvent?.acceptanceSignal).toBe('PreInvocation')
    expect(acceptedEvent?.turnId).toBeTruthy()
    expect(acceptedEvent?.requestId).toBeTruthy()

    // (b) Cold resume where readiness resolves via startup PreInvocation without SessionStart (Antigravity 1.6.5 pattern)
    const hookFixture = await createControlledSessionFixture({
      initialConversationId: 'agy-cold-preinv-165',
      timings: { readyFallbackMs: 2_000, readyAfterOutputMs: 600, promptAcceptanceTimeoutMs: 600 },
    })
    const promptP = hookFixture.handle.prompt('Resumed prompt after PreInvocation startup')
    await vi.waitFor(() => expect(hookFixture.spawned).toHaveLength(1))
    const ptyCtrl = hookFixture.spawned[0]
    expect(ptyCtrl.launchOptions.args).toContain('--conversation')
    expect(ptyCtrl.launchOptions.args).toContain('agy-cold-preinv-165')

    // Emit startup PreInvocation without SessionStart before prompt is written -> resolves readiness cleanly!
    await ptyCtrl.appendHook({ hookEventName: 'PreInvocation', conversationId: 'agy-cold-preinv-165', invocationNum: 0 })
    await vi.waitFor(() => expect(ptyCtrl.promptWrites).toHaveLength(1))

    const hookReady = hookFixture.diagnostics.find((d) => d.type === 'readiness_resolved')
    expect(hookReady?.readinessSource).toBe('cli_hook')
    expect(hookReady?.readinessDetail).toBe('PreInvocation')
    expect(hookReady?.sessionStartObserved).toBe(false)
    // Startup PreInvocation must NOT have prematurely counted as prompt_accepted before writePrompt!
    expect(hookFixture.diagnostics.some((d) => d.type === 'prompt_accepted')).toBe(false)

    // Now accept the actual prompt via PreInvocation + Stop.
    await ptyCtrl.appendHook({
      hookEventName: 'PreInvocation',
      conversationId: 'agy-cold-preinv-165',
      lastUserInput: 'Resumed prompt after PreInvocation startup',
    })
    await ptyCtrl.appendHook({
      hookEventName: 'Stop',
      conversationId: 'agy-cold-preinv-165',
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      lastAssistantMessage: 'Accepted after startup PreInvocation.',
    })
    await promptP
    expect(hookFixture.diagnostics.find((d) => d.type === 'prompt_accepted')?.acceptanceSignal).toBe('PreInvocation')
  })

  it('3. clears the acceptance timer on every supported acceptance signal while ignoring stale events and local PTY echo (FR-2, FR-3, FR-4)', async () => {
    const ACCEPT_TIMEOUT_MS = 180
    const PAST_TIMEOUT_WAIT_MS = 260

    // Helper: create a ready session with a known transcript path so all 5 signals can be verified cleanly.
    const setupReady = async () => {
      const fixture = await createControlledSessionFixture({
        initialConversationId: 'conv-signals-1',
        timings: {
          readyFallbackMs: 500,
          readyAfterOutputMs: 60,
          promptAcceptanceTimeoutMs: ACCEPT_TIMEOUT_MS,
          activeSyncPollMs: 25,
          submitDelayMs: 5,
        },
      })
      const transcriptPath = path.join(fixture.homeDir, '.fake-transcript', 'transcript_full.jsonl')
      await fs.mkdir(path.dirname(transcriptPath), { recursive: true })
      await fs.writeFile(transcriptPath, '', 'utf8')

      const attachP = fixture.handle.attachTerminal({ attachmentId: 'sig-att' })
      await vi.waitFor(() => expect(fixture.spawned).toHaveLength(1))
      const ptyCtrl = fixture.spawned[0]
      await ptyCtrl.appendHook({
        hookEventName: 'SessionStart',
        conversationId: 'conv-signals-1',
        transcriptPath,
      })
      await attachP
      fixture.handle.detachTerminal('sig-att')
      return { ...fixture, ptyCtrl, transcriptPath }
    }

    // (a) PreInvocation clears acceptance timer
    {
      const f = await setupReady()
      const p = f.handle.prompt('Signal test PreInvocation')
      await vi.waitFor(() => expect(f.ptyCtrl.promptWrites).toHaveLength(1))
      await f.ptyCtrl.appendHook({
        hookEventName: 'PreInvocation',
        conversationId: 'conv-signals-1',
        lastUserInput: 'Signal test PreInvocation',
      })
      await vi.waitFor(() => expect(f.diagnostics.some((d) => d.type === 'prompt_accepted')).toBe(true))
      expect(f.diagnostics.find((d) => d.type === 'prompt_accepted')?.acceptanceSignal).toBe('PreInvocation')
      // Wait well past ACCEPT_TIMEOUT_MS to prove timer was cleared!
      await new Promise((r) => setTimeout(r, PAST_TIMEOUT_WAIT_MS))
      expect(f.diagnostics.some((d) => d.type === 'acceptance_timeout')).toBe(false)
      await f.ptyCtrl.appendHook({
        hookEventName: 'Stop',
        conversationId: 'conv-signals-1',
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        lastAssistantMessage: 'Done PreInvocation',
      })
      await p
    }

    // (b) PreToolUse clears acceptance timer (without PreInvocation)
    {
      const f = await setupReady()
      const p = f.handle.prompt('Signal test PreToolUse')
      await vi.waitFor(() => expect(f.ptyCtrl.promptWrites).toHaveLength(1))
      await f.ptyCtrl.appendHook({
        hookEventName: 'PreToolUse',
        conversationId: 'conv-signals-1',
        toolCall: { id: 'call-fresh-1', name: 'read_file', args: { Path: '/tmp/a.txt' } },
      })
      await vi.waitFor(() => expect(f.diagnostics.some((d) => d.type === 'prompt_accepted')).toBe(true))
      expect(f.diagnostics.find((d) => d.type === 'prompt_accepted')?.acceptanceSignal).toBe('PreToolUse')
      await new Promise((r) => setTimeout(r, PAST_TIMEOUT_WAIT_MS))
      expect(f.diagnostics.some((d) => d.type === 'acceptance_timeout')).toBe(false)
      await f.ptyCtrl.appendHook({
        hookEventName: 'PostToolUse',
        conversationId: 'conv-signals-1',
        toolCall: { id: 'call-fresh-1', name: 'read_file', args: { Path: '/tmp/a.txt' } },
        output: 'ok',
      })
      await f.ptyCtrl.appendHook({
        hookEventName: 'Stop',
        conversationId: 'conv-signals-1',
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        lastAssistantMessage: 'Done PreToolUse',
      })
      await p
    }

    // (c) Stop clears acceptance timer (without PreInvocation/PreToolUse)
    {
      const f = await setupReady()
      const p = f.handle.prompt('Signal test Stop')
      await vi.waitFor(() => expect(f.ptyCtrl.promptWrites).toHaveLength(1))
      await f.ptyCtrl.appendHook({
        hookEventName: 'Stop',
        conversationId: 'conv-signals-1',
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        lastAssistantMessage: 'Fast stop reply',
      })
      await p
      expect(f.diagnostics.find((d) => d.type === 'prompt_accepted')?.acceptanceSignal).toBe('Stop')
      expect(f.diagnostics.some((d) => d.type === 'acceptance_timeout')).toBe(false)
    }

    // (d) Genuine assistant output in transcript clears acceptance timer (without hooks)
    {
      const f = await setupReady()
      const p = f.handle.prompt('Signal test assistant output')
      await vi.waitFor(() => expect(f.ptyCtrl.promptWrites).toHaveLength(1))
      await fs.appendFile(
        f.transcriptPath,
        `${JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', content: 'Streaming answer from transcript.' })}\n`,
        'utf8',
      )
      await vi.waitFor(() => expect(f.diagnostics.some((d) => d.type === 'prompt_accepted')).toBe(true))
      expect(f.diagnostics.find((d) => d.type === 'prompt_accepted')?.acceptanceSignal).toBe('assistant_output')
      await new Promise((r) => setTimeout(r, PAST_TIMEOUT_WAIT_MS))
      expect(f.diagnostics.some((d) => d.type === 'acceptance_timeout')).toBe(false)
      await f.ptyCtrl.appendHook({
        hookEventName: 'Stop',
        conversationId: 'conv-signals-1',
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
      })
      await p
    }

    // (e) Transcript growth (matching USER_INPUT) clears acceptance timer (without hooks or assistant output yet)
    {
      const f = await setupReady()
      const p = f.handle.prompt('Signal test transcript growth')
      await vi.waitFor(() => expect(f.ptyCtrl.promptWrites).toHaveLength(1))
      await fs.appendFile(
        f.transcriptPath,
        `${JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          content: '<USER_REQUEST>\nSignal test transcript growth\n</USER_REQUEST>',
        })}\n`,
        'utf8',
      )
      await vi.waitFor(() => expect(f.diagnostics.some((d) => d.type === 'prompt_accepted')).toBe(true))
      expect(f.diagnostics.find((d) => d.type === 'prompt_accepted')?.acceptanceSignal).toBe('transcript_growth')
      await new Promise((r) => setTimeout(r, PAST_TIMEOUT_WAIT_MS))
      expect(f.diagnostics.some((d) => d.type === 'acceptance_timeout')).toBe(false)
      await f.ptyCtrl.appendHook({
        hookEventName: 'Stop',
        conversationId: 'conv-signals-1',
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        lastAssistantMessage: 'Done after transcript growth',
      })
      await p
    }

    // (f) Local PTY echo, late SessionStart, stale PreInvocation+Stop, stale PreToolUse ID,
    // stale fullyIdle:false Stop, stale USER_CANCELED Stop, and stale transcript USER_INPUT MUST NOT accept!
    {
      const f = await setupReady()

      // Seed a completed Turn 1 with tool call ID `call-stale-prior` so it enters priorAttemptToolCallIds.
      const seedP = f.handle.prompt('Prior turn one prompt')
      await vi.waitFor(() => expect(f.ptyCtrl.promptWrites).toHaveLength(1))
      await f.ptyCtrl.appendHook({
        hookEventName: 'PreToolUse',
        conversationId: 'conv-signals-1',
        toolCall: { id: 'call-stale-prior', name: 'read_file', args: { Path: '/tmp/old.txt' } },
      })
      await f.ptyCtrl.appendHook({
        hookEventName: 'PostToolUse',
        conversationId: 'conv-signals-1',
        toolCall: { id: 'call-stale-prior', name: 'read_file', args: { Path: '/tmp/old.txt' } },
        output: 'old',
      })
      await f.ptyCtrl.appendHook({
        hookEventName: 'Stop',
        conversationId: 'conv-signals-1',
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        lastAssistantMessage: 'Seed complete.',
      })
      await seedP

      const diagCountBefore = f.diagnostics.length
      const p2 = f.handle.prompt('Current dropped prompt two')
      await vi.waitFor(() => expect(f.ptyCtrl.promptWrites).toHaveLength(2))

      // 1) Local PTY echo of submitted prompt + ANSI redraws + idle prompt glyph
      f.ptyCtrl.emitData('\x1b[36m❯ Current dropped prompt two\x1b[0m\r\n❯ ')
      // 2) Late SessionStart
      await f.ptyCtrl.appendHook({ hookEventName: 'SessionStart', conversationId: 'conv-signals-1' })
      // 3) Stale PreInvocation from prior attempt followed by its trailing Stop
      await f.ptyCtrl.appendHook({
        hookEventName: 'PreInvocation',
        conversationId: 'conv-signals-1',
        lastUserInput: 'Prior turn one prompt',
      })
      await f.ptyCtrl.appendHook({
        hookEventName: 'Stop',
        conversationId: 'conv-signals-1',
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
      })
      // 4) Stale PreToolUse reusing prior tool call ID
      await f.ptyCtrl.appendHook({
        hookEventName: 'PreToolUse',
        conversationId: 'conv-signals-1',
        toolCall: { id: 'call-stale-prior', name: 'read_file', args: { Path: '/tmp/old.txt' } },
      })
      // 5) Stop with fullyIdle: false
      await f.ptyCtrl.appendHook({
        hookEventName: 'Stop',
        conversationId: 'conv-signals-1',
        fullyIdle: false,
      })
      // 6) Stale USER_CANCELED Stop when current attempt was not aborted/manually cancelled
      await f.ptyCtrl.appendHook({
        hookEventName: 'Stop',
        conversationId: 'conv-signals-1',
        terminationReason: 'USER_CANCELED',
        fullyIdle: true,
      })
      // 7) Stale USER_INPUT in transcript for prior prompt
      await fs.appendFile(
        f.transcriptPath,
        `${JSON.stringify({
          step_index: 99,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          content: '<USER_REQUEST>\nPrior turn one prompt\n</USER_REQUEST>',
        })}\n`,
        'utf8',
      )

      // Turn 2 MUST still time out — none of the above may accept it!
      await p2
      const turn2Diags = f.diagnostics.slice(diagCountBefore)
      expect(turn2Diags.some((d) => d.type === 'prompt_accepted')).toBe(false)
      expect(turn2Diags.some((d) => d.type === 'acceptance_timeout')).toBe(true)
      expect(turn2Diags.some((d) => d.type === 'terminal_failure' && d.failureKind === 'acceptance_timeout')).toBe(true)
      expect(f.handle.isStreaming).toBe(false)
      // Must NOT have resent the prompt!
      expect(f.ptyCtrl.promptWrites).toHaveLength(2)
    }
  })

  it('4. times out dropped input with a clear error without resending, preserves durable-inbox/direct-response semantics, and persists non-sensitive diagnostics across CLI restarts (FR-3, FR-4)', async () => {
    const dir = await makeTempDir('opengit-cli-dropped-input-')
    const binDir = await makeTempDir('opengit-fake-agy-dropped-')
    const fakeCli = await createFakeInteractiveAntigravityBin(binDir)
    const lifecycleEvents: CliBotLifecycleDiagnosticEvent[] = []

    const SECRET_PROMPT = 'SUPER_SECRET_USER_PROMPT_VALUE_98765'
    const SECRET_ATTACHMENT = 'TOP_SECRET_ATTACHMENT_BODY_54321'

    await fakeCli.setScript({
      conversationId: 'agy-dropped-conv-1',
      turns: [
        { dropPrompt: true, echoPrompt: true }, // Turn 0: echoed locally, never accepted -> times out!
        { response: 'Follow-up turn succeeded after earlier timeout.' }, // Turn 1: proves session/inbox stays healthy
        { response: 'Reply after CLI restart (launch attempt 2).' }, // Turn 2: runs on restarted PTY
      ],
    })

    const svc = createBotsApi({
      backend: createMinimalPiBackend(),
      dataDir: () => dir,
      toolCatalog: new BotToolRegistry(),
      antigravityCliBin: fakeCli.binPath,
      cliBotTimings: {
        ...FAST_TIMINGS,
        promptAcceptanceTimeoutMs: 220,
      },
      onCliLifecycleDiagnostic: (ev) => lifecycleEvents.push(ev),
      emitEvent: () => undefined,
    })
    closeables.push(() => svc.shutdown())

    const bot = await svc.api.create({
      name: 'Dropped Input Bot',
      about: '',
      backend: 'cli-agent',
      harnessId: 'antigravity',
      cliModel: 'gemini-2.5-pro',
    })

    // Send prompt with sensitive body + attachment -> fake CLI echoes it and drops submission.
    await svc.api.prompt(bot.id, SECRET_PROMPT, {
      attachments: [
        {
          name: 'secret-doc.txt',
          mimeType: 'text/plain',
          data: Buffer.from(SECRET_ATTACHMENT).toString('base64'),
        },
      ],
    })

    await vi.waitFor(
      async () => {
        const d = await svc.api.open(bot.id)
        expect(d.bot.busy).toBe(false)
        expect(d.bot.cliSessionStatus).toBe('idle')
        expect(
          d.transcript.items.some(
            (i) =>
              i.kind === 'assistant' &&
              typeof i.error === 'string' &&
              /did not accept the prompt within/i.test(i.error) &&
              /not resent automatically/i.test(i.error),
          ),
        ).toBe(true)
      },
      { timeout: 6_000 },
    )

    // Verify prompt was written ONCE and NEVER automatically resent!
    const turnsAfterTimeout = await fakeCli.readTurns()
    expect(turnsAfterTimeout).toHaveLength(1)

    // Subsequent prompt on the same bot must still succeed cleanly!
    await svc.api.prompt(bot.id, 'Next prompt after timeout')
    await vi.waitFor(
      async () => {
        const d = await svc.api.open(bot.id)
        expect(d.bot.busy).toBe(false)
        expect(
          d.transcript.items.some(
            (i) => i.kind === 'assistant' && i.text.includes('Follow-up turn succeeded after earlier timeout.'),
          ),
        ).toBe(true)
      },
      { timeout: 6_000 },
    )

    // Trigger a CLI restart via model update -> launchAttempt increments to 2.
    await svc.api.update(bot.id, { cliModel: 'gemini-2.5-flash' })
    await svc.api.prompt(bot.id, 'Turn after restart')
    await vi.waitFor(
      async () => {
        const d = await svc.api.open(bot.id)
        expect(d.bot.busy).toBe(false)
        expect(
          d.transcript.items.some(
            (i) => i.kind === 'assistant' && i.text.includes('Reply after CLI restart (launch attempt 2).'),
          ),
        ).toBe(true)
      },
      { timeout: 6_000 },
    )

    // Inspect persistent per-bot lifecycle diagnostics file on disk across CLI restarts!
    const lifecyclePath = cliBotLifecycleLogFilePath(bot.homeDir)
    expect(existsSync(lifecyclePath)).toBe(true)
    const rawLifecycle = await fs.readFile(lifecyclePath, 'utf8')
    const persistedEvents = rawLifecycle
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as CliBotLifecycleDiagnosticEvent)

    // Must preserve BOTH launchAttempt 1 (including timeout) AND launchAttempt 2 after CLI restart!
    expect(persistedEvents.some((e) => e.launchAttempt === 1 && e.type === 'launch_start')).toBe(true)
    expect(persistedEvents.some((e) => e.launchAttempt === 1 && e.type === 'pty_live')).toBe(true)
    expect(persistedEvents.some((e) => e.launchAttempt === 1 && e.type === 'readiness_resolved')).toBe(true)
    expect(persistedEvents.some((e) => e.launchAttempt === 1 && e.type === 'prompt_write' && e.written === true)).toBe(
      true,
    )
    expect(persistedEvents.some((e) => e.launchAttempt === 1 && e.type === 'acceptance_timeout')).toBe(true)
    expect(
      persistedEvents.some((e) => e.launchAttempt === 1 && e.type === 'terminal_failure' && e.failureKind === 'acceptance_timeout'),
    ).toBe(true)
    expect(persistedEvents.some((e) => e.launchAttempt === 1 && e.type === 'prompt_accepted')).toBe(true)
    expect(persistedEvents.some((e) => e.launchAttempt === 2 && e.type === 'launch_start')).toBe(true)
    expect(persistedEvents.some((e) => e.launchAttempt === 2 && e.type === 'prompt_accepted')).toBe(true)

    // Correlated by botId, turnId, requestId, and launchAttempt!
    const timeoutEv = persistedEvents.find((e) => e.type === 'acceptance_timeout')!
    expect(timeoutEv.botId).toBe(bot.id)
    expect(timeoutEv.turnId).toBeTruthy()
    expect(timeoutEv.requestId).toBeTruthy()
    expect(timeoutEv.launchAttempt).toBe(1)

    // Must NOT leak prompt text, attachment contents, MCP bearer tokens, or scrollback!
    expect(rawLifecycle).not.toContain(SECRET_PROMPT)
    expect(rawLifecycle).not.toContain(SECRET_ATTACHMENT)
    expect(rawLifecycle).not.toMatch(/Bearer\s+[A-Za-z0-9_-]{12,}/)
    expect(rawLifecycle).not.toContain('Antigravity CLI ready')

    // Also verify direct-response obligation is NOT retried when a direct bot-origin turn times out.
    let beforeSettleOutcome: string | null = null
    const directFixture = await createControlledSessionFixture({
      timings: { readyFallbackMs: 200, promptAcceptanceTimeoutMs: 120 },
    })
    const directMcpBridge = createBotMcpBridgeServer()
    closeables.push(() => directMcpBridge.close())
    const directHandle = await createCliBotSessionHandle({
      botId: 'bot-direct-timeout',
      getBotName: () => 'Direct Timeout Bot',
      homeDir: directFixture.homeDir,
      harnessId: 'antigravity',
      adapter: createAntigravityCliBotAdapter({ antigravityBin: process.execPath }),
      mcpBridge: directMcpBridge,
      registry: new BotToolRegistry(),
      getProfileIdentity: () => defaultBotProfileIdentity(),
      initialModel: null,
      initialReasoningEffort: null,
      initialConversationId: null,
      timings: { readyFallbackMs: 80, promptAcceptanceTimeoutMs: 120, activeSyncPollMs: 25, submitDelayMs: 5 },
      beforeSettle: ({ outcome }) => {
        beforeSettleOutcome = outcome
        return { continueMessage: 'Should never be sent on timeout error!' }
      },
      createPty: () => {
        let live = true
        const dataCbs = new Set<(d: string, s: number) => void>()
        const exitCbs = new Set<(i: SessionExitInfo) => void>()
        setTimeout(() => {
          for (const cb of dataCbs) cb('Antigravity ready\r\n❯ ', 1)
        }, 10)
        return {
          pid: 60_001,
          cols: 120,
          rows: 36,
          isLive: () => live,
          write: () => {},
          writePrompt: async () => true,
          resize: () => {},
          getScrollback: () => '',
          getScrollbackSnapshot: () => ({ data: '', seq: 0 }),
          onData: (cb) => {
            dataCbs.add(cb)
            return () => dataCbs.delete(cb)
          },
          onExit: (cb) => {
            exitCbs.add(cb)
            return () => exitCbs.delete(cb)
          },
          kill: async () => {
            if (!live) return
            live = false
            for (const cb of exitCbs) cb({ exitCode: 0 })
          },
        }
      },
    })
    closeables.push(() => directHandle.dispose())
    await directHandle.prompt('Direct request whose input is dropped')
    expect(beforeSettleOutcome).toBe('error')
    expect(directHandle.isStreaming).toBe(false)
  })

  it('5. cleans up all timers and waiters on abort, cancellation, process exit, and disposal during startup, write, and acceptance (FR-3)', async () => {
    // 5a. Abort during startup readiness wait settles promptly (does not wait for 10s readyFallbackMs)
    {
      const f = await createControlledSessionFixture({
        timings: { readyFallbackMs: 10_000, readyAfterOutputMs: 10_000, promptAcceptanceTimeoutMs: 10_000 },
      })
      const started = Date.now()
      const p = f.handle.prompt('Abort during startup')
      await vi.waitFor(() => expect(f.spawned).toHaveLength(1))
      await f.handle.abort()
      await p
      expect(Date.now() - started).toBeLessThan(1_500)
      expect(f.handle.isStreaming).toBe(false)
      expect(f.spawned[0].promptWrites).toHaveLength(0)
      expect(f.diagnostics.some((d) => d.type === 'terminal_failure' && d.failureKind === 'aborted')).toBe(true)
    }

    // 5b. Dispose during startup readiness wait settles promptly without hanging
    {
      const f = await createControlledSessionFixture({
        timings: { readyFallbackMs: 10_000, readyAfterOutputMs: 10_000, promptAcceptanceTimeoutMs: 10_000 },
      })
      const started = Date.now()
      const p = f.handle.prompt('Dispose during startup')
      await vi.waitFor(() => expect(f.spawned).toHaveLength(1))
      f.handle.dispose()
      await p
      expect(Date.now() - started).toBeLessThan(1_500)
      expect(f.handle.isStreaming).toBe(false)
    }

    // 5c. Process exit during startup readiness wait fails promptly with clear error
    {
      const f = await createControlledSessionFixture({
        timings: { readyFallbackMs: 10_000, readyAfterOutputMs: 10_000 },
      })
      const started = Date.now()
      const p = f.handle.prompt('Exit during startup')
      await vi.waitFor(() => expect(f.spawned).toHaveLength(1))
      f.spawned[0].emitExit({ exitCode: 17 })
      await p
      expect(Date.now() - started).toBeLessThan(1_500)
      expect(f.handle.isStreaming).toBe(false)
      expect(f.events.some((e) => e.type === 'message_end' && /exited before becoming ready/i.test(e.error ?? ''))).toBe(
        true,
      )
      expect(f.diagnostics.some((d) => d.type === 'terminal_failure' && d.failureKind === 'process_exit')).toBe(true)
    }

    // 5d. Abort and dispose during in-flight writePrompt settle promptly without arming acceptance timer
    {
      let releaseWrite!: (val: boolean) => void
      const f = await createControlledSessionFixture({
        timings: { readyFallbackMs: 100, promptAcceptanceTimeoutMs: 120, cancelGraceMs: 100 },
        writePromptImpl: () =>
          new Promise<boolean>((resolve) => {
            releaseWrite = resolve
          }),
      })
      const p = f.handle.prompt('Abort during writePrompt')
      await vi.waitFor(() => expect(typeof releaseWrite).toBe('function'))
      const abortP = f.handle.abort()
      releaseWrite(true)
      await Promise.all([abortP, p])
      expect(f.handle.isStreaming).toBe(false)
      await new Promise((r) => setTimeout(r, 180))
      expect(f.diagnostics.some((d) => d.type === 'acceptance_timeout')).toBe(false)
    }

    {
      let releaseWrite!: (val: boolean) => void
      const f = await createControlledSessionFixture({
        timings: { readyFallbackMs: 100, promptAcceptanceTimeoutMs: 120 },
        writePromptImpl: () =>
          new Promise<boolean>((resolve) => {
            releaseWrite = resolve
          }),
      })
      const p = f.handle.prompt('Dispose during writePrompt')
      await vi.waitFor(() => expect(typeof releaseWrite).toBe('function'))
      f.handle.dispose()
      releaseWrite(true)
      await p
      expect(f.handle.isStreaming).toBe(false)
      await new Promise((r) => setTimeout(r, 180))
      expect(f.diagnostics.some((d) => d.type === 'acceptance_timeout')).toBe(false)
    }

    // 5e. Abort during acceptance window clears acceptance timer and settles promptly
    {
      const f = await createControlledSessionFixture({
        timings: { readyFallbackMs: 80, promptAcceptanceTimeoutMs: 5_000, cancelGraceMs: 120 },
      })
      const started = Date.now()
      const p = f.handle.prompt('Abort during acceptance')
      await vi.waitFor(() => expect(f.spawned[0]?.promptWrites.length).toBe(1))
      await f.handle.abort()
      await p
      expect(Date.now() - started).toBeLessThan(1_500)
      expect(f.handle.isStreaming).toBe(false)
      expect(f.diagnostics.some((d) => d.type === 'acceptance_timeout')).toBe(false)
    }

    // 5f. Manual terminal Esc cancellation during acceptance window clears acceptance timer and settles cleanly
    {
      const f = await createControlledSessionFixture({
        timings: { readyFallbackMs: 80, promptAcceptanceTimeoutMs: 200 },
      })
      const p = f.handle.prompt('Manual Esc during acceptance')
      await vi.waitFor(() => expect(f.spawned[0]?.promptWrites.length).toBe(1))
      f.handle.writeTerminal('\x1b')
      await f.spawned[0].appendHook({
        hookEventName: 'Stop',
        terminationReason: 'USER_CANCELED',
        fullyIdle: true,
      })
      await p
      expect(f.handle.isStreaming).toBe(false)
      expect(f.handle.lastAbortWasManualTerminalCancel).toBe(true)
      await new Promise((r) => setTimeout(r, 260))
      expect(f.diagnostics.some((d) => d.type === 'acceptance_timeout')).toBe(false)
    }

    // 5g. Process exit during acceptance window clears acceptance timer and reports exit error promptly
    {
      const f = await createControlledSessionFixture({
        timings: { readyFallbackMs: 80, promptAcceptanceTimeoutMs: 5_000 },
      })
      const started = Date.now()
      const p = f.handle.prompt('Exit during acceptance')
      await vi.waitFor(() => expect(f.spawned[0]?.promptWrites.length).toBe(1))
      f.spawned[0].emitExit({ exitCode: 9 })
      await p
      expect(Date.now() - started).toBeLessThan(1_500)
      expect(f.handle.isStreaming).toBe(false)
      expect(f.events.some((e) => e.type === 'message_end' && /exited unexpectedly/i.test(e.error ?? ''))).toBe(true)
      expect(f.diagnostics.some((d) => d.type === 'acceptance_timeout')).toBe(false)
      expect(f.diagnostics.some((d) => d.type === 'terminal_failure' && d.failureKind === 'process_exit')).toBe(true)
    }

    // 5h. Disposal during acceptance window clears acceptance timer and resolves waiter immediately
    {
      const f = await createControlledSessionFixture({
        timings: { readyFallbackMs: 80, promptAcceptanceTimeoutMs: 180 },
      })
      const started = Date.now()
      const p = f.handle.prompt('Dispose during acceptance')
      await vi.waitFor(() => expect(f.spawned[0]?.promptWrites.length).toBe(1))
      f.handle.dispose()
      await p
      expect(Date.now() - started).toBeLessThan(500)
      expect(f.handle.isStreaming).toBe(false)
      await new Promise((r) => setTimeout(r, 250))
      expect(f.diagnostics.some((d) => d.type === 'acceptance_timeout')).toBe(false)
    }
  })

  it('6. preserves prompt error reporting on unsuccessful writePrompt (returns false or throws) without waiting for acceptance timeout (FR-3, FR-4)', async () => {
    // (a) writePrompt returns false
    {
      const f = await createControlledSessionFixture({
        timings: { readyFallbackMs: 80, promptAcceptanceTimeoutMs: 10_000 },
        writePromptImpl: async () => false,
      })
      const started = Date.now()
      await f.handle.prompt('Prompt with false write')
      expect(Date.now() - started).toBeLessThan(1_500)
      expect(f.handle.isStreaming).toBe(false)
      expect(f.events.some((e) => e.type === 'message_end' && /no longer running/i.test(e.error ?? ''))).toBe(true)
      expect(f.diagnostics.some((d) => d.type === 'prompt_write' && d.written === false)).toBe(true)
      expect(f.diagnostics.some((d) => d.type === 'terminal_failure' && d.failureKind === 'write_failed')).toBe(true)
      expect(f.diagnostics.some((d) => d.type === 'acceptance_timeout')).toBe(false)
    }

    // (b) writePrompt throws synchronously/asynchronously
    {
      const f = await createControlledSessionFixture({
        timings: { readyFallbackMs: 80, promptAcceptanceTimeoutMs: 10_000 },
        writePromptImpl: async () => {
          throw new Error('EIO broken pipe')
        },
      })
      const started = Date.now()
      await f.handle.prompt('Prompt with throwing write')
      expect(Date.now() - started).toBeLessThan(1_500)
      expect(f.handle.isStreaming).toBe(false)
      expect(f.events.some((e) => e.type === 'message_end' && /EIO broken pipe/i.test(e.error ?? ''))).toBe(true)
      expect(f.diagnostics.some((d) => d.type === 'prompt_write' && d.written === false)).toBe(true)
      expect(f.diagnostics.some((d) => d.type === 'terminal_failure' && d.failureKind === 'write_failed')).toBe(true)
    }
  })

  it('7. resets stale-turn hook depth cleanly on mismatched Stop.lastUserInput, turn cleanup, and subsequent acceptance (Review finding #1)', async () => {
    const f = await createControlledSessionFixture({
      initialConversationId: 'conv-stale-depth-1',
      timings: {
        readyFallbackMs: 200,
        readyAfterOutputMs: 40,
        promptAcceptanceTimeoutMs: 180,
        activeSyncPollMs: 25,
        submitDelayMs: 5,
      },
    })

    // Make PTY ready.
    const attachP = f.handle.attachTerminal({ attachmentId: 'sd-att' })
    await vi.waitFor(() => expect(f.spawned).toHaveLength(1))
    const ptyCtrl = f.spawned[0]
    await ptyCtrl.appendHook({ hookEventName: 'SessionStart', conversationId: 'conv-stale-depth-1' })
    await attachP
    f.handle.detachTerminal('sd-att')

    // (a) Stale PreInvocation + stale Stop WITH mismatched lastUserInput must decrement ignoringStaleTurnDepth
    // so a valid PreToolUse + Stop for the CURRENT turn still accepts and completes cleanly!
    const diagBeforeA = f.diagnostics.length
    const turnA = f.handle.prompt('Current turn A prompt')
    await vi.waitFor(() => expect(ptyCtrl.promptWrites).toHaveLength(1))

    await ptyCtrl.appendHook({
      hookEventName: 'PreInvocation',
      conversationId: 'conv-stale-depth-1',
      lastUserInput: 'Stale earlier prompt X',
    })
    await ptyCtrl.appendHook({
      hookEventName: 'Stop',
      conversationId: 'conv-stale-depth-1',
      lastUserInput: 'Stale earlier prompt X',
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
    })
    await ptyCtrl.appendHook({
      hookEventName: 'PreToolUse',
      conversationId: 'conv-stale-depth-1',
      toolCall: { id: 'call-turn-a-1', name: 'read_file', args: { Path: '/tmp/a.txt' } },
    })
    await ptyCtrl.appendHook({
      hookEventName: 'PostToolUse',
      conversationId: 'conv-stale-depth-1',
      toolCall: { id: 'call-turn-a-1', name: 'read_file', args: { Path: '/tmp/a.txt' } },
      output: 'file contents A',
    })
    await ptyCtrl.appendHook({
      hookEventName: 'Stop',
      conversationId: 'conv-stale-depth-1',
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      lastAssistantMessage: 'Turn A succeeded after stale Stop with lastUserInput.',
    })
    await turnA

    const diagsA = f.diagnostics.slice(diagBeforeA)
    expect(diagsA.find((d) => d.type === 'prompt_accepted')?.acceptanceSignal).toBe('PreToolUse')
    expect(diagsA.some((d) => d.type === 'acceptance_timeout')).toBe(false)
    expect(f.events.some((e) => e.type === 'text' && e.delta.includes('Turn A succeeded'))).toBe(true)

    // (b) Unmatched stale PreInvocation (no stale Stop arrives before timeout) leaves Turn B timed out,
    // and Turn C on the SAME persistent PTY must NOT inherit ignoringStaleTurnDepth > 0!
    const diagBeforeB = f.diagnostics.length
    const turnB = f.handle.prompt('Current turn B dropped prompt')
    await vi.waitFor(() => expect(ptyCtrl.promptWrites).toHaveLength(2))
    await ptyCtrl.appendHook({
      hookEventName: 'PreInvocation',
      conversationId: 'conv-stale-depth-1',
      lastUserInput: 'Orphaned stale prompt Y',
    })
    await turnB
    expect(f.diagnostics.slice(diagBeforeB).some((d) => d.type === 'acceptance_timeout')).toBe(true)

    // Follow-up Turn C accepts via PreToolUse (no PreInvocation) and completes cleanly!
    const diagBeforeC = f.diagnostics.length
    const turnC = f.handle.prompt('Follow-up turn C after unmatched stale PreInvocation')
    await vi.waitFor(() => expect(ptyCtrl.promptWrites).toHaveLength(3))
    await ptyCtrl.appendHook({
      hookEventName: 'PreToolUse',
      conversationId: 'conv-stale-depth-1',
      toolCall: { id: 'call-turn-c-1', name: 'read_file', args: { Path: '/tmp/c.txt' } },
    })
    await ptyCtrl.appendHook({
      hookEventName: 'PostToolUse',
      conversationId: 'conv-stale-depth-1',
      toolCall: { id: 'call-turn-c-1', name: 'read_file', args: { Path: '/tmp/c.txt' } },
      output: 'file contents C',
    })
    await ptyCtrl.appendHook({
      hookEventName: 'Stop',
      conversationId: 'conv-stale-depth-1',
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      lastAssistantMessage: 'Turn C succeeded cleanly.',
    })
    await turnC

    const diagsC = f.diagnostics.slice(diagBeforeC)
    expect(diagsC.find((d) => d.type === 'prompt_accepted')?.acceptanceSignal).toBe('PreToolUse')
    expect(diagsC.some((d) => d.type === 'acceptance_timeout')).toBe(false)
    expect(f.events.some((e) => e.type === 'text' && e.delta.includes('Turn C succeeded cleanly.'))).toBe(true)
  })

  it('8. suppresses stale transcript turn batches (USER_INPUT + PLANNER_RESPONSE + tool calls) while accepting subsequent matching turns cleanly (Review finding #2)', async () => {
    const f = await createControlledSessionFixture({
      initialConversationId: 'conv-stale-batch-1',
      timings: {
        readyFallbackMs: 200,
        readyAfterOutputMs: 40,
        promptAcceptanceTimeoutMs: 180,
        activeSyncPollMs: 25,
        submitDelayMs: 5,
      },
    })
    const transcriptPath = path.join(f.homeDir, '.fake-transcript', 'transcript_full.jsonl')
    await fs.mkdir(path.dirname(transcriptPath), { recursive: true })
    await fs.writeFile(transcriptPath, '', 'utf8')

    const attachP = f.handle.attachTerminal({ attachmentId: 'sb-att' })
    await vi.waitFor(() => expect(f.spawned).toHaveLength(1))
    const ptyCtrl = f.spawned[0]
    await ptyCtrl.appendHook({
      hookEventName: 'SessionStart',
      conversationId: 'conv-stale-batch-1',
      transcriptPath,
    })
    await attachP
    f.handle.detachTerminal('sb-att')

    // (a) Single batch containing stale USER_INPUT + stale PLANNER_RESPONSE (thinking, content, tool_call) + stale GENERIC result:
    // MUST NOT accept, MUST NOT emit stale text/thinking/tool events, and MUST time out cleanly!
    const diagBefore1 = f.diagnostics.length
    const eventsBefore1 = f.events.length
    const turn1 = f.handle.prompt('Current dropped turn one')
    await vi.waitFor(() => expect(ptyCtrl.promptWrites).toHaveLength(1))

    const staleBatchLines = [
      JSON.stringify({
        step_index: 10,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        content: '<USER_REQUEST>\nStale earlier turn prompt\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 11,
        type: 'PLANNER_RESPONSE',
        thinking: 'STALE_THINKING_SHOULD_NOT_EMIT',
        content: 'STALE_ASSISTANT_PROSE_SHOULD_NOT_EMIT',
        tool_calls: [{ id: 'stale-batch-tc-1', name: 'read_file', args: { Path: '/tmp/stale.txt' } }],
      }),
      JSON.stringify({
        step_index: 12,
        type: 'GENERIC',
        tool_call_id: 'stale-batch-tc-1',
        tool_name: 'read_file',
        content: 'STALE_TOOL_OUTPUT',
        status: 'DONE',
      }),
    ].join('\n') + '\n'
    await fs.appendFile(transcriptPath, staleBatchLines, 'utf8')

    await turn1
    const turn1Diags = f.diagnostics.slice(diagBefore1)
    const turn1Events = f.events.slice(eventsBefore1)
    expect(turn1Diags.some((d) => d.type === 'prompt_accepted')).toBe(false)
    expect(turn1Diags.some((d) => d.type === 'acceptance_timeout')).toBe(true)
    expect(turn1Events.some((e) => e.type === 'thinking' && e.delta.includes('STALE_THINKING'))).toBe(false)
    expect(turn1Events.some((e) => e.type === 'text' && e.delta.includes('STALE_ASSISTANT_PROSE'))).toBe(false)
    expect(turn1Events.some((e) => e.type === 'tool_start')).toBe(false)

    // (b) Single batch containing a stale turn IMMEDIATELY followed by a matching current turn:
    // stale items are suppressed, while the matching current turn accepts and emits ONLY its fresh reply!
    const diagBefore2 = f.diagnostics.length
    const eventsBefore2 = f.events.length
    const turn2 = f.handle.prompt('Current valid turn two')
    await vi.waitFor(() => expect(ptyCtrl.promptWrites).toHaveLength(2))

    const mixedBatchLines = [
      JSON.stringify({
        step_index: 20,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        content: '<USER_REQUEST>\nAnother stale earlier prompt\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 21,
        type: 'PLANNER_RESPONSE',
        content: 'STALE_MIXED_REPLY_MUST_NOT_APPEAR',
      }),
      JSON.stringify({
        step_index: 22,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        content: '<USER_REQUEST>\nCurrent valid turn two\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 23,
        type: 'PLANNER_RESPONSE',
        content: 'FRESH_MATCHING_REPLY_OK',
      }),
    ].join('\n') + '\n'
    await fs.appendFile(transcriptPath, mixedBatchLines, 'utf8')

    await vi.waitFor(() => expect(f.diagnostics.slice(diagBefore2).some((d) => d.type === 'prompt_accepted')).toBe(true))
    await ptyCtrl.appendHook({
      hookEventName: 'Stop',
      conversationId: 'conv-stale-batch-1',
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
    })
    await turn2

    const turn2Diags = f.diagnostics.slice(diagBefore2)
    const turn2Events = f.events.slice(eventsBefore2)
    expect(turn2Diags.find((d) => d.type === 'prompt_accepted')?.acceptanceSignal).toBe('transcript_growth')
    expect(turn2Events.some((e) => e.type === 'text' && e.delta.includes('STALE_MIXED_REPLY'))).toBe(false)
    expect(turn2Events.some((e) => e.type === 'text' && e.delta.includes('FRESH_MATCHING_REPLY_OK'))).toBe(true)
  })

  it('9. re-checks disposal/abort after pre-spawn async setup (including loadPersistedSyncState) and avoids recreating deleted bot home on disposal diagnostics (Review finding #3 + cleanup)', async () => {
    // (a) Abort or dispose specifically during `loadPersistedSyncState` (after ensureMcpAndHooksWired,
    // immediately before readyPromise/readyFallbackTimer/createPty) must NOT spawn a PTY or leak timers!
    for (const mode of ['abort', 'dispose'] as const) {
      const homeDir = await makeTempDir(`opengit-cli-prespawn-${mode}-`)
      const mcpBridge = createBotMcpBridgeServer()
      closeables.push(() => mcpBridge.close())
      const adapter = createAntigravityCliBotAdapter({ antigravityBin: process.execPath })
      let createPtyCalls = 0

      // Seed cli-sync-state.json so loadPersistedSyncState performs an async readFile right before createPty.
      const syncStatePath = path.join(homeDir, '.agents', 'cli-sync-state.json')
      await fs.mkdir(path.dirname(syncStatePath), { recursive: true })
      await fs.writeFile(
        syncStatePath,
        JSON.stringify({
          conversationId: 'conv-prespawn-1',
          transcriptPath: null,
          byteOffset: 0,
          lineCount: 0,
          lastTurnId: null,
          pendingToolCalls: [],
          reconciledKeys: [],
        }),
        'utf8',
      )

      let releaseSyncRead!: () => void
      const origReadFile = fs.readFile.bind(fs)
      let syncReadStarted!: () => void
      const syncReadStartedPromise = new Promise<void>((resolve) => {
        syncReadStarted = resolve
      })
      const readSpy = vi.spyOn(fs, 'readFile').mockImplementation((async (...args: Parameters<typeof fs.readFile>) => {
        if (String(args[0]) === syncStatePath) {
          syncReadStarted()
          await new Promise<void>((r) => {
            releaseSyncRead = r
          })
        }
        return origReadFile(...args)
      }) as typeof fs.readFile)

      try {
        const handle = await createCliBotSessionHandle({
          botId: `bot-prespawn-${mode}`,
          getBotName: () => 'Prespawn Bot',
          homeDir,
          harnessId: 'antigravity',
          adapter,
          mcpBridge,
          registry: new BotToolRegistry(),
          getProfileIdentity: () => defaultBotProfileIdentity(),
          initialModel: null,
          initialReasoningEffort: null,
          initialConversationId: 'conv-prespawn-1',
          timings: { readyFallbackMs: 10_000, promptAcceptanceTimeoutMs: 10_000 },
          createPty: () => {
            createPtyCalls++
            throw new Error('createPty must not be called after abort/dispose')
          },
        })
        closeables.push(() => handle.dispose())

        const started = Date.now()
        const p = handle.prompt('Prompt interrupted during loadPersistedSyncState')
        await syncReadStartedPromise
        if (mode === 'abort') {
          void handle.abort()
        } else {
          handle.dispose()
        }
        releaseSyncRead()
        await p
        expect(Date.now() - started).toBeLessThan(1_500)
        expect(createPtyCalls).toBe(0)
        expect(handle.isStreaming).toBe(false)
      } finally {
        readSpy.mockRestore()
      }
    }

    // (b) Deleting bot home before dispose must NOT recreate homeDir/logs/cli-lifecycle.jsonl!
    const f = await createControlledSessionFixture({
      timings: { readyFallbackMs: 10_000, promptAcceptanceTimeoutMs: 10_000 },
    })
    const p = f.handle.prompt('Turn whose bot home is deleted before dispose')
    await vi.waitFor(() => expect(f.spawned).toHaveLength(1))
    await fs.rm(f.homeDir, { recursive: true, force: true })
    expect(existsSync(f.homeDir)).toBe(false)
    f.handle.dispose()
    await p
    expect(existsSync(f.homeDir)).toBe(false)
    expect(existsSync(cliBotLifecycleLogFilePath(f.homeDir))).toBe(false)
  })
})
