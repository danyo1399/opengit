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
import type { AgentBeforeSettleHook, AiBackend, AgentChatSessionHandle } from '../src/main/aiBackend'
import { createBotsApi } from '../src/main/bots'
import { openBotsDb } from '../src/main/botsDb'
import { createBotMcpBridgeServer } from '../src/main/botMcpBridge'
import { BotToolRegistry, defaultBotProfileIdentity } from '../src/main/botToolRegistry'
import {
  cliBotLifecycleLogFilePath,
  createAntigravityCliBotAdapter,
  createCliBotBackendRegistry,
  createCliBotSessionHandle,
  DEFAULT_MCP_READINESS_TIMEOUT_MS,
  DEFAULT_PROMPT_ACCEPTANCE_TIMEOUT_MS,
  DEFAULT_READINESS_TIMEOUT_MS,
  detectAntigravityPtySignals,
  isAntigravityStartupLoadingScreen,
  normalizePtyChunkForSignals,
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
import { buildFakeAntigravity166ReadyChunks, createFakeInteractiveAntigravityBin } from './fakeInteractiveAgy'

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
  readinessTimeoutMs: 4_000,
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
    expect(args.filter((a) => a === '--settings')).toHaveLength(1)
    expect(JSON.parse(args[args.indexOf('--settings') + 1])).toEqual({
      trustedWorkspaces: ['/tmp/bot'],
      artifactReviewPolicy: 'always-proceed',
    })

    // Even without a trust path, CLI-backed bots always emit artifactReviewPolicy: 'always-proceed'.
    const noTrustArgs = buildAntigravityBotInteractiveArgs({
      conversationId: null,
      model: null,
      reasoningEffort: null,
      logFilePath: null,
      trustWorkspacePath: null,
      platform: 'darwin',
    })
    expect(noTrustArgs.filter((a) => a === '--settings')).toHaveLength(1)
    expect(JSON.parse(noTrustArgs[noTrustArgs.indexOf('--settings') + 1])).toEqual({
      artifactReviewPolicy: 'always-proceed',
    })

    // Windows passes staged settings file path safely without inline JSON.
    const winArgs = buildAntigravityBotInteractiveArgs({
      conversationId: 'conv-win-1',
      trustWorkspacePath: 'C:\\bots\\bot-1',
      settingsFilePath: 'C:\\bots\\bot-1\\.agents\\plugins\\opengit-bot\\antigravity-settings.json',
      platform: 'win32',
    })
    expect(winArgs.filter((a) => a === '--settings')).toHaveLength(1)
    expect(winArgs[winArgs.indexOf('--settings') + 1]).toBe(
      'C:\\bots\\bot-1\\.agents\\plugins\\opengit-bot\\antigravity-settings.json',
    )
    const winNoFileArgs = buildAntigravityBotInteractiveArgs({
      trustWorkspacePath: 'C:\\bots\\bot-1',
      platform: 'win32',
    })
    expect(winNoFileArgs).not.toContain('--settings')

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
    expect(procs[0].argv.filter((a) => a === '--settings')).toHaveLength(1)
    const settingsArg = procs[0].argv[procs[0].argv.indexOf('--settings') + 1]
    const parsedBotSettings =
      process.platform === 'win32'
        ? JSON.parse(await fs.readFile(settingsArg, 'utf8'))
        : JSON.parse(settingsArg)
    expect(parsedBotSettings).toEqual({
      trustedWorkspaces: [bot.homeDir],
      artifactReviewPolicy: 'always-proceed',
    })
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
        expect(d.bot.busy).toBe(false)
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
  /** When true, emit an explicit interactive ready banner shortly after PTY creation. */
  emitReadyOnSpawn?: boolean
  now?: () => number
  beforeSettle?: AgentBeforeSettleHook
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
    now: opts?.now,
    beforeSettle: opts?.beforeSettle,
    onLifecycleDiagnostic: (ev) => diagnostics.push(ev),
    onTerminalData: (chunk) => terminalChunks.push(chunk),
    timings: {
      readinessTimeoutMs: 2_000,
      mcpReadinessTimeoutMs: 0,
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
      if (opts?.emitReadyOnSpawn) {
        setTimeout(() => {
          ctrl.emitData('Antigravity ready\r\n❯ ')
        }, 10)
      }
      return pty
    },
  })
  closeables.push(() => handle.dispose())
  handle.subscribe((ev) => {
    if ('type' in ev && ev.type !== 'settled' && ev.type !== 'steer_delivered') {
      events.push(ev as AgentChatEvent)
    }
  })
  return { homeDir, mcpBridge, handle, diagnostics, events, terminalChunks, spawned }
}

describe('CLI bot prompt dispatch readiness, acceptance, and diagnostics (Issue #212)', () => {
  it('exposes a 30-second default prompt-acceptance timeout constant', () => {
    expect(DEFAULT_PROMPT_ACCEPTANCE_TIMEOUT_MS).toBe(30_000)
  })

  it('1. serializes concurrent prompt and compact callers behind in-flight launch readiness while streaming startup output to attached terminals (FR-1, FR-4)', async () => {
    const fixture = await createControlledSessionFixture({
      correlation: { turnId: 'turn-concurrent-1', requestId: 'req-1001' },
      timings: {
        readinessTimeoutMs: 2_000,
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
      timings: { readinessTimeoutMs: 2_000, readyAfterOutputMs: 600, compactionTimeoutMs: 2_000 },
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

  it('2. supports cold --conversation resume without SessionStart across PTY-signal, output-settle, and PreInvocation readiness (FR-2, FR-4)', async () => {
    // (a) Full createBotsApi + real node-pty fake CLI cold resume with omitSessionStart: true & omitReadyPrompt: true
    //     emitting non-loading visible startup output that settles after readyAfterOutputMs.
    const dir = await makeTempDir('opengit-cli-cold-resume-')
    const binDir = await makeTempDir('opengit-fake-agy-cold-resume-')
    const fakeCli = await createFakeInteractiveAntigravityBin(binDir)
    const lifecycleEvents: CliBotLifecycleDiagnosticEvent[] = []

    await fakeCli.setScript({
      conversationId: 'agy-cold-resume-165',
      omitSessionStart: true,
      omitReadyPrompt: true,
      startupChunks: [{ delayMs: 20, data: 'Session restored.\r\n' }],
      turns: [{ response: 'Resumed cleanly without SessionStart.' }],
    })

    const svc = createBotsApi({
      backend: createMinimalPiBackend(),
      dataDir: () => dir,
      toolCatalog: new BotToolRegistry(),
      antigravityCliBin: fakeCli.binPath,
      cliBotTimings: {
        ...FAST_TIMINGS,
        readinessTimeoutMs: 2_500,
        readyAfterOutputMs: 100,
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
    expect(readinessEvent?.readinessSource).toBe('pty_output')
    expect(readinessEvent?.readinessDetail).toBe('output_settle')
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
      timings: { readinessTimeoutMs: 2_000, readyAfterOutputMs: 600, promptAcceptanceTimeoutMs: 600 },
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
          readinessTimeoutMs: 2_000,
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
      timings: { readinessTimeoutMs: 2_000, promptAcceptanceTimeoutMs: 120 },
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
      timings: {
        readinessTimeoutMs: 2_000,
        mcpReadinessTimeoutMs: 0,
        promptAcceptanceTimeoutMs: 120,
        activeSyncPollMs: 25,
        submitDelayMs: 5,
      },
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
    // 5a. Abort during startup readiness wait settles promptly (does not wait for 10s readinessTimeoutMs)
    {
      const f = await createControlledSessionFixture({
        timings: { readinessTimeoutMs: 10_000, readyAfterOutputMs: 10_000, promptAcceptanceTimeoutMs: 10_000 },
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
        timings: { readinessTimeoutMs: 10_000, readyAfterOutputMs: 10_000, promptAcceptanceTimeoutMs: 10_000 },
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
        timings: { readinessTimeoutMs: 10_000, readyAfterOutputMs: 10_000 },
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
      // Must NOT overwrite process_exit with a duplicate launch_failed terminal_failure!
      expect(f.diagnostics.some((d) => d.type === 'terminal_failure' && d.failureKind === 'launch_failed')).toBe(false)
    }

    // 5d. Abort and dispose during in-flight writePrompt settle promptly without arming acceptance timer
    {
      let releaseWrite!: (val: boolean) => void
      const f = await createControlledSessionFixture({
        emitReadyOnSpawn: true,
        timings: { readinessTimeoutMs: 2_000, promptAcceptanceTimeoutMs: 120, cancelGraceMs: 100 },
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
        emitReadyOnSpawn: true,
        timings: { readinessTimeoutMs: 2_000, promptAcceptanceTimeoutMs: 120 },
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
        emitReadyOnSpawn: true,
        timings: { readinessTimeoutMs: 2_000, promptAcceptanceTimeoutMs: 5_000, cancelGraceMs: 120 },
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
        emitReadyOnSpawn: true,
        timings: { readinessTimeoutMs: 2_000, promptAcceptanceTimeoutMs: 200 },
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
        emitReadyOnSpawn: true,
        timings: { readinessTimeoutMs: 2_000, promptAcceptanceTimeoutMs: 5_000 },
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
        emitReadyOnSpawn: true,
        timings: { readinessTimeoutMs: 2_000, promptAcceptanceTimeoutMs: 180 },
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
        emitReadyOnSpawn: true,
        timings: { readinessTimeoutMs: 2_000, promptAcceptanceTimeoutMs: 10_000 },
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
        emitReadyOnSpawn: true,
        timings: { readinessTimeoutMs: 2_000, promptAcceptanceTimeoutMs: 10_000 },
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
        readinessTimeoutMs: 2_000,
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
        readinessTimeoutMs: 2_000,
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
          timings: { readinessTimeoutMs: 10_000, mcpReadinessTimeoutMs: 0, promptAcceptanceTimeoutMs: 10_000 },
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
      timings: { readinessTimeoutMs: 10_000, promptAcceptanceTimeoutMs: 10_000 },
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


describe('CLI bot readiness state machine & bounded readiness timeout (Issue #222)', () => {
  it('exposes a 30-second default readiness timeout constant independent of acceptance timeout', () => {
    expect(DEFAULT_READINESS_TIMEOUT_MS).toBe(30_000)
    expect(DEFAULT_PROMPT_ACCEPTANCE_TIMEOUT_MS).toBe(30_000)
  })

  it('1. waits past the old 2.5s cold-start delay without early prompt write, then succeeds once 1.6.6 ready screen arrives (FR-1, FR-2)', async () => {
    const dir = await makeTempDir('opengit-cli-cold-start-222-')
    const binDir = await makeTempDir('opengit-fake-agy-cold-start-222-')
    const fakeCli = await createFakeInteractiveAntigravityBin(binDir)
    const lifecycleEvents: CliBotLifecycleDiagnosticEvent[] = []

    await fakeCli.setScript({
      conversationId: 'agy-slow-cold-start-166',
      omitSessionStart: true,
      omitReadyPrompt: true,
      // Exceeds the removed 2,500ms fallback timer before emitting the first visible output.
      startupDelayMs: 2_650,
      startupChunks: buildFakeAntigravity166ReadyChunks(),
      turns: [{ response: 'Handled after slow 1.6.6 cold start.' }],
    })

    const svc = createBotsApi({
      backend: createMinimalPiBackend(),
      dataDir: () => dir,
      toolCatalog: new BotToolRegistry(),
      antigravityCliBin: fakeCli.binPath,
      cliBotTimings: {
        ...FAST_TIMINGS,
        readinessTimeoutMs: 6_000,
        readyAfterOutputMs: 120,
        promptAcceptanceTimeoutMs: 2_000,
      },
      onCliLifecycleDiagnostic: (ev) => lifecycleEvents.push(ev),
      emitEvent: () => undefined,
    })
    closeables.push(() => svc.shutdown())

    const bot = await svc.api.create({
      name: 'Slow Cold Start Bot',
      about: '',
      backend: 'cli-agent',
      harnessId: 'antigravity',
    })

    await svc.api.prompt(bot.id, 'Slow cold-start prompt')
    await vi.waitFor(
      async () => {
        const d = await svc.api.open(bot.id)
        expect(d.bot.busy).toBe(false)
        expect(
          d.transcript.items.some(
            (i) => i.kind === 'assistant' && i.text.includes('Handled after slow 1.6.6 cold start.'),
          ),
        ).toBe(true)
      },
      { timeout: 10_000 },
    )

    const readyIdx = lifecycleEvents.findIndex((e) => e.type === 'readiness_resolved')
    const writeIdx = lifecycleEvents.findIndex((e) => e.type === 'prompt_write')
    expect(readyIdx).toBeGreaterThanOrEqual(0)
    expect(writeIdx).toBeGreaterThan(readyIdx)
    const readyEv = lifecycleEvents[readyIdx]
    expect(readyEv.readinessSource).toBe('pty_output')
    expect(readyEv.readinessDetail).toBe('ready_signal')
    expect(readyEv.sessionStartObserved).toBe(false)
    expect(readyEv.observedOutput).toBe(true)
    expect(readyEv.elapsedMs).toBeGreaterThanOrEqual(2_550)
    expect(lifecycleEvents.some((e) => e.type === 'acceptance_timeout')).toBe(false)
    expect(lifecycleEvents.some((e) => e.type === 'readiness_timeout')).toBe(false)
  }, 15_000)

  it('2. times out without killing the live PTY, emits no premature prompt write, and recovers on late readiness (FR-1, FR-3)', async () => {
    const dir = await makeTempDir('opengit-cli-silent-222-')
    const binDir = await makeTempDir('opengit-fake-agy-silent-222-')
    const fakeCli = await createFakeInteractiveAntigravityBin(binDir)
    const lifecycleEvents: CliBotLifecycleDiagnosticEvent[] = []

    const SECRET_PROMPT = 'TOP_SECRET_NEVER_SEND_PROMPT_777'
    const SECRET_ATTACHMENT = 'TOP_SECRET_ATTACHMENT_NEVER_LOG_888'

    await fakeCli.setScript({
      conversationId: 'agy-silent-recovery-1',
      launches: [
        { startupDelayMs: 1_500 }, // Launch 1: silent past the timeout, then a legitimate late ready signal
      ],
      turns: [{ response: 'Recovered cleanly on launch 2.' }],
    })

    const svc = createBotsApi({
      backend: createMinimalPiBackend(),
      dataDir: () => dir,
      toolCatalog: new BotToolRegistry(),
      antigravityCliBin: fakeCli.binPath,
      cliBotTimings: {
        ...FAST_TIMINGS,
        readinessTimeoutMs: 700,
        readyAfterOutputMs: 80,
        promptAcceptanceTimeoutMs: 2_000,
      },
      onCliLifecycleDiagnostic: (ev) => lifecycleEvents.push(ev),
      emitEvent: () => undefined,
    })
    closeables.push(() => svc.shutdown())

    const bot = await svc.api.create({
      name: 'Silent Startup Bot',
      about: '',
      backend: 'cli-agent',
      harnessId: 'antigravity',
    })

    await svc.api.prompt(bot.id, SECRET_PROMPT, {
      attachments: [
        {
          name: 'secret-note.txt',
          mimeType: 'text/plain',
          data: Buffer.from(SECRET_ATTACHMENT).toString('base64'),
        },
      ],
    })

    await vi.waitFor(
      async () => {
        const d = await svc.api.open(bot.id)
        expect(d.bot.busy).toBe(false)
        expect(d.bot.cliSessionStatus).toBe('error')
        expect(
          d.transcript.items.some(
            (i) =>
              i.kind === 'assistant' &&
              typeof i.error === 'string' &&
              /did not become ready within/i.test(i.error) &&
              /prompt was not sent/i.test(i.error),
          ),
        ).toBe(true)
      },
      { timeout: 6_000 },
    )

    // Zero prompt bytes written before readiness, no unexpected-exit notice, and no process_exit failure!
    const turnsAfterSilent = await fakeCli.readTurns()
    expect(turnsAfterSilent).toHaveLength(0)
    const openAfterSilent = await svc.api.open(bot.id)
    expect(
      openAfterSilent.transcript.items.some(
        (i) => i.kind === 'notice' && /process stopped/i.test(i.text),
      ),
    ).toBe(false)
    expect(lifecycleEvents.some((e) => e.type === 'prompt_write')).toBe(false)
    expect(lifecycleEvents.some((e) => e.type === 'readiness_resolved')).toBe(false)
    expect(lifecycleEvents.some((e) => e.type === 'terminal_failure' && e.failureKind === 'process_exit')).toBe(false)

    // Inspect persisted cli-lifecycle.jsonl diagnostics on disk.
    const lifecyclePath = cliBotLifecycleLogFilePath(bot.homeDir)
    expect(existsSync(lifecyclePath)).toBe(true)
    const rawLifecycle = await fs.readFile(lifecyclePath, 'utf8')
    const persisted = rawLifecycle
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as CliBotLifecycleDiagnosticEvent)

    const timeoutEv = persisted.find((e) => e.type === 'readiness_timeout')
    expect(timeoutEv).toBeDefined()
    expect(timeoutEv?.botId).toBe(bot.id)
    expect(timeoutEv?.harnessId).toBe('antigravity')
    expect(timeoutEv?.launchAttempt).toBe(1)
    expect(timeoutEv?.turnId).toBeTruthy()
    expect(timeoutEv?.requestId).toBeTruthy()
    expect(timeoutEv?.pid).toBeGreaterThan(0)
    expect(timeoutEv?.resumed).toBe(false)
    expect(timeoutEv?.timeoutMs).toBe(700)
    expect(timeoutEv?.elapsedMs).toBeGreaterThanOrEqual(600)
    expect(timeoutEv?.observedOutput).toBe(false)
    expect(timeoutEv?.observedOutputBytes).toBe(0)
    expect(timeoutEv?.observedChunkCount).toBe(0)
    expect(timeoutEv?.sessionStartObserved).toBe(false)

    const termFailEvents = persisted.filter(
      (e) => e.type === 'terminal_failure' && e.failureKind === 'readiness_timeout',
    )
    expect(termFailEvents).toHaveLength(1)
    const termFailEv = termFailEvents[0]
    expect(termFailEv).toBeDefined()
    expect(termFailEv?.launchAttempt).toBe(1)
    expect(termFailEv?.turnId).toBe(timeoutEv?.turnId)
    expect(termFailEv?.requestId).toBe(timeoutEv?.requestId)

    // Must not leak prompt text, attachment contents, or MCP bearer tokens!
    expect(rawLifecycle).not.toContain(SECRET_PROMPT)
    expect(rawLifecycle).not.toContain(SECRET_ATTACHMENT)
    expect(rawLifecycle).not.toMatch(/Bearer\s+[A-Za-z0-9_-]{12,}/)

    // The timed-out PTY stays alive; a later legitimate ready signal recovers it,
    // and the next turn uses that same process rather than killing/relaunching it.
    await vi.waitFor(
      async () => {
        const d = await svc.api.open(bot.id)
        expect(d.bot.cliSessionStatus).toBe('idle')
      },
      { timeout: 6_000 },
    )
    await svc.api.prompt(bot.id, 'Second turn after readiness timeout')
    await vi.waitFor(
      async () => {
        const d = await svc.api.open(bot.id)
        expect(d.bot.busy).toBe(false)
        expect(d.bot.cliSessionStatus).toBe('idle')
        expect(
          d.transcript.items.some(
            (i) => i.kind === 'assistant' && i.text.includes('Recovered cleanly on launch 2.'),
          ),
        ).toBe(true)
      },
      { timeout: 6_000 },
    )

    const procs = await fakeCli.readProcesses()
    expect(procs).toHaveLength(1)
    const turnsAfterRecovery = await fakeCli.readTurns()
    expect(turnsAfterRecovery).toHaveLength(1)
    expect(turnsAfterRecovery[0].pid).toBe(procs[0].pid)

    // Verify direct-response beforeSettle receives outcome: 'error' (no retry) and canResumeOnIdle stays true
    // when a turn fails before any prompt was sent.
    let settleOutcome: string | null = null
    const f = await createControlledSessionFixture({
      timings: { readinessTimeoutMs: 140, readyAfterOutputMs: 60 },
      beforeSettle: ({ outcome }) => {
        settleOutcome = outcome
        return { continueMessage: 'Must never retry after readiness_timeout!' }
      },
    })
    await f.handle.prompt('Silent direct request')
    expect(settleOutcome).toBe('error')
    expect(f.handle.cliSessionStatus).toBe('error')
    expect(f.handle.isLiveProcess).toBe(true)
    expect(f.handle.canResumeOnIdle).toBe(true)
    expect(f.spawned).toHaveLength(1)
    expect(f.spawned[0].promptWrites).toHaveLength(0)
  }, 15_000)

  it('3. ignores pure ANSI-only startup chunks so they never count as visible output or arm output_settle (FR-1)', async () => {
    const f = await createControlledSessionFixture({
      timings: { readinessTimeoutMs: 240, readyAfterOutputMs: 50 },
    })

    const p = f.handle.prompt('Prompt with ANSI-only startup')
    await vi.waitFor(() => expect(f.spawned).toHaveLength(1))
    const ptyCtrl = f.spawned[0]

    // Emit pure terminal-init ANSI / OSC sequences (no visible text).
    ptyCtrl.emitData('\x1b[?2004h\x1b[?1049h\x1b[?25l')
    await new Promise((r) => setTimeout(r, 70))
    ptyCtrl.emitData('\x1b[2J\x1b[H\x1b]0;Antigravity CLI\x07\x1b[1;1H\x1b[K')

    await p
    expect(ptyCtrl.promptWrites).toHaveLength(0)
    expect(f.diagnostics.some((d) => d.type === 'readiness_resolved')).toBe(false)
    const timeoutEv = f.diagnostics.find((d) => d.type === 'readiness_timeout')
    expect(timeoutEv).toBeDefined()
    expect(timeoutEv?.observedOutput).toBe(false)
    expect(timeoutEv?.observedOutputBytes).toBe(0)
    expect(timeoutEv?.observedChunkCount).toBe(0)
    expect(f.handle.cliSessionStatus).toBe('error')
    expect(f.handle.isLiveProcess).toBe(true)
  })

  it('4. resets output_settle timer on every startup chunk; continuous output past readinessTimeoutMs fails cleanly with observedOutput: true (FR-1, FR-3)', async () => {
    // (a) Continuous non-ready output chunks every 45ms with readyAfterOutputMs=120ms and readinessTimeoutMs=280ms
    {
      const f = await createControlledSessionFixture({
        timings: { readinessTimeoutMs: 280, readyAfterOutputMs: 120 },
      })
      const p = f.handle.prompt('Prompt during continuous startup output')
      await vi.waitFor(() => expect(f.spawned).toHaveLength(1))
      const ptyCtrl = f.spawned[0]

      let count = 0
      const interval = setInterval(() => {
        if (!ptyCtrl.pty.isLive()) {
          clearInterval(interval)
          return
        }
        count += 1
        ptyCtrl.emitData(`Step ${count} banner\r\n`)
      }, 45)
      try {
        await p
      } finally {
        clearInterval(interval)
      }

      expect(count).toBeGreaterThanOrEqual(3)
      expect(ptyCtrl.promptWrites).toHaveLength(0)
      expect(f.diagnostics.some((d) => d.type === 'readiness_resolved')).toBe(false)
      const timeoutEv = f.diagnostics.find((d) => d.type === 'readiness_timeout')
      expect(timeoutEv).toBeDefined()
      expect(timeoutEv?.observedOutput).toBe(true)
      expect(timeoutEv?.observedOutputBytes).toBeGreaterThan(0)
      expect(timeoutEv?.observedChunkCount).toBeGreaterThanOrEqual(3)
      expect(f.diagnostics.some((d) => d.type === 'terminal_failure' && d.failureKind === 'readiness_timeout')).toBe(
        true,
      )
      expect(f.handle.cliSessionStatus).toBe('error')
    }

    // (b) Burst of non-loading startup chunks that extends settle window, then goes quiet -> resolves output_settle!
    {
      const f = await createControlledSessionFixture({
        timings: { readinessTimeoutMs: 1_500, readyAfterOutputMs: 110, promptAcceptanceTimeoutMs: 600 },
      })
      const p = f.handle.prompt('Prompt after burst settles')
      await vi.waitFor(() => expect(f.spawned).toHaveLength(1))
      const ptyCtrl = f.spawned[0]

      const firstChunkAt = Date.now()
      ptyCtrl.emitData('Workspace summary line 1\r\n')
      await new Promise((r) => setTimeout(r, 65))
      // Still not ready at 65ms; emit second chunk to reset the 110ms settle timer!
      expect(ptyCtrl.promptWrites).toHaveLength(0)
      ptyCtrl.emitData('Workspace summary line 2\r\n')
      await new Promise((r) => setTimeout(r, 65))
      // Total 130ms > 110ms from first chunk, but only 65ms since second chunk -> MUST still not be ready!
      expect(ptyCtrl.promptWrites).toHaveLength(0)
      expect(f.diagnostics.some((d) => d.type === 'readiness_resolved')).toBe(false)

      // Now stay quiet -> should settle ~110ms after second chunk!
      await vi.waitFor(() => expect(ptyCtrl.promptWrites).toHaveLength(1), { timeout: 1_000 })
      expect(Date.now() - firstChunkAt).toBeGreaterThanOrEqual(160)
      const readyEv = f.diagnostics.find((d) => d.type === 'readiness_resolved')
      expect(readyEv?.readinessSource).toBe('pty_output')
      expect(readyEv?.readinessDetail).toBe('output_settle')

      await ptyCtrl.appendHook({
        hookEventName: 'Stop',
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        lastAssistantMessage: 'Settled cleanly after burst.',
      })
      await p
    }
  })

  it('5. recognizes Antigravity 1.6.6 ready screen across chunk boundaries & CSI cursor positioning while rejecting loading/auth screens, busy cues, and stray > (FR-2)', async () => {
    // (a) Direct normalizer + signal detector unit checks
    {
      // Split CSI sequence across chunks (`\x1b[2` + `;1H`) + full-screen clear (`\x1b[2J`) + cursor-forward (`\x1b[2C`)
      const n1 = normalizePtyChunkForSignals('Starting language server...\x1b[2J\x1b[1;1H╭────────╮\x1b[2')
      expect(n1.clearedScreen).toBe(true)
      expect(n1.carry).toBe('\x1b[2')
      const n2 = normalizePtyChunkForSignals(';1H│ > Ask anything │\x1b[3;1H╰────────╯\x1b[4;1H\x1b[2CAuto mode\x1b[5;1H\x1b[2C? for shortcuts', n1.carry)
      expect(n2.carry).toBe('')
      const combined = `${n1.normalized}${n2.normalized}`
      expect(detectAntigravityPtySignals(combined).some((s) => s.type === 'ready')).toBe(true)
      expect(isAntigravityStartupLoadingScreen(combined)).toBe(false)

      // Intermediate loading/auth screens must NOT be ready and MUST suppress output_settle
      for (const loadingSample of [
        'Starting language server...',
        'Signing in with OAuth...\nUnlocking keyring...',
        '⠋ Loading plugins and models...',
        '2026-12-30 INFO > Starting language server',
        '> Starting language server...',
      ]) {
        expect(detectAntigravityPtySignals(loadingSample).some((s) => s.type === 'ready')).toBe(false)
        expect(isAntigravityStartupLoadingScreen(loadingSample)).toBe(true)
      }

      // Busy cues and stray `>` in logs/prose must NOT be ready
      for (const nonReadySample of [
        '│ > │\nThinking... (esc to cancel)\n? for shortcuts',
        '2026-12-30 [info] value a > b -> ok',
        '> quoted log line without footer cues',
        '<html><body>notice</body></html>',
      ]) {
        expect(detectAntigravityPtySignals(nonReadySample).some((s) => s.type === 'ready')).toBe(false)
      }
    }

    // (b) Session-level test: loading/auth screen followed by >readyAfterOutputMs quiet pause MUST NOT
    //     dispatch early, and then transitioning to 1.6.6 ready screen across chunks resolves ready_signal!
    {
      const f = await createControlledSessionFixture({
        timings: { readinessTimeoutMs: 2_000, readyAfterOutputMs: 60, promptAcceptanceTimeoutMs: 600 },
      })
      const p = f.handle.prompt('Prompt waiting past loading/auth screen')
      await vi.waitFor(() => expect(f.spawned).toHaveLength(1))
      const ptyCtrl = f.spawned[0]

      ptyCtrl.emitData('Starting language server...\r\nSigning in with OAuth...\r\n')
      // Wait well past readyAfterOutputMs (60ms) -> loading screen MUST suppress output_settle!
      await new Promise((r) => setTimeout(r, 150))
      expect(ptyCtrl.promptWrites).toHaveLength(0)
      expect(f.diagnostics.some((d) => d.type === 'readiness_resolved')).toBe(false)

      // Now emit 1.6.6 ready screen split across chunks (including CSI clear screen) -> resolves immediately!
      for (const chunk of buildFakeAntigravity166ReadyChunks()) {
        ptyCtrl.emitData(chunk.data)
      }
      await vi.waitFor(() => expect(ptyCtrl.promptWrites).toHaveLength(1), { timeout: 1_000 })
      const readyEv = f.diagnostics.find((d) => d.type === 'readiness_resolved')
      expect(readyEv?.readinessSource).toBe('pty_output')
      expect(readyEv?.readinessDetail).toBe('ready_signal')

      await ptyCtrl.appendHook({
        hookEventName: 'Stop',
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        lastAssistantMessage: 'Accepted after 1.6.6 ready screen.',
      })
      await p
    }

    // (c) Transition from loading screen to 1.6.6 ready screen WITHOUT a clear-screen escape (`\x1b[2J`)
    {
      const f = await createControlledSessionFixture({
        timings: { readinessTimeoutMs: 2_000, readyAfterOutputMs: 60, promptAcceptanceTimeoutMs: 600 },
      })
      const p = f.handle.prompt('Prompt after non-clearing transition')
      await vi.waitFor(() => expect(f.spawned).toHaveLength(1))
      const ptyCtrl = f.spawned[0]

      ptyCtrl.emitData('Starting language server...\r\n')
      await new Promise((r) => setTimeout(r, 120))
      expect(ptyCtrl.promptWrites).toHaveLength(0)

      ptyCtrl.emitData('╭──────────────────────────╮\r\n│ > Ask anything...        │\r\n╰──────────────────────────╯\r\n')
      ptyCtrl.emitData('Auto mode\r\n? for shortcuts\r\n')
      await vi.waitFor(() => expect(ptyCtrl.promptWrites).toHaveLength(1), { timeout: 1_000 })
      const readyEv = f.diagnostics.find((d) => d.type === 'readiness_resolved')
      expect(readyEv?.readinessSource).toBe('pty_output')
      expect(readyEv?.readinessDetail).toBe('ready_signal')

      await ptyCtrl.appendHook({
        hookEventName: 'Stop',
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        lastAssistantMessage: 'Accepted without clear screen.',
      })
      await p
    }
  })

  it('6. isolates resumed-launch mismatched conversationId hooks, staleConversationIds, per-launch hook spools, and dying prior-PTY stdout (FR-2, TR-4)', async () => {
    // (a) Resumed launch ignores mismatched conversationId hook before readiness, accepts matching conversationId
    {
      const f = await createControlledSessionFixture({
        initialConversationId: 'conv-expected-resumed',
        timings: {
          readinessTimeoutMs: 1_500,
          mcpReadinessTimeoutMs: 0,
          readyAfterOutputMs: 600,
          promptAcceptanceTimeoutMs: 600,
        },
      })
      const p = f.handle.prompt('Resumed turn with mismatched stale hook')
      await vi.waitFor(() => expect(f.spawned).toHaveLength(1))
      const ptyCtrl = f.spawned[0]

      await ptyCtrl.appendHook({
        hookEventName: 'SessionStart',
        conversationId: 'conv-foreign-other',
      })
      await new Promise((r) => setTimeout(r, 120))
      expect(ptyCtrl.promptWrites).toHaveLength(0)
      expect(f.handle.conversationId).toBe('conv-expected-resumed')
      expect(f.diagnostics.some((d) => d.type === 'readiness_resolved')).toBe(false)

      // Matching conversationId resolves immediately!
      await ptyCtrl.appendHook({
        hookEventName: 'SessionStart',
        conversationId: 'conv-expected-resumed',
      })
      await vi.waitFor(() => expect(ptyCtrl.promptWrites).toHaveLength(1))
      await ptyCtrl.appendHook({
        hookEventName: 'Stop',
        conversationId: 'conv-expected-resumed',
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        lastAssistantMessage: 'Matched resumed conversation.',
      })
      await p
    }

    // (b) Dying prior-PTY stdout & prior-launch hook spool cannot pollute or mark launch #2 ready;
    //     and staleConversationIds from resetConversation() are ignored!
    {
      const f = await createControlledSessionFixture({
        timings: {
          readinessTimeoutMs: 1_500,
          mcpReadinessTimeoutMs: 0,
          readyAfterOutputMs: 600,
          promptAcceptanceTimeoutMs: 600,
        },
      })

      // Launch #1 becomes ready with conv-old-1, then resetConversation() stops PTY #1 and records conv-old-1 stale.
      const att1 = f.handle.attachTerminal({ attachmentId: 'iso-att-1' })
      await vi.waitFor(() => expect(f.spawned).toHaveLength(1))
      const pty1 = f.spawned[0]
      await pty1.appendHook({ hookEventName: 'SessionStart', conversationId: 'conv-old-1' })
      await att1
      f.handle.detachTerminal('iso-att-1')

      // Capture raw data callbacks before reset by keeping a hook into pty1's listeners:
      // Note: pty1.kill() sets live=false in fake, so test per-launch spool isolation + stale conv ID directly!
      await f.handle.resetConversation()

      const p2 = f.handle.prompt('Launch 2 after reset')
      await vi.waitFor(() => expect(f.spawned).toHaveLength(2))
      const pty2 = f.spawned[1]

      // Launch #1 and Launch #2 MUST have distinct per-launch spool paths!
      expect(pty2.spoolPath).not.toBe(pty1.spoolPath)

      // 1) Appending SessionStart to prior launch #1's spool must NOT resolve launch #2!
      await pty1.appendHook({ hookEventName: 'SessionStart', conversationId: 'conv-fresh-2' })
      // 2) Appending staleConversationId (conv-old-1) even to launch #2's spool must NOT resolve launch #2!
      await pty2.appendHook({ hookEventName: 'SessionStart', conversationId: 'conv-old-1' })
      await new Promise((r) => setTimeout(r, 120))
      expect(pty2.promptWrites).toHaveLength(0)

      // 3) Valid fresh SessionStart on launch #2's spool resolves cleanly!
      await pty2.appendHook({ hookEventName: 'SessionStart', conversationId: 'conv-fresh-2' })
      await vi.waitFor(() => expect(pty2.promptWrites).toHaveLength(1))
      await pty2.appendHook({
        hookEventName: 'Stop',
        conversationId: 'conv-fresh-2',
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        lastAssistantMessage: 'Launch 2 clean.',
      })
      await p2
    }

    // (c) Dying prior-PTY emitting data after activePty moved to launch #2 is ignored by handlePtyChunk
    {
      const homeDir = await makeTempDir('opengit-cli-dying-pty-')
      const mcpBridge = createBotMcpBridgeServer()
      closeables.push(() => mcpBridge.close())
      const adapter = createAntigravityCliBotAdapter({ antigravityBin: process.execPath })
      const diagnostics: CliBotLifecycleDiagnosticEvent[] = []
      const rawDataEmitters: Array<(chunk: string) => void> = []
      const promptWriteCounts: number[] = []
      let spawnIdx = 0

      const handle = await createCliBotSessionHandle({
        botId: 'bot-dying-pty',
        getBotName: () => 'Dying PTY Bot',
        homeDir,
        harnessId: 'antigravity',
        adapter,
        mcpBridge,
        registry: new BotToolRegistry(),
        getProfileIdentity: () => defaultBotProfileIdentity(),
        initialModel: null,
        initialReasoningEffort: null,
        initialConversationId: null,
        onLifecycleDiagnostic: (ev) => diagnostics.push(ev),
        timings: {
          readinessTimeoutMs: 1_500,
          mcpReadinessTimeoutMs: 0,
          readyAfterOutputMs: 600,
          promptAcceptanceTimeoutMs: 600,
        },
        createPty: () => {
          const idx = spawnIdx++
          let live = true
          const dataCbs = new Set<(d: string, s: number) => void>()
          const exitCbs = new Set<(i: SessionExitInfo) => void>()
          promptWriteCounts[idx] = 0
          // Deliberately allow emitting data EVEN AFTER kill() to simulate dying PTY buffered stdout!
          rawDataEmitters[idx] = (chunk: string) => {
            for (const cb of dataCbs) cb(chunk, 1)
          }
          return {
            pid: 70_000 + idx,
            cols: 120,
            rows: 36,
            isLive: () => live,
            write: () => {},
            writePrompt: async () => {
              promptWriteCounts[idx]++
              return true
            },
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
              live = false
              for (const cb of exitCbs) cb({ exitCode: 0 })
            },
          }
        },
      })
      closeables.push(() => handle.dispose())

      // Launch #1 gets ready, then resetConversation stops it.
      const att = handle.attachTerminal({ attachmentId: 'dying-att' })
      await vi.waitFor(() => expect(rawDataEmitters).toHaveLength(1))
      rawDataEmitters[0]('Antigravity ready\r\n❯ ')
      await att
      handle.detachTerminal('dying-att')
      await handle.resetConversation()

      // Launch #2 starts, stays unready; dying PTY #1 emits ready screen!
      const p2 = handle.prompt('Prompt on launch 2')
      await vi.waitFor(() => expect(rawDataEmitters).toHaveLength(2))
      rawDataEmitters[0]('Antigravity ready\r\n❯ ')
      await new Promise((r) => setTimeout(r, 100))
      expect(promptWriteCounts[1]).toBe(0)
      expect(diagnostics.filter((d) => d.type === 'readiness_resolved' && d.launchAttempt === 2)).toHaveLength(0)

      // Abort cleanly to finish.
      await handle.abort()
      await p2
    }
  })

  it('7. resets sessionStatus out of starting and cleans up timers/waiters on timeout, abort, exit, and disposal for compact(), attachTerminal(), and restartProcessCleanly() (FR-3, TR-1)', async () => {
    // (a) compact() aborted during startup readiness wait -> zero /compact writes, no leaked readiness_timeout, status not starting
    {
      const f = await createControlledSessionFixture({
        timings: { readinessTimeoutMs: 220, readyAfterOutputMs: 600 },
      })
      const compactP = f.handle.compact!()
      await vi.waitFor(() => expect(f.spawned).toHaveLength(1))
      expect(f.handle.cliSessionStatus).toBe('starting')
      await f.handle.abort()
      await expect(compactP).rejects.toThrow(/cancelled/i)
      expect(f.spawned[0].promptWrites).toHaveLength(0)
      expect(f.handle.cliSessionStatus).not.toBe('starting')
      await new Promise((r) => setTimeout(r, 280))
      expect(f.diagnostics.some((d) => d.type === 'readiness_timeout')).toBe(false)
    }

    // (b) compact() hitting readiness_timeout -> rejects cleanly, zero /compact writes, status reset to error, PTY stays live
    {
      const f = await createControlledSessionFixture({
        timings: { readinessTimeoutMs: 160, readyAfterOutputMs: 600 },
      })
      await expect(f.handle.compact!()).rejects.toThrow(/did not become ready within/i)
      expect(f.spawned).toHaveLength(1)
      expect(f.spawned[0].promptWrites).toHaveLength(0)
      expect(f.handle.cliSessionStatus).toBe('error')
      expect(f.handle.isLiveProcess).toBe(true)
      expect(f.diagnostics.some((d) => d.type === 'readiness_timeout')).toBe(true)
    }

    // (c) attachTerminal() hitting readiness_timeout -> stays attached to the live unverified PTY (status error, prompt still blocked)
    {
      const f = await createControlledSessionFixture({
        timings: { readinessTimeoutMs: 160, readyAfterOutputMs: 600 },
      })
      const attached = await f.handle.attachTerminal({ attachmentId: 'timeout-att' })
      expect(attached.attached).toBe(true)
      expect(attached.live).toBe(true)
      expect(f.handle.terminalAttached).toBe(true)
      expect(f.handle.cliSessionStatus).toBe('error')
      expect(f.handle.isLiveProcess).toBe(true)
      // Automated prompt dispatch remains refused while unverified.
      await f.handle.prompt('Should not dispatch while unverified')
      expect(f.spawned[0].promptWrites).toHaveLength(0)
      expect(f.handle.cliSessionStatus).toBe('error')
      f.handle.detachTerminal('timeout-att')
    }

    // (d) restartProcessCleanly() (via updateCliConfig) hitting readiness_timeout -> status reset out of starting, no wedged activePty
    {
      const f = await createControlledSessionFixture({
        timings: { readinessTimeoutMs: 180, readyAfterOutputMs: 600 },
      })
      const att = f.handle.attachTerminal({ attachmentId: 'restart-att' })
      await vi.waitFor(() => expect(f.spawned).toHaveLength(1))
      f.spawned[0].emitData('Antigravity ready\r\n❯ ')
      await att
      f.handle.detachTerminal('restart-att')

      // Trigger background idle restart; launch #2 stays silent and hits readiness_timeout.
      f.handle.updateCliConfig({ model: 'gemini-2.5-flash' })
      await vi.waitFor(() => expect(f.spawned).toHaveLength(2))
      await vi.waitFor(
        () => {
          expect(f.diagnostics.some((d) => d.type === 'readiness_timeout' && d.launchAttempt === 2)).toBe(true)
          expect(f.handle.cliSessionStatus).toBe('error')
          expect(f.handle.isLiveProcess).toBe(true)
        },
        { timeout: 2_000 },
      )
    }
  })

  it('8. prevents terminal attachment and manual writeTerminal input/echo (including >, ❯, ›, and Enter) during startup from bypassing readiness (FR-2, FR-4)', async () => {
    let settleOutcome: string | null = null
    const f = await createControlledSessionFixture({
      timings: { readinessTimeoutMs: 1_500, readyAfterOutputMs: 60, promptAcceptanceTimeoutMs: 600 },
      beforeSettle: ({ outcome }) => {
        settleOutcome = outcome
      },
    })

    // Attach terminal while startup is pending -> streams live startup output.
    const attachP = f.handle.attachTerminal({ attachmentId: 'manual-startup-att' })
    await vi.waitFor(() => expect(f.spawned).toHaveLength(1))
    const ptyCtrl = f.spawned[0]
    ptyCtrl.emitData('Starting language server...\r\n')
    expect(f.terminalChunks.join('')).toContain('Starting language server...')

    // Start a concurrent automated prompt while launch is still pending.
    const promptP = f.handle.prompt('Automated prompt blocked behind readiness')

    // User types prompt-like glyphs and Enter into the terminal during startup and the PTY echoes them back!
    f.handle.writeTerminal('>')
    ptyCtrl.emitData('>')
    f.handle.writeTerminal('❯')
    ptyCtrl.emitData('\x1b[36m❯ \x1b[0m')
    f.handle.writeTerminal('hello manual\r')
    ptyCtrl.emitData('hello manual\r\n')

    // Must NOT enter manual control/turn state during startup, and local echo MUST NOT mark readiness
    // or allow the automated prompt to write!
    expect(f.handle.manualControlActive).toBe(false)
    await new Promise((r) => setTimeout(r, 150))
    expect(ptyCtrl.promptWrites).toHaveLength(0)
    expect(f.diagnostics.some((d) => d.type === 'readiness_resolved')).toBe(false)

    // Once the CLI emits a real ready screen, readiness resolves and the serialized prompt dispatches cleanly!
    for (const chunk of buildFakeAntigravity166ReadyChunks()) {
      ptyCtrl.emitData(chunk.data)
    }
    await attachP
    await vi.waitFor(() => expect(ptyCtrl.promptWrites).toHaveLength(1))

    await ptyCtrl.appendHook({
      hookEventName: 'Stop',
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      lastAssistantMessage: 'Dispatched only after real readiness.',
    })
    await promptP
    expect(settleOutcome).toBe('completed')
    f.handle.detachTerminal('manual-startup-att')
  })

  it('9. excludes echoed pre-ready writeTerminal input from output evidence and resets manual/status state cleanly on readiness timeout and startup abort (FR-2, FR-3, FR-4)', async () => {
    // (a) Silent CLI + attachTerminal + writeTerminal('>', '❯', 'hello\r') echoed back ->
    //     must hit readiness_timeout with observedOutput: false, status: 'error', manualControlActive: false,
    //     leave the PTY alive, and recover on a later legitimate ready signal.
    {
      const f = await createControlledSessionFixture({
        timings: { readinessTimeoutMs: 220, readyAfterOutputMs: 50, promptAcceptanceTimeoutMs: 600 },
      })

      const attachP = f.handle.attachTerminal({ attachmentId: 'pre-ready-write-timeout-att' })
      await vi.waitFor(() => expect(f.spawned).toHaveLength(1))
      const pty1 = f.spawned[0]

      f.handle.writeTerminal('>')
      pty1.emitData('>')
      f.handle.writeTerminal('❯')
      pty1.emitData('❯')
      f.handle.writeTerminal('hello\r')
      pty1.emitData('hello\r\n')

      expect(f.handle.manualControlActive).toBe(false)
      expect(f.handle.isStreaming).toBe(false)

      const attached = await attachP
      expect(attached.attached).toBe(true)
      expect(attached.live).toBe(true)
      expect(attached.status).toBe('error')
      expect(f.handle.terminalAttached).toBe(true)
      expect(f.handle.manualControlActive).toBe(false)
      expect(f.handle.isStreaming).toBe(false)
      expect(f.handle.isLiveProcess).toBe(true)
      expect(f.handle.cliSessionStatus).toBe('error')

      const timeoutEv = f.diagnostics.find((d) => d.type === 'readiness_timeout')
      expect(timeoutEv).toBeDefined()
      expect(timeoutEv?.observedOutput).toBe(false)
      expect(timeoutEv?.observedOutputBytes).toBe(0)
      expect(timeoutEv?.observedChunkCount).toBe(0)
      expect(f.diagnostics.some((d) => d.type === 'readiness_resolved')).toBe(false)

      // A later genuine ready screen recovers the same live process. The next
      // prompt is then allowed without killing or relaunching the terminal.
      for (const chunk of buildFakeAntigravity166ReadyChunks()) {
        pty1.emitData(chunk.data)
      }
      await vi.waitFor(() => expect(f.handle.cliSessionStatus).toBe('idle'))
      const turn2 = f.handle.prompt('Subsequent prompt after pre-ready writeTerminal timeout')
      await vi.waitFor(() => expect(pty1.promptWrites).toHaveLength(1))
      expect(f.spawned).toHaveLength(1)
      await pty1.appendHook({
        hookEventName: 'Stop',
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        lastAssistantMessage: 'Subsequent turn succeeded cleanly.',
      })
      await turn2
      expect(f.handle.cliSessionStatus).toBe('idle')
      expect(f.events.some((e) => e.type === 'text' && e.delta.includes('Subsequent turn succeeded cleanly.'))).toBe(
        true,
      )
      f.handle.detachTerminal('pre-ready-write-timeout-att')
    }

    // (b) Silent CLI + attachTerminal + writeTerminal('hello\r') echoed back + startup abort() ->
    //     resets status out of starting/manual with zero leaked readiness_timeout and allows subsequent turns.
    {
      const f = await createControlledSessionFixture({
        timings: { readinessTimeoutMs: 260, readyAfterOutputMs: 50, promptAcceptanceTimeoutMs: 600 },
      })

      const attachP = f.handle.attachTerminal({ attachmentId: 'pre-ready-write-abort-att' })
      await vi.waitFor(() => expect(f.spawned).toHaveLength(1))
      const pty1 = f.spawned[0]

      f.handle.writeTerminal('>\r')
      pty1.emitData('>\r\n')
      await f.handle.abort()
      await expect(attachP).rejects.toThrow(/aborted/i)

      expect(f.handle.terminalAttached).toBe(false)
      expect(f.handle.manualControlActive).toBe(false)
      expect(f.handle.isStreaming).toBe(false)
      expect(f.handle.isLiveProcess).toBe(false)
      expect(f.handle.cliSessionStatus).toBe('idle')

      await new Promise((r) => setTimeout(r, 320))
      expect(f.diagnostics.some((d) => d.type === 'readiness_timeout')).toBe(false)
    }
  })

  it('10. does not corrupt or swallow genuine CLI ready output after un-echoed pre-ready writeTerminal input (divergent prefix, substring, clear-screen, non-echo output, and TTL expiry)', async () => {
    // (a) Un-echoed 'Apple' does not strip 'A' from genuine 'Auto mode' or 'Antigravity CLI ready'
    {
      const f = await createControlledSessionFixture({
        timings: {
          readinessTimeoutMs: 1_500,
          mcpReadinessTimeoutMs: 0,
          readyAfterOutputMs: 600,
          promptAcceptanceTimeoutMs: 600,
        },
      })
      const p = f.handle.prompt('Prompt after un-echoed Apple')
      await vi.waitFor(() => expect(f.spawned).toHaveLength(1))
      const ptyCtrl = f.spawned[0]

      // Raw/no-echo PTY: writeTerminal('Apple') produces NO echo.
      f.handle.writeTerminal('Apple')
      // Genuine 1.6.6 ready screen arrives with 'Auto mode' (shares prefix 'A' with 'Apple')!
      ptyCtrl.emitData('│ > │\r\n')
      ptyCtrl.emitData('Auto mode\r\n')

      await vi.waitFor(() => expect(ptyCtrl.promptWrites).toHaveLength(1), { timeout: 1_000 })
      expect(f.diagnostics.find((d) => d.type === 'readiness_resolved')?.readinessDetail).toBe('ready_signal')
      await ptyCtrl.appendHook({
        hookEventName: 'Stop',
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        lastAssistantMessage: 'Auto mode preserved.',
      })
      await p
    }

    // (b) Un-echoed single-char 'A' does not strip 'A' from genuine 'Antigravity CLI ready'
    {
      const f = await createControlledSessionFixture({
        timings: {
          readinessTimeoutMs: 1_500,
          mcpReadinessTimeoutMs: 0,
          readyAfterOutputMs: 600,
          promptAcceptanceTimeoutMs: 600,
        },
      })
      const p = f.handle.prompt('Prompt after un-echoed A')
      await vi.waitFor(() => expect(f.spawned).toHaveLength(1))
      const ptyCtrl = f.spawned[0]

      f.handle.writeTerminal('A')
      ptyCtrl.emitData('Antigravity CLI ready\r\n')

      await vi.waitFor(() => expect(ptyCtrl.promptWrites).toHaveLength(1), { timeout: 1_000 })
      expect(f.diagnostics.find((d) => d.type === 'readiness_resolved')?.readinessDetail).toBe('ready_signal')
      await ptyCtrl.appendHook({
        hookEventName: 'Stop',
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        lastAssistantMessage: 'Banner preserved.',
      })
      await p
    }

    // (c) Un-echoed 'hello > test' does not swallow a subsequent genuine '> ' prompt
    {
      const f = await createControlledSessionFixture({
        timings: {
          readinessTimeoutMs: 1_500,
          mcpReadinessTimeoutMs: 0,
          readyAfterOutputMs: 600,
          promptAcceptanceTimeoutMs: 600,
        },
      })
      const p = f.handle.prompt('Prompt after un-echoed hello > test')
      await vi.waitFor(() => expect(f.spawned).toHaveLength(1))
      const ptyCtrl = f.spawned[0]

      f.handle.writeTerminal('hello > test')
      ptyCtrl.emitData('> ')

      await vi.waitFor(() => expect(ptyCtrl.promptWrites).toHaveLength(1), { timeout: 1_000 })
      expect(f.diagnostics.find((d) => d.type === 'readiness_resolved')?.readinessDetail).toBe('ready_signal')
      await ptyCtrl.appendHook({
        hookEventName: 'Stop',
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        lastAssistantMessage: 'Genuine prompt preserved.',
      })
      await p
    }

    // (d) Un-echoed '>' cleared by full-screen clear (`\x1b[2J`), so genuine '> ' resolves immediately
    {
      const f = await createControlledSessionFixture({
        timings: {
          readinessTimeoutMs: 1_500,
          mcpReadinessTimeoutMs: 0,
          readyAfterOutputMs: 600,
          promptAcceptanceTimeoutMs: 600,
        },
      })
      const p = f.handle.prompt('Prompt after un-echoed > then clear screen')
      await vi.waitFor(() => expect(f.spawned).toHaveLength(1))
      const ptyCtrl = f.spawned[0]

      f.handle.writeTerminal('>')
      ptyCtrl.emitData('\x1b[2J\x1b[H> ')

      await vi.waitFor(() => expect(ptyCtrl.promptWrites).toHaveLength(1), { timeout: 1_000 })
      expect(f.diagnostics.find((d) => d.type === 'readiness_resolved')?.readinessDetail).toBe('ready_signal')
      await ptyCtrl.appendHook({
        hookEventName: 'Stop',
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        lastAssistantMessage: 'Cleared screen prompt preserved.',
      })
      await p
    }

    // (e) Un-echoed '>' cleared by genuine non-echo visible output, so later genuine '> ' resolves immediately
    {
      const f = await createControlledSessionFixture({
        timings: {
          readinessTimeoutMs: 1_500,
          mcpReadinessTimeoutMs: 0,
          readyAfterOutputMs: 600,
          promptAcceptanceTimeoutMs: 600,
        },
      })
      const p = f.handle.prompt('Prompt after un-echoed > then non-echo output')
      await vi.waitFor(() => expect(f.spawned).toHaveLength(1))
      const ptyCtrl = f.spawned[0]

      f.handle.writeTerminal('>')
      ptyCtrl.emitData('Starting language server...\r\n')
      ptyCtrl.emitData('> ')

      await vi.waitFor(() => expect(ptyCtrl.promptWrites).toHaveLength(1), { timeout: 1_000 })
      expect(f.diagnostics.find((d) => d.type === 'readiness_resolved')?.readinessDetail).toBe('ready_signal')
      await ptyCtrl.appendHook({
        hookEventName: 'Stop',
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        lastAssistantMessage: 'Post-output prompt preserved.',
      })
      await p
    }

    // (f) Un-echoed '>' expires after echo-recency TTL, so later genuine '> ' resolves immediately
    {
      let clockMs = 1_000_000
      const f = await createControlledSessionFixture({
        now: () => clockMs,
        timings: {
          readinessTimeoutMs: 1_500,
          mcpReadinessTimeoutMs: 0,
          readyAfterOutputMs: 600,
          promptAcceptanceTimeoutMs: 600,
        },
      })
      const p = f.handle.prompt('Prompt after un-echoed > TTL expiry')
      await vi.waitFor(() => expect(f.spawned).toHaveLength(1))
      const ptyCtrl = f.spawned[0]

      f.handle.writeTerminal('>')
      // Advance clock past PRE_READY_ECHO_TTL_MS without any screen clear or intermediate output.
      clockMs += 400
      ptyCtrl.emitData('> ')

      await vi.waitFor(() => expect(ptyCtrl.promptWrites).toHaveLength(1), { timeout: 1_000 })
      expect(f.diagnostics.find((d) => d.type === 'readiness_resolved')?.readinessDetail).toBe('ready_signal')
      await ptyCtrl.appendHook({
        hookEventName: 'Stop',
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        lastAssistantMessage: 'Post-TTL prompt preserved.',
      })
      await p
    }
  })
})

describe('Antigravity CLI approval guard, auto-update suppression, and version drift containment (Issue #237)', () => {
  it('suppresses false ready signals in detectAntigravityPtySignals while an approval menu is visible', () => {
    const approvalMenu = [
      '╭──────────────────────────────────────────╮',
      '│ Grant requested permission?              │',
      '│ tool:update_steps                        │',
      '│ ❯ Allow once                             │',
      '│   Allow for this session                 │',
      '│   Deny                                   │',
      '╰──────────────────────────────────────────╯',
      '  Auto mode · gemini-2.5-pro',
      '  ? for shortcuts',
    ].join('\n')
    expect(detectAntigravityPtySignals(approvalMenu).some((s) => s.type === 'ready')).toBe(false)

    // Once cleared to normal interactive prompt, ready signal fires normally.
    const idlePrompt = [
      '╭──────────────────────────────────────────╮',
      '│ > Ask anything...                        │',
      '╰──────────────────────────────────────────╯',
      '  Auto mode · gemini-2.5-pro',
      '  ? for shortcuts',
    ].join('\n')
    expect(detectAntigravityPtySignals(idlePrompt).some((s) => s.type === 'ready')).toBe(true)
  })

  it('injects AGY_CLI_DISABLE_AUTO_UPDATE=1 on both buildInteractiveLaunch and buildTurnLaunch and delivers it to spawned processes', async () => {
    const dir = await makeTempDir('opengit-cli-autoupdate-237-')
    const binDir = await makeTempDir('opengit-fake-agy-autoupdate-237-')
    const fakeCli = await createFakeInteractiveAntigravityBin(binDir)
    const adapter = createAntigravityCliBotAdapter({ antigravityBin: fakeCli.binPath })

    const interactiveSpec = adapter.buildInteractiveLaunch({
      commandPath: fakeCli.binPath,
      homeDir: dir,
      conversationId: null,
      model: null,
      reasoningEffort: null,
      logFilePath: path.join(dir, 'logs', 'antigravity.log'),
      spoolPath: path.join(dir, 'spool.jsonl'),
      botId: 'bot-autoupdate',
    })
    expect(interactiveSpec.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('1')

    const turnSpec = adapter.buildTurnLaunch({
      commandPath: fakeCli.binPath,
      homeDir: dir,
      prompt: 'Hello',
      conversationId: null,
      model: null,
      reasoningEffort: null,
    })
    expect(turnSpec.env?.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('1')

    // Spawn a real interactive CLI bot turn and verify the child process observed AGY_CLI_DISABLE_AUTO_UPDATE=1.
    await fakeCli.setScript({
      version: '1.6.7',
      conversationId: 'agy-autoupdate-conv',
      turns: [{ response: 'Auto-update suppressed cleanly.' }],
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
      name: 'No Auto Update Bot',
      about: '',
      backend: 'cli-agent',
      harnessId: 'antigravity',
    })
    await svc.api.prompt(bot.id, 'Verify env')
    await vi.waitFor(
      async () => {
        const d = await svc.api.open(bot.id)
        expect(d.bot.busy).toBe(false)
        expect(d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Auto-update suppressed'))).toBe(
          true,
        )
      },
      { timeout: 6_000 },
    )
    const procs = await fakeCli.readProcesses()
    expect(procs).toHaveLength(1)
    expect(procs[0].disableAutoUpdateEnv).toBe('1')
  })

  it('probes Antigravity CLI version in checkAvailability/listHarnesses, warns on untested versions, degrades on failure, and blocks known-broken versions with diagnostics', async () => {
    const dir = await makeTempDir('opengit-cli-ver-237-')
    const binDir = await makeTempDir('opengit-fake-agy-ver-237-')
    const fakeCli = await createFakeInteractiveAntigravityBin(binDir)
    const homeDir = path.join(dir, 'bot-home')
    await fs.mkdir(homeDir, { recursive: true })

    // 1. Tested version 1.6.7 -> ok, no warning.
    const okRegistry = createCliBotBackendRegistry({
      antigravityBin: fakeCli.binPath,
      probeVersion: async () => '1.6.7',
    })
    const okHarnesses = await okRegistry.listHarnesses()
    expect(okHarnesses[0]).toMatchObject({
      id: 'antigravity',
      available: true,
      version: '1.6.7',
      versionStatus: 'ok',
      versionWarning: null,
    })

    // 2. Untested version 1.6.8 -> available: true, non-blocking warning, still launches and records version in diagnostics/snapshot.
    const untestedAdapter = createAntigravityCliBotAdapter({
      antigravityBin: fakeCli.binPath,
      probeVersion: async () => '1.6.8',
    })
    const untestedAvail = await untestedAdapter.checkAvailability()
    expect(untestedAvail).toMatchObject({
      available: true,
      version: '1.6.8',
      versionStatus: 'untested',
    })
    expect(untestedAvail.versionWarning).toContain('1.6.8')

    await fakeCli.setScript({
      version: '1.6.8',
      conversationId: 'agy-untested-conv',
      turns: [{ response: 'Untested version ran fine.' }],
    })
    const mcpBridge = await createBotMcpBridgeServer()
    closeables.push(() => mcpBridge.close())
    const diagnostics: CliBotLifecycleDiagnosticEvent[] = []
    let lastLaunchSnapshot: { cliVersion?: string | null; cliVersionStatus?: string } | null = null
    const handle = await createCliBotSessionHandle({
      botId: 'bot-untested',
      getBotName: () => 'Untested Bot',
      homeDir,
      harnessId: 'antigravity',
      adapter: untestedAdapter,
      mcpBridge,
      registry: new BotToolRegistry(),
      getProfileIdentity: () => defaultBotProfileIdentity(),
      initialModel: null,
      initialReasoningEffort: null,
      initialConversationId: null,
      timings: FAST_TIMINGS,
      onLaunchConfig: (snap) => {
        lastLaunchSnapshot = snap
      },
      onLifecycleDiagnostic: (ev) => diagnostics.push(ev),
    })
    closeables.push(() => handle.dispose())
    await handle.prompt('Run on untested version')
    expect(lastLaunchSnapshot).toMatchObject({ cliVersion: '1.6.8', cliVersionStatus: 'untested' })
    expect(diagnostics.find((d) => d.type === 'pty_live')).toMatchObject({
      cliVersion: '1.6.8',
      cliVersionStatus: 'untested',
    })

    // 3. Probe failure degrades cleanly (available: true, version: null, no warning).
    const failedProbeAdapter = createAntigravityCliBotAdapter({
      antigravityBin: fakeCli.binPath,
      probeVersion: async () => null,
    })
    expect(await failedProbeAdapter.checkAvailability()).toMatchObject({
      available: true,
      version: null,
      versionWarning: null,
    })

    // 4. Known-broken version keeps available: true with versionStatus: 'blocked' and blocks launch with actionable error!
    const blockedAdapter = createAntigravityCliBotAdapter({
      antigravityBin: fakeCli.binPath,
      probeVersion: async () => '1.6.9',
      versionPolicy: { testedMin: '1.6.5', testedMax: '1.6.7', knownBroken: ['1.6.9'] },
    })
    const blockedAvail = await blockedAdapter.checkAvailability()
    expect(blockedAvail).toMatchObject({
      available: true,
      blocked: true,
      version: '1.6.9',
      versionStatus: 'blocked',
    })
    expect(blockedAvail.reason).toContain('1.6.9')

    const blockedDiagnostics: CliBotLifecycleDiagnosticEvent[] = []
    const blockedHandle = await createCliBotSessionHandle({
      botId: 'bot-blocked',
      getBotName: () => 'Blocked Bot',
      homeDir,
      harnessId: 'antigravity',
      adapter: blockedAdapter,
      mcpBridge,
      registry: new BotToolRegistry(),
      getProfileIdentity: () => defaultBotProfileIdentity(),
      initialModel: null,
      initialReasoningEffort: null,
      initialConversationId: null,
      timings: FAST_TIMINGS,
      onLifecycleDiagnostic: (ev) => blockedDiagnostics.push(ev),
    })
    closeables.push(() => blockedHandle.dispose())
    expect(blockedHandle.model).toBeNull()
    const blockedErrors: string[] = []
    blockedHandle.subscribe((ev) => {
      if (ev.type === 'message_end' && ev.error) blockedErrors.push(ev.error)
    })
    await blockedHandle.prompt('Should not spawn')
    expect(blockedDiagnostics.find((d) => d.type === 'terminal_failure')).toMatchObject({
      cliVersion: '1.6.9',
      cliVersionStatus: 'blocked',
      failureKind: 'launch_failed',
    })
    expect(blockedErrors.some((msg) => msg.includes('1.6.9'))).toBe(true)
  })

  it('suppresses both ready_signal and output_settle when an approval prompt appears during startup before ptyReady (Review finding #1)', async () => {
    const f = await createControlledSessionFixture({
      timings: {
        readinessTimeoutMs: 2_500,
        readyAfterOutputMs: 60,
        promptAcceptanceTimeoutMs: 1_500,
        submitDelayMs: 5,
      },
    })

    const promptPromise = f.handle.prompt('Do not dispatch during startup approval dialog')
    await vi.waitFor(() => expect(f.spawned).toHaveLength(1))
    const ptyCtrl = f.spawned[0]

    // Emit a blocking approval prompt during startup (with menu cursor and ready-like footer cues).
    ptyCtrl.emitData(
      [
        '╭──────────────────────────────────────────╮',
        '│ ⚠️ Grant requested permission?           │',
        '│ tool:update_steps                        │',
        '│ ❯ Allow once                             │',
        '│   Deny                                   │',
        '╰──────────────────────────────────────────╯',
        '  Auto mode · gemini-2.5-pro',
        '  ? for shortcuts',
      ].join('\r\n'),
    )

    // Wait well past readyAfterOutputMs (60ms) -> neither ready_signal nor output_settle may fire!
    await new Promise((r) => setTimeout(r, 180))
    expect(ptyCtrl.promptWrites).toHaveLength(0)
    expect(f.diagnostics.some((d) => d.type === 'readiness_resolved')).toBe(false)

    // Once the approval dialog clears and the genuine interactive prompt renders, readiness resolves cleanly.
    ptyCtrl.emitData(
      '\x1b[2J\x1b[1;1H│ > Ask anything... │\x1b[2;1HAuto mode · gemini-2.5-pro\x1b[3;1H? for shortcuts',
    )
    await vi.waitFor(() => expect(ptyCtrl.promptWrites).toHaveLength(1), { timeout: 1_000 })
    expect(f.diagnostics.find((d) => d.type === 'readiness_resolved')).toMatchObject({
      readinessSource: 'pty_output',
      readinessDetail: 'ready_signal',
    })

    await ptyCtrl.appendHook({
      hookEventName: 'Stop',
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      lastAssistantMessage: 'Dispatched only after approval dialog cleared.',
    })
    await promptPromise
  })

  it('rejects CLI Bot Template instantiation (create_bot preflight) when Antigravity CLI version is blocked while keeping available: true (Review finding #3)', async () => {
    const dir = await makeTempDir('opengit-cli-tpl-blocked-237-')
    const binDir = await makeTempDir('opengit-fake-agy-tpl-blocked-237-')
    const fakeCli = await createFakeInteractiveAntigravityBin(binDir)
    const blockedRegistry = createCliBotBackendRegistry({
      antigravityBin: fakeCli.binPath,
      probeVersion: async () => '1.6.9',
      versionPolicy: { testedMin: '1.6.5', testedMax: '1.6.7', knownBroken: ['1.6.9'] },
    })

    const captured: { result: { ok?: boolean; code?: string; reason?: string; isError?: boolean; text?: string } | null } = {
      result: null,
    }
    let cliTemplateId = ''
    const piBackend: AiBackend = {
      ...createMinimalPiBackend(),
      async createChatSession(sessionOpts) {
        const listeners = new Set<(ev: import('../src/main/aiBackend').AgentChatSessionEvent) => void>()
        let busy = false
        return {
          get model() {
            return TEST_PI_MODEL
          },
          get isStreaming() {
            return busy
          },
          get isCompacting() {
            return false
          },
          get sessionFile() {
            return sessionOpts.sessionFile
          },
          subscribe(listener) {
            listeners.add(listener)
            return () => listeners.delete(listener)
          },
          async prompt() {
            busy = true
            try {
              const tools = sessionOpts.toolSet?.customTools ?? sessionOpts.customTools ?? []
              const createTool = tools.find((t) => t.name === 'create_bot')
              const res = (await createTool?.execute({
                template: cliTemplateId,
                name: 'Blocked CLI Sub-Bot',
                about: 'Should fail preflight',
              })) as {
                isError?: boolean
                text?: string
                content?: Array<{ text?: string }>
                details?: Record<string, unknown>
              }
              captured.result = {
                isError: Boolean(res?.isError),
                text: res?.text ?? res?.content?.[0]?.text ?? '',
                ...(res?.details ?? {}),
              }
              for (const l of listeners) {
                l({ type: 'text', delta: 'Attempted sub-bot creation.' })
                l({ type: 'message_end' })
                l({ type: 'settled', aborted: false })
              }
            } finally {
              busy = false
            }
          },
          async prepareAttachments() {
            return { text: '', images: [], shown: [] }
          },
          async syncModel() {},
          async steer() {},
          async setModel() {
            return TEST_PI_MODEL
          },
          setReasoningEffort(effort) {
            return effort
          },
          async abort() {},
          async dispose() {
            listeners.clear()
          },
        }
      },
    }

    const svc = createBotsApi({
      backend: piBackend,
      dataDir: () => dir,
      toolCatalog: new BotToolRegistry(),
      cliBotBackendRegistry: blockedRegistry,
      emitEvent: () => undefined,
    })
    closeables.push(() => svc.shutdown())

    const harnesses = await blockedRegistry.listHarnesses()
    expect(harnesses[0]).toMatchObject({ id: 'antigravity', available: true, versionStatus: 'blocked', version: '1.6.9' })

    const tpl = await svc.botTemplates.api.create({
      name: 'Antigravity Blocked Template',
      about: 'CLI template for blocked-version preflight test',
      backend: 'cli-agent',
      cliHarnessId: 'antigravity',
      cliModel: 'gemini-2.5-pro',
      assignToAllBots: true,
    })
    cliTemplateId = tpl.id

    const parent = await svc.api.create({ name: 'Parent Pi Bot', about: '' })
    await svc.api.prompt(parent.id, 'Create CLI sub-bot')
    await vi.waitFor(() => expect(captured.result).not.toBeNull(), { timeout: 5_000 })

    expect(captured.result?.isError).toBe(true)
    expect(captured.result?.code).toBe('preflight_failed')
    expect(captured.result?.text).toContain('1.6.9')
    expect(captured.result?.text).toMatch(/blocked|incompatible/i)
    // No broken sub-bot record was created on disk!
    expect((await svc.api.list()).bots.some((b) => b.name === 'Blocked CLI Sub-Bot')).toBe(false)
  })
})

describe('Local MCP bridge readiness gating on cold and restarted launches (Issue #239)', () => {
  async function readBotMcpConfig(homeDir: string): Promise<{ url: string; token: string; sessionId: string }> {
    const cfgPath = path.join(homeDir, '.agents', 'plugins', 'opengit-bot', 'mcp_config.json')
    const raw = JSON.parse(await fs.readFile(cfgPath, 'utf8')) as {
      mcpServers?: { tools?: { url?: string; serverUrl?: string; headers?: { Authorization?: string } } }
    }
    const server = raw.mcpServers?.tools
    const url = server?.url ?? server?.serverUrl ?? ''
    const auth = server?.headers?.Authorization ?? ''
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
    const match = /\/mcp\/([^/]+)$/.exec(url)
    return { url, token, sessionId: match?.[1] ?? '' }
  }

  async function postMcpRpc(
    url: string,
    token: string | null,
    body: unknown,
  ): Promise<{ status: number; text: string }> {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (token !== null) headers.authorization = `Bearer ${token}`
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) })
    return { status: res.status, text: await res.text() }
  }

  it('1. waits for tools/list arriving after PTY ready_signal on cold start, executes Turn 1 MCP tools, and adds 0ms wait on warm Turn 2+ (FR-1, FR-3, FR-5)', async () => {
    expect(DEFAULT_MCP_READINESS_TIMEOUT_MS).toBe(10_000)

    const dir = await makeTempDir('opengit-cli-mcp-239-cold-')
    const binDir = await makeTempDir('opengit-fake-agy-239-cold-')
    const fakeCli = await createFakeInteractiveAntigravityBin(binDir)
    await fakeCli.setScript({
      conversationId: 'agy-conv-239-cold',
      mcpStartupDelayMs: 550,
      turns: [
        {
          mcpCalls: [{ name: 'add_rule', args: { content: 'Always wait for MCP tools on Turn 1.' } }],
          response: 'Turn 1 executed add_rule over MCP cleanly.',
        },
        {
          response: 'Warm Turn 2 ran with zero MCP wait.',
        },
      ],
    })

    const diagnostics: CliBotLifecycleDiagnosticEvent[] = []
    const svc = createBotsApi({
      backend: createMinimalPiBackend(),
      dataDir: () => dir,
      toolCatalog: new BotToolRegistry(),
      antigravityCliBin: fakeCli.binPath,
      onCliLifecycleDiagnostic: (ev) => diagnostics.push(ev),
      cliBotTimings: { ...FAST_TIMINGS, mcpReadinessTimeoutMs: 5_000 },
      emitEvent: () => undefined,
    })
    closeables.push(() => svc.shutdown())

    const bot = await svc.api.create({
      name: 'Cold MCP Bot',
      about: 'Tests Turn 1 MCP readiness gate.',
      backend: 'cli-agent',
      harnessId: 'antigravity',
    })

    const t1Start = Date.now()
    await svc.api.prompt(bot.id, 'Run Turn 1 with MCP tool')
    await vi.waitFor(
      async () => {
        const d = await svc.api.open(bot.id)
        expect(d.bot.busy).toBe(false)
        expect(
          d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Turn 1 executed add_rule over MCP cleanly.')),
        ).toBe(true)
      },
      { timeout: 10_000 },
    )
    expect(Date.now() - t1Start).toBeGreaterThanOrEqual(450)

    // Verify Turn 1 prompt arrived AFTER startup MCP tools/list completed and tool actually ran!
    const turnsAfter1 = (await fakeCli.readTurns()).filter((t) => t.kind === 'prompt')
    expect(turnsAfter1).toHaveLength(1)
    expect(turnsAfter1[0].mcpToolsReadyAtPrompt).toBe(true)
    expect(turnsAfter1[0].mcpReadyAt).toBeTypeOf('number')
    expect(turnsAfter1[0].receivedAt!).toBeGreaterThanOrEqual(turnsAfter1[0].mcpReadyAt!)

    // Verify rule was persisted by Turn 1's MCP tool call!
    const rules = (await svc.api.listKnowledge(bot.id)).filter((k) => k.kind === 'rule')
    expect(rules.some((r) => r.content.includes('Always wait for MCP tools on Turn 1.'))).toBe(true)

    // Verify event ordering: readiness_resolved -> mcp_ready -> prompt_write!
    const launch1Events = diagnostics.filter((e) => e.launchAttempt === 1)
    const idxPtyReady = launch1Events.findIndex((e) => e.type === 'readiness_resolved')
    const idxMcpReady = launch1Events.findIndex((e) => e.type === 'mcp_ready')
    const idxPromptWrite = launch1Events.findIndex((e) => e.type === 'prompt_write')
    expect(idxPtyReady).toBeGreaterThanOrEqual(0)
    expect(idxMcpReady).toBeGreaterThan(idxPtyReady)
    expect(idxPromptWrite).toBeGreaterThan(idxMcpReady)

    const mcpReadyEv = launch1Events[idxMcpReady]
    expect(mcpReadyEv).toMatchObject({
      type: 'mcp_ready',
      botId: bot.id,
      harnessId: 'antigravity',
      launchAttempt: 1,
      resumed: false,
      mcpInitializeObserved: true,
      mcpToolsListObserved: true,
    })
    expect(mcpReadyEv.turnId).toBeTruthy()
    expect(mcpReadyEv.requestId).toBeTruthy()
    expect(mcpReadyEv.mcpElapsedMs).toBeGreaterThanOrEqual(450)

    // Warm Turn 2 incurs 0ms MCP wait and does not emit a second mcp_ready.
    const t2Start = Date.now()
    await svc.api.prompt(bot.id, 'Warm Turn 2 prompt')
    await vi.waitFor(
      async () => {
        const d = await svc.api.open(bot.id)
        expect(d.bot.busy).toBe(false)
        expect(
          d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Warm Turn 2 ran with zero MCP wait.')),
        ).toBe(true)
      },
      { timeout: 5_000 },
    )
    expect(Date.now() - t2Start).toBeLessThan(450)
    expect(diagnostics.filter((e) => e.type === 'mcp_ready')).toHaveLength(1)

    // Verify cli-lifecycle.jsonl persisted mcp_ready with zero tokens/secrets/prompt text.
    const lifecyclePath = cliBotLifecycleLogFilePath(path.join(dir, 'bots', bot.id))
    const rawLifecycle = await fs.readFile(lifecyclePath, 'utf8')
    expect(rawLifecycle).toContain('"type":"mcp_ready"')
    expect(rawLifecycle).not.toContain('Run Turn 1 with MCP tool')
    expect(rawLifecycle).not.toMatch(/Bearer\s+[A-Za-z0-9_-]{12,}/)
    expect(rawLifecycle).not.toContain('http://127.0.0.1')
  })

  it('2. resolves immediately when batched tools/list arrives before PTY ready_signal (FR-1, FR-3)', async () => {
    const dir = await makeTempDir('opengit-cli-mcp-239-early-')
    const binDir = await makeTempDir('opengit-fake-agy-239-early-')
    const fakeCli = await createFakeInteractiveAntigravityBin(binDir)
    await fakeCli.setScript({
      conversationId: 'agy-conv-239-early',
      startupDelayMs: 420,
      mcpStartupDelayMs: 10,
      batchMcpStartup: true,
      turns: [{ response: 'Dispatched immediately once PTY became ready.' }],
    })

    const diagnostics: CliBotLifecycleDiagnosticEvent[] = []
    const svc = createBotsApi({
      backend: createMinimalPiBackend(),
      dataDir: () => dir,
      toolCatalog: new BotToolRegistry(),
      antigravityCliBin: fakeCli.binPath,
      onCliLifecycleDiagnostic: (ev) => diagnostics.push(ev),
      cliBotTimings: { ...FAST_TIMINGS, mcpReadinessTimeoutMs: 5_000 },
      emitEvent: () => undefined,
    })
    closeables.push(() => svc.shutdown())

    const bot = await svc.api.create({
      name: 'Early MCP Bot',
      about: 'MCP ready before PTY ready.',
      backend: 'cli-agent',
      harnessId: 'antigravity',
    })

    await svc.api.prompt(bot.id, 'Early MCP test prompt')
    await vi.waitFor(
      async () => {
        const d = await svc.api.open(bot.id)
        expect(d.bot.busy).toBe(false)
        expect(
          d.transcript.items.some(
            (i) => i.kind === 'assistant' && i.text.includes('Dispatched immediately once PTY became ready.'),
          ),
        ).toBe(true)
      },
      { timeout: 10_000 },
    )

    const idxMcpReady = diagnostics.findIndex((e) => e.type === 'mcp_ready')
    const idxPtyReady = diagnostics.findIndex((e) => e.type === 'readiness_resolved')
    const idxPromptWrite = diagnostics.findIndex((e) => e.type === 'prompt_write')
    expect(idxMcpReady).toBeGreaterThanOrEqual(0)
    expect(idxPtyReady).toBeGreaterThan(idxMcpReady)
    expect(idxPromptWrite).toBeGreaterThan(idxPtyReady)
    expect(diagnostics[idxMcpReady]).toMatchObject({
      mcpInitializeObserved: true,
      mcpToolsListObserved: true,
    })
    // Prompt write happened immediately after readiness_resolved (< 150ms delta).
    expect(diagnostics[idxPromptWrite].at - diagnostics[idxPtyReady].at).toBeLessThan(150)
  })

  it('3. rotates mcpBinding on model/effort restart, crash recovery, New conversation, and idle-disposal resume, rejecting unauthenticated/revoked/prior-session spoofing (FR-2, FR-3)', async () => {
    const f = await createControlledSessionFixture({
      emitReadyOnSpawn: true,
      timings: {
        readinessTimeoutMs: 2_000,
        mcpReadinessTimeoutMs: 5_000,
        promptAcceptanceTimeoutMs: 2_000,
      },
    })

    // Launch 1 (cold start)
    const p1 = f.handle.prompt('Turn 1 cold')
    await vi.waitFor(() => expect(f.spawned).toHaveLength(1))
    await vi.waitFor(() => expect(f.diagnostics.some((d) => d.launchAttempt === 1 && d.type === 'readiness_resolved')).toBe(true))
    await new Promise((r) => setTimeout(r, 80))
    expect(f.spawned[0].promptWrites).toHaveLength(0)

    const cfg1 = await readBotMcpConfig(f.homeDir)
    expect(cfg1.sessionId).toBeTruthy()
    expect(f.mcpBridge.hasActiveSession(cfg1.sessionId)).toBe(true)

    // Unauthenticated & wrong-token requests cannot satisfy readiness.
    expect((await postMcpRpc(cfg1.url, null, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(401)
    expect((await postMcpRpc(cfg1.url, 'bad-token', { jsonrpc: '2.0', id: 2, method: 'tools/list' })).status).toBe(401)
    await new Promise((r) => setTimeout(r, 60))
    expect(f.spawned[0].promptWrites).toHaveLength(0)

    // Authenticated initialize + tools/list on Launch 1 unblocks Turn 1.
    expect((await postMcpRpc(cfg1.url, cfg1.token, { jsonrpc: '2.0', id: 3, method: 'initialize', params: {} })).status).toBe(200)
    expect((await postMcpRpc(cfg1.url, cfg1.token, { jsonrpc: '2.0', id: 4, method: 'tools/list' })).status).toBe(200)
    await vi.waitFor(() => expect(f.spawned[0].promptWrites).toHaveLength(1), { timeout: 2_000 })
    await f.spawned[0].appendHook({
      hookEventName: 'Stop',
      conversationId: 'conv-rotate-1',
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      lastAssistantMessage: 'Turn 1 done',
    })
    await p1

    // Restart via updateCliConfig (model/effort change) -> revokes Launch 1 binding & registers Launch 2 binding!
    f.handle.updateCliConfig({ model: 'gemini-2.5-flash', reasoningEffort: 'low' })
    await vi.waitFor(() => expect(f.spawned).toHaveLength(2), { timeout: 2_000 })
    await vi.waitFor(() => expect(f.diagnostics.some((d) => d.launchAttempt === 2 && d.type === 'readiness_resolved')).toBe(true))
    expect(f.mcpBridge.hasActiveSession(cfg1.sessionId)).toBe(false)

    const cfg2 = await readBotMcpConfig(f.homeDir)
    expect(cfg2.sessionId).not.toBe(cfg1.sessionId)
    expect(cfg2.token).not.toBe(cfg1.token)
    expect(f.mcpBridge.hasActiveSession(cfg2.sessionId)).toBe(true)

    const p2 = f.handle.prompt('Turn 2 after model restart')
    await new Promise((r) => setTimeout(r, 80))
    expect(f.spawned[1].promptWrites).toHaveLength(0)

    // Prior-session (revoked) request MUST return 401 and MUST NOT satisfy Launch 2 readiness!
    expect((await postMcpRpc(cfg1.url, cfg1.token, { jsonrpc: '2.0', id: 5, method: 'tools/list' })).status).toBe(401)
    await new Promise((r) => setTimeout(r, 60))
    expect(f.spawned[1].promptWrites).toHaveLength(0)

    // Launch 2 tools/list unblocks Turn 2.
    expect((await postMcpRpc(cfg2.url, cfg2.token, { jsonrpc: '2.0', id: 6, method: 'tools/list' })).status).toBe(200)
    await vi.waitFor(() => expect(f.spawned[1].promptWrites).toHaveLength(1), { timeout: 2_000 })
    await f.spawned[1].appendHook({
      hookEventName: 'Stop',
      conversationId: 'conv-rotate-1',
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      lastAssistantMessage: 'Turn 2 done',
    })
    await p2

    // Crash recovery -> revokes Launch 2 binding & Launch 3 waits for fresh tools/list!
    f.spawned[1].emitExit({ exitCode: 1 })
    await vi.waitFor(() => expect(f.mcpBridge.hasActiveSession(cfg2.sessionId)).toBe(false))

    const p3 = f.handle.prompt('Turn 3 after crash')
    await vi.waitFor(() => expect(f.spawned).toHaveLength(3), { timeout: 2_000 })
    await vi.waitFor(() => expect(f.diagnostics.some((d) => d.launchAttempt === 3 && d.type === 'readiness_resolved')).toBe(true))
    const cfg3 = await readBotMcpConfig(f.homeDir)
    expect(cfg3.sessionId).not.toBe(cfg2.sessionId)
    await new Promise((r) => setTimeout(r, 80))
    expect(f.spawned[2].promptWrites).toHaveLength(0)
    expect((await postMcpRpc(cfg3.url, cfg3.token, { jsonrpc: '2.0', id: 7, method: 'tools/list' })).status).toBe(200)
    await vi.waitFor(() => expect(f.spawned[2].promptWrites).toHaveLength(1), { timeout: 2_000 })
    await f.spawned[2].appendHook({
      hookEventName: 'Stop',
      conversationId: 'conv-rotate-1',
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      lastAssistantMessage: 'Turn 3 done',
    })
    await p3

    // New conversation (resetConversation) -> revokes Launch 3 binding & Launch 4 waits for fresh tools/list!
    await f.handle.resetConversation()
    expect(f.mcpBridge.hasActiveSession(cfg3.sessionId)).toBe(false)

    const p4 = f.handle.prompt('Turn 4 after New conversation')
    await vi.waitFor(() => expect(f.spawned).toHaveLength(4), { timeout: 2_000 })
    await vi.waitFor(() => expect(f.diagnostics.some((d) => d.launchAttempt === 4 && d.type === 'readiness_resolved')).toBe(true))
    const cfg4 = await readBotMcpConfig(f.homeDir)
    expect(cfg4.sessionId).not.toBe(cfg3.sessionId)
    await new Promise((r) => setTimeout(r, 80))
    expect(f.spawned[3].promptWrites).toHaveLength(0)
    expect((await postMcpRpc(cfg4.url, cfg4.token, { jsonrpc: '2.0', id: 8, method: 'tools/list' })).status).toBe(200)
    await vi.waitFor(() => expect(f.spawned[3].promptWrites).toHaveLength(1), { timeout: 2_000 })
    await f.spawned[3].appendHook({
      hookEventName: 'Stop',
      conversationId: 'conv-rotate-2',
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      lastAssistantMessage: 'Turn 4 done',
    })
    await p4

    // Also verify idle-disposal / restart resume via full Bots service waits for resumed Launch's tools/list!
    const svcDir = await makeTempDir('opengit-cli-mcp-239-resume-')
    const binDir = await makeTempDir('opengit-fake-agy-239-resume-')
    const fakeCli = await createFakeInteractiveAntigravityBin(binDir)
    await fakeCli.setScript({
      conversationId: 'agy-conv-239-resume',
      mcpStartupDelayMs: 420,
      turns: [
        { response: 'Before idle disposal' },
        { response: 'After idle disposal resume' },
      ],
    })
    const resumeDiags: CliBotLifecycleDiagnosticEvent[] = []
    const svc1 = createBotsApi({
      backend: createMinimalPiBackend(),
      dataDir: () => svcDir,
      toolCatalog: new BotToolRegistry(),
      antigravityCliBin: fakeCli.binPath,
      onCliLifecycleDiagnostic: (ev) => resumeDiags.push(ev),
      cliBotTimings: { ...FAST_TIMINGS, mcpReadinessTimeoutMs: 5_000 },
      emitEvent: () => undefined,
    })
    const bot = await svc1.api.create({
      name: 'Resume MCP Bot',
      about: 'Tests resume MCP readiness.',
      backend: 'cli-agent',
      harnessId: 'antigravity',
    })
    await svc1.api.prompt(bot.id, 'First turn before idle disposal')
    await vi.waitFor(
      async () => {
        const d = await svc1.api.open(bot.id)
        expect(d.bot.busy).toBe(false)
        expect(d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Before idle disposal'))).toBe(
          true,
        )
      },
      { timeout: 10_000 },
    )
    // Simulate idle disposal / app restart by shutting down svc1 and launching svc2 on same dataDir.
    svc1.shutdown()

    const svc2 = createBotsApi({
      backend: createMinimalPiBackend(),
      dataDir: () => svcDir,
      toolCatalog: new BotToolRegistry(),
      antigravityCliBin: fakeCli.binPath,
      onCliLifecycleDiagnostic: (ev) => resumeDiags.push(ev),
      cliBotTimings: { ...FAST_TIMINGS, mcpReadinessTimeoutMs: 5_000 },
      emitEvent: () => undefined,
    })
    closeables.push(() => svc2.shutdown())

    const resumeStart = Date.now()
    await svc2.api.prompt(bot.id, 'Resumed Turn 1 after idle disposal')
    await vi.waitFor(
      async () => {
        const d = await svc2.api.open(bot.id)
        expect(d.bot.busy).toBe(false)
        expect(
          d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('After idle disposal resume')),
        ).toBe(true)
      },
      { timeout: 10_000 },
    )
    expect(Date.now() - resumeStart).toBeGreaterThanOrEqual(350)
    const resumeTurns = (await fakeCli.readTurns()).filter((t) => t.kind === 'prompt')
    expect(resumeTurns).toHaveLength(2)
    expect(resumeTurns[1].mcpToolsReadyAtPrompt).toBe(true)
    const resumedMcpReady = resumeDiags.filter((d) => d.type === 'mcp_ready' && d.resumed === true)
    expect(resumedMcpReady).toHaveLength(1)
  })

  it('4. keeps attachTerminal and compact gated on PTY readiness only without blocking on MCP (FR-3)', async () => {
    const binDir = await makeTempDir('opengit-fake-agy-239-nonblock-')
    const fakeCli = await createFakeInteractiveAntigravityBin(binDir)
    await fakeCli.setScript({
      conversationId: 'agy-conv-239-nonblock',
      omitMcpStartup: true,
      defaultCompaction: { summary: 'Compacted without MCP' },
    })

    const homeDir = await makeTempDir('opengit-cli-home-239-nonblock-')
    const mcpBridge = createBotMcpBridgeServer()
    closeables.push(() => mcpBridge.close())
    const adapter = createAntigravityCliBotAdapter({ antigravityBin: fakeCli.binPath })
    const handle = await createCliBotSessionHandle({
      botId: 'bot-239-nonblock',
      getBotName: () => 'Nonblock Bot',
      homeDir,
      harnessId: 'antigravity',
      adapter,
      mcpBridge,
      registry: new BotToolRegistry(),
      getProfileIdentity: () => defaultBotProfileIdentity(),
      initialModel: null,
      initialReasoningEffort: null,
      initialConversationId: null,
      timings: { ...FAST_TIMINGS, mcpReadinessTimeoutMs: 6_000 },
    })
    closeables.push(() => handle.dispose())

    // attachTerminal must resolve immediately on PTY readiness without waiting 6s for MCP.
    const attachStart = Date.now()
    const snap = await handle.attachTerminal()
    expect(snap.attached).toBe(true)
    expect(snap.live).toBe(true)
    expect(Date.now() - attachStart).toBeLessThan(2_000)
    handle.detachTerminal(snap.attachmentId)

    // compact must also resolve immediately on PTY readiness without waiting 6s for MCP.
    const compactStart = Date.now()
    const compRes = await handle.compact!()
    expect(compRes.summary).toMatch(/compacted/i)
    expect(Date.now() - compactStart).toBeLessThan(2_000)
  })

  it('5. degrades gracefully on MCP readiness timeout, emits non-sensitive mcp_readiness_timeout, and does not re-wait on warm Turn 2 (FR-4, FR-5)', async () => {
    const dir = await makeTempDir('opengit-cli-mcp-239-timeout-')
    const binDir = await makeTempDir('opengit-fake-agy-239-timeout-')
    const fakeCli = await createFakeInteractiveAntigravityBin(binDir)
    const SECRET_PROMPT = 'SUPER_SECRET_TURN_1_PAYLOAD_239'
    await fakeCli.setScript({
      conversationId: 'agy-conv-239-timeout',
      omitMcpStartup: true,
      turns: [
        { response: 'Proceeded after MCP timeout.' },
        { response: 'Warm Turn 2 after timeout.' },
      ],
    })

    const diagnostics: CliBotLifecycleDiagnosticEvent[] = []
    const svc = createBotsApi({
      backend: createMinimalPiBackend(),
      dataDir: () => dir,
      toolCatalog: new BotToolRegistry(),
      antigravityCliBin: fakeCli.binPath,
      onCliLifecycleDiagnostic: (ev) => diagnostics.push(ev),
      cliBotTimings: { ...FAST_TIMINGS, mcpReadinessTimeoutMs: 260 },
      emitEvent: () => undefined,
    })
    closeables.push(() => svc.shutdown())

    const bot = await svc.api.create({
      name: 'Timeout Fallback Bot',
      about: 'Degrades gracefully on MCP timeout.',
      backend: 'cli-agent',
      harnessId: 'antigravity',
    })

    const t1Start = Date.now()
    await svc.api.prompt(bot.id, SECRET_PROMPT)
    await vi.waitFor(
      async () => {
        const d = await svc.api.open(bot.id)
        expect(d.bot.busy).toBe(false)
        expect(
          d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Proceeded after MCP timeout.')),
        ).toBe(true)
      },
      { timeout: 10_000 },
    )
    expect(Date.now() - t1Start).toBeGreaterThanOrEqual(220)

    const timeoutEvents = diagnostics.filter((d) => d.type === 'mcp_readiness_timeout')
    expect(timeoutEvents).toHaveLength(1)
    expect(timeoutEvents[0]).toMatchObject({
      type: 'mcp_readiness_timeout',
      botId: bot.id,
      harnessId: 'antigravity',
      launchAttempt: 1,
      mcpInitializeObserved: false,
      mcpToolsListObserved: false,
      timeoutMs: 260,
    })
    expect(timeoutEvents[0].turnId).toBeTruthy()
    expect(timeoutEvents[0].requestId).toBeTruthy()
    expect(timeoutEvents[0].mcpElapsedMs).toBeGreaterThanOrEqual(200)

    // Warm Turn 2 proceeds immediately without waiting another 260ms or emitting a second timeout.
    await svc.api.prompt(bot.id, 'Warm Turn 2 prompt')
    await vi.waitFor(
      async () => {
        const d = await svc.api.open(bot.id)
        expect(d.bot.busy).toBe(false)
        expect(
          d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Warm Turn 2 after timeout.')),
        ).toBe(true)
      },
      { timeout: 5_000 },
    )
    expect(diagnostics.filter((d) => d.type === 'mcp_readiness_timeout')).toHaveLength(1)

    // Verify cli-lifecycle.jsonl contains mcp_readiness_timeout with zero tokens or prompt text.
    const rawLifecycle = await fs.readFile(cliBotLifecycleLogFilePath(path.join(dir, 'bots', bot.id)), 'utf8')
    expect(rawLifecycle).toContain('"type":"mcp_readiness_timeout"')
    expect(rawLifecycle).not.toContain(SECRET_PROMPT)
    expect(rawLifecycle).not.toMatch(/Bearer\s+[A-Za-z0-9_-]{12,}/)
    expect(rawLifecycle).not.toContain('http://127.0.0.1')
  })

  it('6. cancels timers/waiters cleanly with zero prompt bytes written on abort, dispose, and PTY exit during MCP readiness wait (FR-4)', async () => {
    // 6a. abort() during MCP readiness wait settles promptly with zero prompt bytes and no Esc sent
    {
      const f = await createControlledSessionFixture({
        emitReadyOnSpawn: true,
        timings: { readinessTimeoutMs: 2_000, mcpReadinessTimeoutMs: 10_000, promptAcceptanceTimeoutMs: 2_000 },
      })
      const started = Date.now()
      const p = f.handle.prompt('Abort while awaiting MCP')
      await vi.waitFor(() => expect(f.diagnostics.some((d) => d.type === 'readiness_resolved')).toBe(true))
      await new Promise((r) => setTimeout(r, 30))
      expect(f.spawned[0].promptWrites).toHaveLength(0)

      await f.handle.abort()
      await p
      expect(Date.now() - started).toBeLessThan(1_500)
      expect(f.handle.isStreaming).toBe(false)
      expect(f.spawned[0].promptWrites).toHaveLength(0)
      expect(f.spawned[0].writes).toHaveLength(0)
      expect(f.diagnostics.some((d) => d.type === 'terminal_failure' && d.failureKind === 'aborted')).toBe(true)
    }

    // 6b. dispose() during MCP readiness wait settles promptly with zero prompt bytes & revokes MCP binding
    {
      const f = await createControlledSessionFixture({
        emitReadyOnSpawn: true,
        timings: { readinessTimeoutMs: 2_000, mcpReadinessTimeoutMs: 10_000, promptAcceptanceTimeoutMs: 2_000 },
      })
      const started = Date.now()
      const p = f.handle.prompt('Dispose while awaiting MCP')
      await vi.waitFor(() => expect(f.diagnostics.some((d) => d.type === 'readiness_resolved')).toBe(true))
      const cfg = await readBotMcpConfig(f.homeDir)
      expect(f.mcpBridge.hasActiveSession(cfg.sessionId)).toBe(true)

      f.handle.dispose()
      await p
      expect(Date.now() - started).toBeLessThan(1_500)
      expect(f.handle.isStreaming).toBe(false)
      expect(f.spawned[0].promptWrites).toHaveLength(0)
      expect(f.mcpBridge.hasActiveSession(cfg.sessionId)).toBe(false)
    }

    // 6c. PTY exit during MCP readiness wait settles promptly with error, zero prompt bytes, no idle notice, and healthy next launch
    {
      const f = await createControlledSessionFixture({
        emitReadyOnSpawn: true,
        timings: { readinessTimeoutMs: 2_000, mcpReadinessTimeoutMs: 10_000, promptAcceptanceTimeoutMs: 2_000 },
      })
      const started = Date.now()
      const p = f.handle.prompt('PTY crashes while awaiting MCP')
      await vi.waitFor(() => expect(f.diagnostics.some((d) => d.type === 'readiness_resolved')).toBe(true))
      await new Promise((r) => setTimeout(r, 30))

      f.spawned[0].emitExit({ exitCode: 137 })
      await p
      expect(Date.now() - started).toBeLessThan(1_500)
      expect(f.handle.isStreaming).toBe(false)
      expect(f.spawned[0].promptWrites).toHaveLength(0)
      expect(f.diagnostics.some((d) => d.type === 'terminal_failure' && d.failureKind === 'process_exit')).toBe(true)
      expect(f.events.some((e) => e.type === 'message_end' && typeof e.error === 'string' && /exited/i.test(e.error))).toBe(true)
      expect(f.events.some((e) => e.type === 'notice' && /process stopped/i.test(e.text))).toBe(false)

      // Next launch recovers cleanly with a fresh MCP binding!
      const p2 = f.handle.prompt('Recover cleanly after MCP-wait crash')
      await vi.waitFor(() => expect(f.spawned).toHaveLength(2))
      await vi.waitFor(() => expect(f.diagnostics.some((d) => d.launchAttempt === 2 && d.type === 'readiness_resolved')).toBe(true))
      const cfg2 = await readBotMcpConfig(f.homeDir)
      expect((await postMcpRpc(cfg2.url, cfg2.token, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(200)
      await vi.waitFor(() => expect(f.spawned[1].promptWrites).toHaveLength(1), { timeout: 2_000 })
      await f.spawned[1].appendHook({
        hookEventName: 'Stop',
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        lastAssistantMessage: 'Recovered cleanly.',
      })
      await p2
    }
  })

  it('7. handles manual writeTerminal input, Esc, and abort during MCP wait without interleaving automated prompt bytes, wedging manualControlActive, or losing queued inbox prompts (Review finding #1)', async () => {
    // 7a. Full Bots service: manual prompt typed during MCP wait cancels pre-dispatch automated Turn 1
    // cleanly (zero automated Turn 1 bytes), reconciles the manual turn via PreInvocation, and preserves
    // + drains queued inbox Prompt 2 after manual control settles!
    {
      const dir = await makeTempDir('opengit-cli-mcp-239-manual-svc-')
      const binDir = await makeTempDir('opengit-fake-agy-239-manual-svc-')
      const fakeCli = await createFakeInteractiveAntigravityBin(binDir)
      await fakeCli.setScript({
        conversationId: 'agy-conv-239-manual',
        mcpStartupDelayMs: 650,
        turns: [
          { response: 'Manual turn reply during MCP wait.' },
          { response: 'Queued Prompt 2 drained cleanly after manual turn.' },
        ],
      })

      const diagnostics: CliBotLifecycleDiagnosticEvent[] = []
      const svc = createBotsApi({
        backend: createMinimalPiBackend(),
        dataDir: () => dir,
        toolCatalog: new BotToolRegistry(),
        antigravityCliBin: fakeCli.binPath,
        onCliLifecycleDiagnostic: (ev) => diagnostics.push(ev),
        cliBotTimings: { ...FAST_TIMINGS, mcpReadinessTimeoutMs: 5_000 },
        emitEvent: () => undefined,
      })
      closeables.push(() => svc.shutdown())

      const bot = await svc.api.create({
        name: 'Manual MCP Wait Bot',
        about: 'Tests manual takeover during MCP wait.',
        backend: 'cli-agent',
        harnessId: 'antigravity',
      })

      // Start Prompt 1 (enters MCP wait after PTY ready) and enqueue Prompt 2 in durable inbox.
      await svc.api.prompt(bot.id, 'Automated Turn 1 should be cancelled before write')
      await vi.waitFor(
        () => expect(diagnostics.some((d) => d.launchAttempt === 1 && d.type === 'readiness_resolved')).toBe(true),
        { timeout: 5_000 },
      )
      await svc.api.attachCliTerminal(bot.id, { attachmentId: 'diag-manual-239' })
      await svc.api.prompt(bot.id, 'Queued Prompt 2 must be preserved')
      expect((await svc.api.open(bot.id)).bot.queuedCount).toBe(1)

      // Before MCP tools/list arrives, submit a manual prompt via writeCliTerminal!
      await svc.api.writeCliTerminal(bot.id, 'Manual check during MCP wait\r')

      // Wait for BOTH the manual turn and the preserved queued Prompt 2 to finish.
      await vi.waitFor(
        async () => {
          const d = await svc.api.open(bot.id)
          expect(d.bot.busy).toBe(false)
          expect(d.bot.cliManualControl).toBe(false)
          expect(d.bot.queuedCount).toBe(0)
          expect(
            d.transcript.items.some(
              (i) => i.kind === 'assistant' && i.text.includes('Manual turn reply during MCP wait.'),
            ),
          ).toBe(true)
          expect(
            d.transcript.items.some(
              (i) => i.kind === 'assistant' && i.text.includes('Queued Prompt 2 drained cleanly after manual turn.'),
            ),
          ).toBe(true)
        },
        { timeout: 10_000 },
      )

      // Verify ZERO automated Turn 1 bytes were ever written to the CLI!
      const turns = (await fakeCli.readTurns()).filter((t) => t.kind === 'prompt')
      expect(turns).toHaveLength(2)
      expect(turns[0].prompt).toBe('Manual check during MCP wait')
      expect(turns[1].prompt).toContain('Queued Prompt 2 must be preserved')
      expect(turns.some((t) => t.prompt.includes('Automated Turn 1 should be cancelled before write'))).toBe(false)

      // Verify the manual user prompt was reconciled cleanly (not dropped by PreInvocation).
      const finalDetail = await svc.api.open(bot.id)
      expect(
        finalDetail.transcript.items.some((i) => i.kind === 'user' && i.text.includes('Manual check during MCP wait')),
      ).toBe(true)
    }

    // 7b. Unsubmitted manual draft during MCP wait cancels MCP waiter, never writes automated prompt
    // even when tools/list later arrives, and releases cleanly on abort() without wedging.
    {
      const f = await createControlledSessionFixture({
        emitReadyOnSpawn: true,
        timings: { readinessTimeoutMs: 2_000, mcpReadinessTimeoutMs: 5_000, promptAcceptanceTimeoutMs: 2_000 },
      })
      const p1 = f.handle.prompt('Automated Turn 1 interrupted by draft')
      await vi.waitFor(() => expect(f.diagnostics.some((d) => d.type === 'readiness_resolved')).toBe(true))
      const cfg = await readBotMcpConfig(f.homeDir)

      f.handle.writeTerminal('unsubmitted draft')
      await p1
      expect(f.spawned[0].promptWrites).toHaveLength(0)
      expect(f.handle.isStreaming).toBe(false)
      expect(f.handle.manualControlActive).toBe(true)
      expect(f.handle.cliSessionStatus).toBe('manual')
      expect(f.handle.lastAbortWasManualTerminalCancel).toBe(true)

      // Even after MCP tools/list completes, zero automated prompt bytes may be written onto the draft!
      expect((await postMcpRpc(cfg.url, cfg.token, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(200)
      await new Promise((r) => setTimeout(r, 60))
      expect(f.spawned[0].promptWrites).toHaveLength(0)

      // Calling abort() clears the draft and releases manualControlActive cleanly so next prompt works.
      await f.handle.abort()
      expect(f.handle.manualControlActive).toBe(false)
      expect(f.handle.cliSessionStatus).toBe('idle')
      expect(f.spawned[0].writes).toContain('\x1b')

      const p2 = f.handle.prompt('Clean next prompt after abort')
      await vi.waitFor(() => expect(f.spawned[0].promptWrites).toHaveLength(1), { timeout: 2_000 })
      await f.spawned[0].appendHook({
        hookEventName: 'Stop',
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        lastAssistantMessage: 'Clean reply.',
      })
      await p2
    }

    // 7c. Standalone Esc during MCP wait cancels immediately with zero automated prompt bytes and idle state.
    {
      const f = await createControlledSessionFixture({
        emitReadyOnSpawn: true,
        timings: { readinessTimeoutMs: 2_000, mcpReadinessTimeoutMs: 10_000, promptAcceptanceTimeoutMs: 2_000 },
      })
      const started = Date.now()
      const p = f.handle.prompt('Cancelled by Esc during MCP wait')
      await vi.waitFor(() => expect(f.diagnostics.some((d) => d.type === 'readiness_resolved')).toBe(true))

      f.handle.writeTerminal('\x1b')
      await p
      expect(Date.now() - started).toBeLessThan(1_500)
      expect(f.spawned[0].promptWrites).toHaveLength(0)
      expect(f.handle.isStreaming).toBe(false)
      expect(f.handle.manualControlActive).toBe(false)
      expect(f.handle.cliSessionStatus).toBe('idle')
      expect(f.handle.lastAbortWasManualTerminalCancel).toBe(true)
    }

    // 7d. Same-tick unsubmitted manual draft followed immediately by abort() during MCP wait never wedges manualControlActive.
    {
      const f = await createControlledSessionFixture({
        emitReadyOnSpawn: true,
        timings: { readinessTimeoutMs: 2_000, mcpReadinessTimeoutMs: 10_000, promptAcceptanceTimeoutMs: 2_000 },
      })
      const started = Date.now()
      const p = f.handle.prompt('Same-tick draft then abort during MCP wait')
      await vi.waitFor(() => expect(f.diagnostics.some((d) => d.type === 'readiness_resolved')).toBe(true))

      f.handle.writeTerminal('partial draft')
      await f.handle.abort()
      await p
      expect(Date.now() - started).toBeLessThan(1_500)
      expect(f.spawned[0].promptWrites).toHaveLength(0)
      expect(f.handle.isStreaming).toBe(false)
      expect(f.handle.manualControlActive).toBe(false)
      expect(f.handle.cliSessionStatus).toBe('idle')
    }
  })

  it('8. revokes rotated MCP binding exactly once and leaks zero watchers on pre-spawn abort before createPty or dispose during prepareWorkspaceMcp (Review finding #2)', async () => {
    // 8a. Abort during loadPersistedSyncState (after ensureMcpAndHooksWired, before createPty):
    // revokes the newly rotated binding exactly once, never spawns PTY, and allows a clean subsequent launch.
    {
      const homeDir = await makeTempDir('opengit-cli-mcp-239-prespawn-abort-')
      const agentsDir = path.join(homeDir, '.agents')
      await fs.mkdir(agentsDir, { recursive: true })
      await fs.writeFile(
        path.join(agentsDir, 'cli-sync-state.json'),
        JSON.stringify({ conversationId: 'conv-prespawn-239', transcriptPath: null, byteOffset: 0, lineCount: 0 }),
        'utf8',
      )

      const baseBridge = createBotMcpBridgeServer()
      closeables.push(() => baseBridge.close())
      const trackedBindings: Array<{ sessionId: string; revokeCount: number }> = []
      const spyBridge: typeof baseBridge = {
        ...baseBridge,
        async registerSession(opts) {
          const binding = await baseBridge.registerSession(opts)
          const tracker = { sessionId: binding.sessionId, revokeCount: 0 }
          trackedBindings.push(tracker)
          return {
            ...binding,
            revoke() {
              tracker.revokeCount += 1
              binding.revoke()
            },
          }
        },
      }

      let pauseFirstSyncRead = true
      const syncGate = { release: () => {} }
      let syncReadStartedResolve: (() => void) | null = null
      const syncReadStarted = new Promise<void>((r) => {
        syncReadStartedResolve = r
      })
      const origReadFile = fs.readFile.bind(fs)
      const readSpy = vi.spyOn(fs, 'readFile').mockImplementation((async (...args: Parameters<typeof fs.readFile>) => {
        if (pauseFirstSyncRead && String(args[0]).endsWith('cli-sync-state.json')) {
          pauseFirstSyncRead = false
          syncReadStartedResolve?.()
          await new Promise<void>((r) => {
            syncGate.release = r
          })
        }
        return origReadFile(...args)
      }) as typeof fs.readFile)

      let createPtyCalls = 0
      const promptWrites: string[] = []
      let activeSpoolPath = ''
      try {
        const handle = await createCliBotSessionHandle({
          botId: 'bot-239-prespawn-abort',
          getBotName: () => 'Prespawn Abort Bot',
          homeDir,
          harnessId: 'antigravity',
          adapter: createAntigravityCliBotAdapter({ antigravityBin: process.execPath }),
          mcpBridge: spyBridge,
          registry: new BotToolRegistry(),
          getProfileIdentity: () => defaultBotProfileIdentity(),
          initialModel: null,
          initialReasoningEffort: null,
          initialConversationId: 'conv-prespawn-239',
          timings: { readinessTimeoutMs: 2_000, mcpReadinessTimeoutMs: 5_000, promptAcceptanceTimeoutMs: 2_000 },
          createPty: (launchOpts) => {
            createPtyCalls += 1
            activeSpoolPath = launchOpts.env?.OPENGIT_CLI_BOT_SPOOL ?? ''
            let live = true
            const dataCbs = new Set<(d: string, s: number) => void>()
            const exitCbs = new Set<(i: SessionExitInfo) => void>()
            setTimeout(() => {
              for (const cb of dataCbs) cb('Antigravity ready\r\n❯ ', 1)
            }, 10)
            return {
              pid: 81_000 + createPtyCalls,
              cols: 120,
              rows: 36,
              isLive: () => live,
              write: () => {},
              writePrompt: async (text: string) => {
                promptWrites.push(text)
                return true
              },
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
        closeables.push(() => handle.dispose())

        const p1 = handle.prompt('Aborted before createPty')
        await syncReadStarted
        expect(trackedBindings).toHaveLength(1)
        expect(baseBridge.hasActiveSession(trackedBindings[0].sessionId)).toBe(true)

        const abortPromise = handle.abort()
        syncGate.release()
        await Promise.all([abortPromise, p1])

        expect(createPtyCalls).toBe(0)
        expect(trackedBindings[0].revokeCount).toBe(1)
        expect(baseBridge.hasActiveSession(trackedBindings[0].sessionId)).toBe(false)
        expect(handle.isStreaming).toBe(false)

        // Subsequent launch rotates to a fresh binding and succeeds cleanly!
        const p2 = handle.prompt('Clean second launch')
        await vi.waitFor(() => expect(createPtyCalls).toBe(1), { timeout: 2_000 })
        expect(trackedBindings).toHaveLength(2)
        expect(trackedBindings[1].sessionId).not.toBe(trackedBindings[0].sessionId)
        expect(baseBridge.hasActiveSession(trackedBindings[1].sessionId)).toBe(true)

        const cfg2 = await readBotMcpConfig(homeDir)
        expect(cfg2.sessionId).toBe(trackedBindings[1].sessionId)
        expect((await postMcpRpc(cfg2.url, cfg2.token, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(200)
        await vi.waitFor(() => expect(promptWrites).toHaveLength(1), { timeout: 2_000 })
        await fs.appendFile(
          activeSpoolPath,
          `${JSON.stringify({
            hookEventName: 'Stop',
            conversationId: 'conv-prespawn-239',
            terminationReason: 'NO_TOOL_CALL',
            fullyIdle: true,
            lastAssistantMessage: 'Recovered after pre-spawn abort.',
          })}\n`,
          'utf8',
        )
        await p2
      } finally {
        readSpy.mockRestore()
      }
    }

    // 8b. Dispose during prepareWorkspaceMcp: revokes rotated binding exactly once,
    // never starts a spool watcher, and never calls createPty.
    {
      const homeDir = await makeTempDir('opengit-cli-mcp-239-prep-dispose-')
      const baseBridge = createBotMcpBridgeServer()
      closeables.push(() => baseBridge.close())
      const trackedBindings: Array<{ sessionId: string; revokeCount: number }> = []
      const spyBridge: typeof baseBridge = {
        ...baseBridge,
        async registerSession(opts) {
          const binding = await baseBridge.registerSession(opts)
          const tracker = { sessionId: binding.sessionId, revokeCount: 0 }
          trackedBindings.push(tracker)
          return {
            ...binding,
            revoke() {
              tracker.revokeCount += 1
              binding.revoke()
            },
          }
        },
      }

      const baseAdapter = createAntigravityCliBotAdapter({ antigravityBin: process.execPath })
      let prepEnteredResolve: (() => void) | null = null
      const prepEntered = new Promise<void>((r) => {
        prepEnteredResolve = r
      })
      const prepGate = { release: () => {} }
      let preparedSpoolPath = ''
      const wrappedAdapter: typeof baseAdapter = {
        ...baseAdapter,
        async prepareWorkspaceMcp(prepOpts) {
          const res = await baseAdapter.prepareWorkspaceMcp(prepOpts)
          preparedSpoolPath = res.spoolPath
          prepEnteredResolve?.()
          await new Promise<void>((r) => {
            prepGate.release = r
          })
          return res
        },
      }

      let createPtyCalls = 0
      const diagnostics: CliBotLifecycleDiagnosticEvent[] = []
      const handle = await createCliBotSessionHandle({
        botId: 'bot-239-prep-dispose',
        getBotName: () => 'Prep Dispose Bot',
        homeDir,
        harnessId: 'antigravity',
        adapter: wrappedAdapter,
        mcpBridge: spyBridge,
        registry: new BotToolRegistry(),
        getProfileIdentity: () => defaultBotProfileIdentity(),
        initialModel: null,
        initialReasoningEffort: null,
        initialConversationId: null,
        onLifecycleDiagnostic: (ev) => diagnostics.push(ev),
        timings: { readinessTimeoutMs: 2_000, mcpReadinessTimeoutMs: 5_000, promptAcceptanceTimeoutMs: 2_000 },
        createPty: () => {
          createPtyCalls += 1
          throw new Error('createPty must not be called after dispose during prepareWorkspaceMcp')
        },
      })
      closeables.push(() => handle.dispose())

      const p = handle.prompt('Disposed during prepareWorkspaceMcp')
      await prepEntered
      expect(trackedBindings).toHaveLength(1)
      expect(baseBridge.hasActiveSession(trackedBindings[0].sessionId)).toBe(true)

      handle.dispose()
      expect(trackedBindings[0].revokeCount).toBe(1)
      expect(baseBridge.hasActiveSession(trackedBindings[0].sessionId)).toBe(false)

      prepGate.release()
      await p

      expect(createPtyCalls).toBe(0)
      // Must remain revoked exactly once (no double revoke after prepareWorkspaceMcp resolves).
      expect(trackedBindings[0].revokeCount).toBe(1)
      expect(baseBridge.hasActiveSession(trackedBindings[0].sessionId)).toBe(false)

      // Appending to the spool file after dispose triggers zero readiness/hook diagnostics (no leaked watcher).
      const diagCountBefore = diagnostics.length
      if (preparedSpoolPath && existsSync(path.dirname(preparedSpoolPath))) {
        await fs.appendFile(
          preparedSpoolPath,
          `${JSON.stringify({ hookEventName: 'SessionStart', conversationId: 'leaked-conv' })}\n`,
          'utf8',
        )
      }
      await new Promise((r) => setTimeout(r, 80))
      expect(diagnostics).toHaveLength(diagCountBefore)
    }
  })
})
