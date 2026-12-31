/**
 * End-to-end tests for Issue #187: Unified per-bot Tasks view, waiting
 * indicators, bot tools (`list_tasks`, `get_task`, `cancel_task`), and
 * precision-scoped cancellation across Desktop Electron and Remote Web.
 */
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import { chromium, type Browser } from 'playwright-core'
import { afterEach, describe, expect, test } from 'vitest'
import type { AgentModelInfo } from '../src/shared/agentChat'
import type { AgentChatSessionEvent, AgentChatSessionHandle, AiBackend } from '../src/main/aiBackend'
import { createBotsApi } from '../src/main/bots'
import { createBotTasksService } from '../src/main/botTasks'
import { BOT_COMMAND_JOB_KIND } from '../src/main/botBackgroundJobs'
import { createCliAgentWatchService } from '../src/main/cliAgentWatches'
import { createSharedOpengitDb } from '../src/main/db/opengitDb'
import { createEventBus } from '../src/main/events'
import { createJobsService } from '../src/main/jobs'
import { createQueuesService } from '../src/main/queues'
import { createRemoteWebServer } from '../src/main/remoteWebServer'
import { BotToolRegistry } from '../src/main/botToolRegistry'
import { createWorkflowsService } from '../src/main/workflows'
import type { CliAgentRecord } from '../src/shared/cliAgents'
import type { CliAgentRuntimeSnapshot } from '../src/main/cliAgentRuntime'
import { cleanupFixtures, createFixture } from './fixture'
import { AI_KEY, buildDir, configureAi, launchApp, openBotsWindow, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
let browser: Browser | null = null
const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  await browser?.close()
  browser = null
  await app?.close()
  app = null
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
  await cleanupFixtures()
})

interface RecordedAiRequest {
  system: string
  lastUser: string
  lastIsToolResult: boolean
  toolMessages: Array<{ toolCallId: string; text: string }>
}

type StandInReply =
  | { type: 'text'; text: string }
  | { type: 'tool_call'; id: string; name: string; args: Record<string, unknown> }

function extractText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        typeof part === 'string'
          ? part
          : typeof (part as { text?: unknown })?.text === 'string'
            ? (part as { text: string }).text
            : '',
      )
      .join('')
  }
  return ''
}

async function startToolCallingAi(
  onRequest: (req: RecordedAiRequest) => StandInReply | Promise<StandInReply>,
) {
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += String(chunk)
    })
    req.on('end', () => {
      void (async () => {
        if (req.method === 'GET' && req.url?.endsWith('/models')) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ object: 'list', data: [{ id: 'stand-in', object: 'model' }] }))
          return
        }
        const parsed = JSON.parse(raw) as {
          stream?: boolean
          messages?: Array<{ role?: string; content?: unknown; tool_call_id?: string }>
        }
        const messages = (parsed.messages ?? []).map((m) => ({
          role: m.role ?? '',
          text: extractText(m.content),
          ...(m.tool_call_id ? { toolCallId: m.tool_call_id } : {}),
        }))
        const system = messages
          .filter((m) => m.role === 'system' || m.role === 'developer')
          .map((m) => m.text)
          .join('\n')
        const lastUser = messages.filter((m) => m.role === 'user').at(-1)?.text ?? ''
        const lastIsToolResult = messages.at(-1)?.role === 'tool'
        const toolMessages = messages
          .filter((m) => m.role === 'tool')
          .map((m) => ({ toolCallId: m.toolCallId ?? '', text: m.text }))

        const reply = await onRequest({ system, lastUser, lastIsToolResult, toolMessages })
        if (parsed.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          if (reply.type === 'tool_call') {
            res.end(
              [
                `data: ${JSON.stringify({
                  choices: [
                    {
                      index: 0,
                      delta: {
                        role: 'assistant',
                        tool_calls: [
                          {
                            index: 0,
                            id: reply.id,
                            type: 'function',
                            function: { name: reply.name, arguments: JSON.stringify(reply.args) },
                          },
                        ],
                      },
                      finish_reason: null,
                    },
                  ],
                })}\n\n`,
                `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`,
                'data: [DONE]\n\n',
              ].join(''),
            )
          } else {
            res.end(
              [
                `data: ${JSON.stringify({
                  choices: [{ index: 0, delta: { role: 'assistant', content: reply.text }, finish_reason: null }],
                })}\n\n`,
                `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
                'data: [DONE]\n\n',
              ].join(''),
            )
          }
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            id: 'stand-in',
            choices: [
              {
                message: { role: 'assistant', content: reply.type === 'text' ? reply.text : '' },
                finish_reason: 'stop',
              },
            ],
          }),
        )
      })()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

const TEST_MODEL: AgentModelInfo = {
  provider: 'standin',
  providerName: 'Stand-in',
  id: 'stand-in',
  name: 'Stand-in Model',
  images: true,
}

describe('Unified per-bot Tasks view, indicators, tools, and cancellation (#187 E2E)', () => {
  test('Desktop Electron: direct/channel wait lifecycle, waiting indicators, sub-bot Tasks view, tool inspection, cancellation, and restart recovery', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# bot tasks e2e\n')
      f.commit('Initial', '2026-12-28T10:00:00Z')
    })
    const repoPath = fixture.dir
    let workerBotId = ''
    let releaseDirectWorker!: () => void
    const directWorkerGate = new Promise<void>((r) => {
      releaseDirectWorker = r
    })
    let directWorkerEnteredResolve!: () => void
    const directWorkerEntered = new Promise<void>((r) => {
      directWorkerEnteredResolve = r
    })

    let releaseChannelWorker!: () => void
    const channelWorkerGate = new Promise<void>((r) => {
      releaseChannelWorker = r
    })
    let channelWorkerEnteredResolve!: () => void
    const channelWorkerEntered = new Promise<void>((r) => {
      channelWorkerEnteredResolve = r
    })

    let listTasksToolOutput = ''
    let seq = 0

    const ai = await startToolCallingAi(async ({ system, lastUser, lastIsToolResult, toolMessages }) => {
      const isLead = system.includes('You are "Lead Bot"')
      const isWorker = system.includes('You are "Worker Sub"')

      if (isLead) {
        if (lastUser.includes('DELEGATE_DIRECT') && !lastIsToolResult) {
          return {
            type: 'tool_call',
            id: `tc-${++seq}`,
            name: 'message_bot',
            args: { botId: workerBotId, text: 'HOLD_DIRECT_TASK: audit module' },
          }
        }
        if (lastUser.includes('CHECK_TASKS_TOOL') && !lastIsToolResult) {
          return {
            type: 'tool_call',
            id: `tc-${++seq}`,
            name: 'list_tasks',
            args: { activeOnly: true },
          }
        }
        if (lastUser.includes('CHECK_TASKS_TOOL') && lastIsToolResult) {
          listTasksToolOutput = toolMessages.at(-1)?.text ?? ''
          return { type: 'text', text: 'Checked tasks.' }
        }
        if (lastUser.includes('DELEGATE_CHANNEL') && !lastIsToolResult) {
          return {
            type: 'tool_call',
            id: `tc-${++seq}`,
            name: 'post_team_message',
            args: { text: '@"Worker Sub" HOLD_CHANNEL_TASK: run checks' },
          }
        }
        return { type: 'text', text: 'Lead acknowledged.' }
      }

      if (isWorker) {
        if (lastUser.includes('HOLD_DIRECT_TASK') && !lastIsToolResult) {
          directWorkerEnteredResolve()
          await directWorkerGate
          return {
            type: 'tool_call',
            id: `tc-${++seq}`,
            name: 'respond_to_message',
            args: { text: 'Direct audit complete.' },
          }
        }
        if (lastUser.includes('HOLD_CHANNEL_TASK') && !lastIsToolResult) {
          channelWorkerEnteredResolve()
          await channelWorkerGate
          return {
            type: 'tool_call',
            id: `tc-${++seq}`,
            name: 'respond_to_team_message',
            args: { noResponse: true },
          }
        }
        if (lastUser.includes('START_BG_JOB') && !lastIsToolResult) {
          return {
            type: 'tool_call',
            id: `tc-${++seq}`,
            name: 'run_in_background',
            args: { command: 'sleep 30' },
          }
        }
        return { type: 'text', text: 'Worker done.' }
      }

      return { type: 'text', text: 'OK' }
    })
    cleanups.push(() => ai.close())

    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-tasks-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    app = await launchApp({ openPath: repoPath, userDataDir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, ai.url, 'stand-in', 'openai', AI_KEY)

    // Create Lead Bot + direct sub-bot Worker Sub via IPC
    const { leadId, subId } = await page.evaluate(async () => {
      const lead = (await window.opengit.invoke('bots.create', [{ name: 'Lead Bot', about: 'Coordinates tasks' }])) as { ok: boolean; value: { id: string } }
      const sub = (await window.opengit.invoke('bots.create', [{ name: 'Worker Sub', about: 'Executes work', parentBotId: lead.value.id }])) as { ok: boolean; value: { id: string } }
      return { leadId: lead.value.id, subId: sub.value.id }
    })
    workerBotId = subId

    // Open Bots window
    const botsPage = await openBotsWindow(app)
    const leadRow = botsPage.locator(`[data-testid="bot-row"][data-bot-id="${leadId}"]`)
    await leadRow.waitFor({ state: 'visible' })

    // 1. Trigger direct wait: Lead Bot messages Worker Sub and finishes its own turn while Worker Sub is held!
    await page.evaluate(
      async ({ id }) => {
        await window.opengit.invoke('bots.prompt', [id, 'DELEGATE_DIRECT'])
      },
      { id: leadId },
    )
    await directWorkerEntered

    // Lead Bot is now IDLE with an active direct_wait -> waiting indicator badge must appear on Lead Bot's list row!
    const waitingBadge = leadRow.getByTestId('bot-active-tasks-badge')
    await waitingBadge.waitFor({ state: 'visible', timeout: 10_000 })
    await expect.poll(async () => await waitingBadge.getAttribute('data-active-tasks')).toBe('1')
    const badgeTitle = (await waitingBadge.getAttribute('title')) ?? ''
    expect(badgeTitle).toContain('Waiting on 1 active task')
    expect(badgeTitle).toContain('Worker Sub')

    // Open Lead Bot -> open Tasks sub-view -> verify direct_wait row is visible!
    await leadRow.click()
    await botsPage.getByTestId('bot-tasks-toggle').click()
    const tasksView = botsPage.getByTestId('bot-tasks-view')
    await tasksView.waitFor({ state: 'visible' })

    const directRow = tasksView.locator('[data-testid="bot-task-row"][data-task-kind="direct_wait"]')
    await directRow.waitFor({ state: 'visible' })
    await expect.poll(async () => await directRow.getAttribute('data-task-status')).toMatch(/running|waiting/)
    expect(await directRow.getByTestId('bot-task-target').textContent()).toContain('Worker Sub')
    expect(await directRow.getByTestId('bot-task-cancel-btn').isVisible()).toBe(true)

    // Verify list_tasks tool returns the active wait task
    await page.evaluate(
      async ({ id }) => {
        await window.opengit.invoke('bots.prompt', [id, 'CHECK_TASKS_TOOL'])
      },
      { id: leadId },
    )
    await expect.poll(() => listTasksToolOutput).toContain('Direct wait')
    expect(listTasksToolOutput).toContain('Worker Sub')

    // Release Worker Sub to reply -> direct_wait completes live and moves to Recent section with outcome 'replied'
    releaseDirectWorker()
    await expect.poll(async () => await directRow.getAttribute('data-task-status'), { timeout: 10_000 }).toBe('completed')
    expect(await directRow.getByTestId('bot-task-cancel-btn').count()).toBe(0)
    expect(await directRow.getByTestId('bot-task-outcome').textContent()).toContain('replied')

    // 2. Channel mention wait + Cancel with confirmation dialog
    await page.evaluate(
      async ({ id }) => {
        await window.opengit.invoke('bots.prompt', [id, 'DELEGATE_CHANNEL'])
      },
      { id: leadId },
    )
    await channelWorkerEntered

    const channelRow = tasksView.locator('[data-testid="bot-task-row"][data-task-kind="team_wait"]')
    await channelRow.waitFor({ state: 'visible', timeout: 10_000 })
    await channelRow.getByTestId('bot-task-cancel-btn').click()

    // Confirmation dialog explains team wait cancellation and precision scoping
    const confirmDialog = botsPage.locator('[role="dialog"]')
    await confirmDialog.waitFor({ state: 'visible' })
    const dialogText = (await confirmDialog.textContent()) ?? ''
    expect(dialogText).toContain('Cancel team wait')
    expect(dialogText).toContain('Unrelated turns')
    await confirmDialog.getByRole('button', { name: 'Cancel task' }).click()

    await expect.poll(async () => await channelRow.getAttribute('data-task-status'), { timeout: 10_000 }).toBe('cancelled')
    releaseChannelWorker()

    // 3. Sub-bot detail Tasks view (#185) + background job + Members roster waiting indicator
    await botsPage.getByTestId('bot-tasks-back').click()
    await botsPage.getByTestId('bot-members-toggle').click()
    await botsPage.getByTestId('bot-members-view').waitFor()
    const subParticipant = botsPage.locator(`[data-testid="bot-team-participant"][data-bot-id="${subId}"]`)
    await subParticipant.waitFor({ state: 'visible' })

    // Start a slow background command job on Worker Sub
    await page.evaluate(
      async ({ id }) => {
        await window.opengit.invoke('bots.prompt', [id, 'START_BG_JOB'])
      },
      { id: subId },
    )

    // Team roster shows active-tasks indicator on Worker Sub!
    await subParticipant.getByTestId('team-participant-active-tasks').waitFor({ state: 'visible', timeout: 10_000 })

    // Open Worker Sub detail view (#185) -> open Tasks sub-view -> cancel background job!
    await subParticipant.getByTestId('team-member-open').click()
    await botsPage.getByTestId('bot-subbot-banner').waitFor({ state: 'visible' })
    await botsPage.getByTestId('bot-tasks-toggle').click()

    const subTasksView = botsPage.getByTestId('bot-tasks-view')
    const bgJobRow = subTasksView.locator('[data-testid="bot-task-row"][data-task-kind="background_job"]')
    await bgJobRow.waitFor({ state: 'visible', timeout: 10_000 })
    // Never leaks raw command line "sleep 30" in task title!
    expect(await bgJobRow.getByTestId('bot-task-title').textContent()).toBe('Background command')

    await bgJobRow.getByTestId('bot-task-cancel-btn').click()
    const jobConfirm = botsPage.locator('[role="dialog"]')
    await jobConfirm.waitFor({ state: 'visible' })
    await jobConfirm.getByRole('button', { name: 'Cancel job' }).click()
    await expect.poll(async () => await bgJobRow.getAttribute('data-task-status'), { timeout: 10_000 }).toBe('cancelled')

    // 4. Restart recovery: close and relaunch Electron on the same profile userData -> terminal history persists cleanly!
    await app.close()
    app = null
    app = await launchApp({ openPath: repoPath, userDataDir })
    const page2 = app.page
    await page2.getByTestId('repo-view').waitFor()
    const botsPage2 = await openBotsWindow(app)
    await botsPage2.locator(`[data-testid="bot-row"][data-bot-id="${leadId}"]`).click()
    await botsPage2.getByTestId('bot-tasks-toggle').click()
    const restartedView = botsPage2.getByTestId('bot-tasks-view')
    await restartedView.locator('[data-testid="bot-task-row"][data-task-kind="direct_wait"]').waitFor({ state: 'visible' })
    expect(
      await restartedView.locator('[data-testid="bot-task-row"][data-task-kind="direct_wait"]').getAttribute('data-task-status'),
    ).toBe('completed')
    expect(
      await restartedView.locator('[data-testid="bot-task-row"][data-task-kind="team_wait"]').getAttribute('data-task-status'),
    ).toBe('cancelled')
  }, 90_000)

  test('Remote Web Playwright E2E (desktop & mobile, zero CSP violations): all 5 task kinds, waiting indicators, sub-bot Tasks, and live SSE cancel', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-rw-tasks-e2e-'))
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))

    const fakeBackend: AiBackend = {
      async listCatalogProviders() { return [] },
      async listAvailableModels() { return [TEST_MODEL] },
      async listChatModels() { return [TEST_MODEL] },
      async resolveModel() { return TEST_MODEL },
      async complete() { throw new Error('unused') },
      async runReadOnlyTask() { throw new Error('unused') },
      async syncSettings() {},
      shutdown() {},
      async createChatSession(): Promise<AgentChatSessionHandle> {
        const listeners = new Set<(ev: AgentChatSessionEvent) => void>()
        return {
          model: TEST_MODEL,
          isStreaming: false,
          sessionFile: path.join(dir, 'chat.jsonl'),
          reasoningEffort: 'medium',
          subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn) },
          async setModel() { return TEST_MODEL },
          async syncModel() {},
          async prepareAttachments() { return { text: '', images: [], shown: [] } },
          async steer() {},
          async prompt() { for (const l of listeners) l({ type: 'settled', aborted: false }) },
          async abort() {},
          dispose() { listeners.clear() },
        }
      },
    }

    const opengitDb = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite') })
    opengitDb.get()
    const events = createEventBus({ sharedDb: opengitDb })
    const queues = createQueuesService({ sharedDb: opengitDb, manual: true })
    const jobs = createJobsService({ sharedDb: opengitDb, manual: true })
    const catalog = new BotToolRegistry()
    let tasksSvcRef: ReturnType<typeof createBotTasksService> | null = null

    const botsMgr = createBotsApi({
      backend: fakeBackend,
      dataDir: () => dir,
      eventBus: events,
      queues,
      toolCatalog: catalog,
      getTasksService: () => tasksSvcRef,
    })
    await botsMgr.ready

    jobs.register(BOT_COMMAND_JOB_KIND, {
      label: 'Bot background command',
      handler: async () => ({ status: 'exited', exitCode: 0 }),
      describeTarget: () => 'RW Lead · cat /Users/alice/secret.env',
    })

    const cliAgentRec: CliAgentRecord = {
      id: 'rw-cli-1',
      harnessId: 'claude',
      repoPath: '/Users/alice/private-repo',
      worktreePath: '/Users/alice/private-repo.worktrees/feat',
      cwd: '/Users/alice/private-repo.worktrees/feat',
      branch: 'feat',
      task: 'Run migration',
      sessionName: 'Migration Agent',
      harnessSessionId: 's-1',
      status: 'working',
      activity: 'editing',
      exitCode: null,
      exitReason: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      endedAt: null,
      lastSeq: 1,
      messageCount: 1,
      lastMessageAt: null,
      config: null,
    }
    const cliSnap: CliAgentRuntimeSnapshot = {
      record: cliAgentRec,
      live: true,
      status: 'working',
      lifecycle: 'working',
      startupState: 'ready',
      pendingTurn: true,
      activity: 'working',
      liveActivity: 'working',
      liveDetail: null,
      hasSeenHook: true,
      latestTurnCompletedSeq: 0,
      resumable: true,
    }
    const cliWatches = createCliAgentWatchService({
      sharedDb: opengitDb,
      queues,
      cliAgents: {
        cliAgentsApi: {
          get: async (id: string) => (id === 'rw-cli-1' ? cliAgentRec : null),
          list: async () => [cliAgentRec],
          listEvents: async () => [],
          listMessages: async () => [],
          rename: async () => cliAgentRec,
          delete: async () => true,
        } as never,
        isRecordingEnabled: () => false,
        getSyncStateInfo: () => null,
        syncAgentTranscript: async () => {},
      },
      runtime: {
        getSessionSnapshot: async (id) => (id === 'rw-cli-1' ? cliSnap : null),
        onSessionChange: () => () => {},
      },
      getBotContext: (id) => botsMgr.getBotContext(id),
      deliverWake: async () => ({ status: 'delivered' }),
    })

    const workflows = createWorkflowsService({
      sharedDb: opengitDb,
      queues,
      jobs,
      events,
      toolCatalog: catalog,
      resolveBotContext: (id) => botsMgr.getBotContext(id),
    })

    const tasksSvc = createBotTasksService({
      getBotsDb: () => botsMgr.getDb(),
      getLiveTargetState: (id) => botsMgr.getLiveTargetState(id),
      isInboxItemQueued: (id) => botsMgr.isInboxItemQueued(id),
      cancelWaitTarget: (inp) => botsMgr.cancelWaitTarget(inp),
      onBotListIndicatorChanged: () => botsMgr.broadcastList(),
      jobs,
      cliAgentWatches: cliWatches,
      cliAgents: {
        cliAgentsApi: { get: async (id: string) => (id === 'rw-cli-1' ? cliAgentRec : null) } as never,
      },
      cliAgentRuntime: {
        getSessionSnapshot: async (id) => (id === 'rw-cli-1' ? cliSnap : null),
        onSessionChange: () => () => {},
      },
      workflows,
      eventBus: events,
    })
    tasksSvcRef = tasksSvc
    tasksSvc.start()

    const lead = await botsMgr.api.create({ name: 'RW Lead', about: 'Lead bot' })
    const sub = await botsMgr.api.create({ name: 'RW Sub', about: 'Sub bot', parentBotId: lead.id })

    // Seed all 5 task kinds on RW Lead + 1 direct wait on RW Sub!
    const store = botsMgr.getDb()!
    store.createWaitTask({
      id: 'rw-direct-1',
      ownerBotId: lead.id,
      kind: 'direct_wait',
      targetBotId: sub.id,
      targetBotName: sub.name,
      summary: 'Review /Users/alice/secret/file.ts',
      status: 'waiting',
      createdAt: Date.now() - 5_000,
    })
    store.createWaitTask({
      id: 'rw-channel-1',
      ownerBotId: lead.id,
      kind: 'team_wait',
      targetBotId: sub.id,
      targetBotName: sub.name,
      teamId: lead.id,
      teamSeq: 3,
      summary: 'Team deploy check',
      status: 'queued',
      createdAt: Date.now() - 4_000,
    })
    await cliWatches.registerWatch({
      botId: lead.id,
      cliAgentId: 'rw-cli-1',
      until: 'attention',
      timeoutSeconds: 600,
    })
    jobs.enqueue(
      BOT_COMMAND_JOB_KIND,
      { botId: lead.id, command: 'cat /Users/alice/secret.env', cwd: dir },
      { createdBy: { kind: 'bot', botId: lead.id, botName: lead.name } },
    )
    const wf = await workflows.api.create({
      name: 'RW Deploy Pipeline',
      description: 'Deploys build',
      code: 'return { ok: true }',
      permissions: ['opengit-read:*'],
      ownerBotId: lead.id,
      runAsBotId: lead.id,
      enabled: true,
    })
    await workflows.api.run(wf.id, {}, { runAsBotId: lead.id })

    store.createWaitTask({
      id: 'rw-sub-wait-1',
      ownerBotId: sub.id,
      kind: 'direct_wait',
      targetBotId: lead.id,
      targetBotName: lead.name,
      summary: 'Waiting on lead decision',
      status: 'waiting',
      createdAt: Date.now() - 2_000,
    })

    const webDistDir = path.join(buildDir, 'remote-web')
    const remoteServer = createRemoteWebServer({
      dataDir: () => dir,
      bots: botsMgr.api,
      getBotHomeDir: (id) => botsMgr.getBotContext(id)?.homeDir ?? null,
      getWorkflows: () => workflows.api,
      eventBus: events,
      webDistDir,
      allowEphemeralPort: true,
      initialSettings: { enabled: true, port: 0 },
    })
    cleanups.push(async () => {
      await remoteServer.shutdown()
      tasksSvc.shutdown()
      cliWatches.shutdown()
      workflows.shutdown()
      await botsMgr.shutdown()
      jobs.shutdown()
      queues.shutdown()
      events.dispose()
      opengitDb.close()
    })

    const { apiKey } = await remoteServer.api.generateApiKey()
    await remoteServer.start()
    const baseUrl = `http://127.0.0.1:${remoteServer.getStatus().port}`

    browser = await chromium.launch()
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
    const page = await context.newPage()
    const cspViolations: string[] = []
    await page.addInitScript(() => {
      window.addEventListener('securitypolicyviolation', (e) => {
        ;(window as unknown as { __csp?: string[] }).__csp = [
          ...((window as unknown as { __csp?: string[] }).__csp ?? []),
          `${e.violatedDirective}: ${e.blockedURI}`,
        ]
      })
    })
    page.on('console', (msg) => {
      if (msg.type() === 'error' && msg.text().toLowerCase().includes('content security policy')) {
        cspViolations.push(msg.text())
      }
    })

    await page.goto(baseUrl)
    await page.getByTestId('remote-login-key').fill(apiKey)
    await page.getByTestId('remote-login-submit').click()

    // 1. Top-level bot list shows waiting indicator badge for idle bot with 5 active tasks!
    const leadRow = page.locator(`[data-testid="bot-row"][data-bot-id="${lead.id}"]`)
    await leadRow.waitFor({ state: 'visible' })
    const leadBadge = leadRow.getByTestId('bot-active-tasks-badge')
    await leadBadge.waitFor({ state: 'visible' })
    expect(await leadBadge.getAttribute('data-active-tasks')).toBe('5')
    expect(await leadBadge.getAttribute('data-idle-waiting')).toBe('true')

    // 2. Open RW Lead -> Tasks sub-view -> verify all 5 task kinds render with zero path leakage!
    await leadRow.locator('.rw-bot-row__btn').click()
    await page.getByTestId('bot-tasks-toggle').click()
    const rwTasksView = page.getByTestId('bot-tasks-view')
    await rwTasksView.waitFor({ state: 'visible' })
    await expect.poll(() => rwTasksView.getByTestId('bot-task-row').count()).toBe(5)
    const viewText = (await rwTasksView.textContent()) ?? ''
    expect(viewText).not.toContain('/Users/alice')
    expect(viewText).not.toContain('secret.env')
    expect(viewText).toContain('Migration Agent')
    expect(viewText).toContain('RW Deploy Pipeline')

    // 3. Cancel CLI watch via confirmation dialog -> verifies watch-only copy and live SSE transition!
    const watchRow = rwTasksView.locator('[data-testid="bot-task-row"][data-task-kind="cli_watch"]')
    await watchRow.getByTestId('bot-task-cancel-btn').click()
    const confirmModal = page.locator('[role="dialog"]')
    await confirmModal.waitFor({ state: 'visible' })
    expect(await confirmModal.textContent()).toContain('keeps running')
    await confirmModal.getByRole('button', { name: 'Cancel watch' }).click()
    await expect.poll(async () => await watchRow.getAttribute('data-task-status'), { timeout: 10_000 }).toBe('cancelled')

    // 4. Open Members -> verify RW Sub waiting indicator in roster -> open RW Sub -> open sub-bot Tasks -> cancel!
    await page.getByTestId('bot-tasks-back').click()
    await page.getByTestId('bot-members-toggle').click()
    await page.getByTestId('bot-members-view').waitFor()
    const subRosterRow = page.locator(`[data-testid="bot-team-participant"][data-bot-id="${sub.id}"]`)
    await subRosterRow.waitFor({ state: 'visible' })
    await subRosterRow.getByTestId('team-participant-active-tasks').waitFor({ state: 'visible' })

    await subRosterRow.getByTestId('team-member-open').click()
    await page.getByTestId('bot-subbot-banner').waitFor({ state: 'visible' })
    await page.getByTestId('bot-tasks-toggle').click()
    const subTaskRow = page.getByTestId('bot-tasks-view').locator('[data-testid="bot-task-row"][data-task-kind="direct_wait"]')
    await subTaskRow.waitFor({ state: 'visible' })
    await subTaskRow.getByTestId('bot-task-cancel-btn').click()
    const subConfirm = page.locator('[role="dialog"]')
    await subConfirm.waitFor({ state: 'visible' })
    await subConfirm.getByRole('button', { name: 'Cancel task' }).click()
    await expect.poll(async () => await subTaskRow.getAttribute('data-task-status'), { timeout: 10_000 }).toBe('cancelled')

    // 5. Mobile 390x844 layout check: zero horizontal overflow and zero CSP violations!
    await page.setViewportSize({ width: 390, height: 844 })
    const overflowPx = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
    expect(overflowPx).toBeLessThanOrEqual(1)
    const winCsp = await page.evaluate(() => (window as unknown as { __csp?: string[] }).__csp ?? [])
    expect([...cspViolations, ...winCsp]).toEqual([])
  }, 60_000)
})
