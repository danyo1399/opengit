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
import { BotToolRegistry } from '../src/main/botToolRegistry'
import { createCliAgentsService } from '../src/main/cliAgents'
import { createSharedOpengitDb } from '../src/main/db/opengitDb'
import { createHiddenPtySession } from '../src/main/terminal'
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
