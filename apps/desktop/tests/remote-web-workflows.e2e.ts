import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser } from 'playwright-core'
import { afterEach, describe, expect, test } from 'vitest'
import { openOpengitDb } from '../src/main/db/opengitDb'
import { createEventBus } from '../src/main/events'
import { createJobsService } from '../src/main/jobs'
import { createQueuesService } from '../src/main/queues'
import { createRemoteWebServer, type CreateRemoteWebServerOptions } from '../src/main/remoteWebServer'
import { createAssignIssueToAgentSeed } from '../src/main/systemWorkflows'
import { BotToolRegistry } from '../src/main/botToolRegistry'
import { createWorkflowsService } from '../src/main/workflows'
import type { AgentModelInfo, AgentTranscript } from '../src/shared/agentChat'
import type { BotDetail, BotSummary } from '../src/shared/bots'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const buildDir = path.resolve(__dirname, '../out')

const cleanups: Array<() => Promise<void>> = []
let browser: Browser | null = null

afterEach(async () => {
  await browser?.close()
  browser = null
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup().catch(() => undefined)
  }
})

const MODEL: AgentModelInfo = {
  provider: 'openai',
  id: 'gpt-4o',
  name: 'GPT-4o',
  reasoning: false,
  images: false,
}

async function setupRemoteWebWorkflowsHarness() {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-rw-workflows-e2e-'))
  cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))

  const opsHome = path.join(dataDir, 'bots', 'ops')
  const otherHome = path.join(dataDir, 'bots', 'other')
  await fs.mkdir(opsHome, { recursive: true })
  await fs.mkdir(otherHome, { recursive: true })

  const dbHandle = openOpengitDb(path.join(dataDir, 'opengit.sqlite'))
  cleanups.push(async () => dbHandle.close())

  const eventBus = createEventBus({ db: dbHandle.rawDb })
  eventBus.start()
  cleanups.push(async () => eventBus.dispose())

  const queues = createQueuesService({ db: dbHandle.rawDb, eventBus, recordDeadLetterErrors: false })
  cleanups.push(async () => queues.shutdown())

  const jobs = createJobsService({ db: dbHandle.rawDb, eventBus, recordFailureErrors: false })
  cleanups.push(async () => jobs.shutdown())

  const catalog = new BotToolRegistry()
  const workflows = createWorkflowsService({
    db: dbHandle.rawDb,
    queues,
    jobs,
    events: eventBus,
    toolCatalog: catalog,
    resolveBotContext: (botId) =>
      botId === 'ops'
        ? { botId: 'ops', botName: 'Ops Bot', homeDir: opsHome }
        : botId === 'other'
          ? { botId: 'other', botName: 'Other Bot', homeDir: otherHome }
          : null,
    systemWorkflows: [createAssignIssueToAgentSeed()],
    onChanged: (payload) => eventBus.publish('workflows.changed', payload),
  })
  cleanups.push(async () => workflows.shutdown())

  workflows.register()
  queues.start()
  jobs.start()
  workflows.start()

  // Seed:
  // - 1 enabled workflow owned by ops (with bound action & completed run)
  // - 1 draft workflow owned by ops
  // - 1 workflow owned by other bot (must NOT leak to ops)
  // - 1 legacy unowned workspace workflow (must NOT appear in Remote Web)
  const opsPrimary = await workflows.api.create({
    name: 'Nightly Release Audit',
    description: 'Verifies release tags and summarizes build status',
    code: "const info = await ctx.step('gather', () => ({ ok: true, checked: 3 }));\nreturn info;",
    permissions: ['opengit-read:*'],
    ownerBotId: 'ops',
    enabled: true,
  })
  await workflows.api.createAction({
    name: 'Audit Issue Release',
    description: 'Runs nightly audit on an issue',
    placement: 'issue.context-menu',
    workflowId: opsPrimary.id,
    enabled: true,
  })
  const initialRun = await workflows.api.run(opsPrimary.id, { tag: 'v2.0.0' })
  // Wait for background run to finish
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const detail = await workflows.api.getRun(initialRun.id)
    if (detail?.run.status === 'succeeded') break
    await new Promise((r) => setTimeout(r, 50))
  }

  await workflows.api.create({
    name: 'Ops Draft Flow',
    description: 'Draft workflow awaiting user enablement',
    code: 'return { draft: true };',
    permissions: ['opengit-read:*'],
    authorKind: 'bot',
    authorBotId: 'ops',
    ownerBotId: 'ops',
  })

  await workflows.api.create({
    name: 'Other Bot Private Flow',
    description: 'Belongs to another bot and must stay isolated',
    code: 'return { private: true };',
    ownerBotId: 'other',
    enabled: true,
  })

  await workflows.api.create({
    name: 'Legacy Workspace Flow',
    description: 'Unowned workspace workflow that should not appear on Remote Web',
    code: 'return { workspace: true };',
    runAsBotId: 'ops',
    enabled: true,
  })

  const makeBotSummary = (id: string, name: string, homeDir: string): BotSummary => ({
    id,
    name,
    parentBotId: null,
    groupId: null,
    about: `${name} assistant`,
    model: { provider: MODEL.provider, id: MODEL.id },
    resolvedModel: MODEL,
    reasoningEffort: 'medium',
    settings: { showThinkingAndTools: false },
    mcpServers: [],
    homeDir,
    piSessionFile: 'chat-history.jsonl',
    greeted: true,
    lastMessage: 'Ready to help.',
    lastMessageAt: Date.now() - 10_000,
    unread: 0,
    pinned: false,
    busy: false,
    compacting: false,
    waitingApproval: false,
    createdAt: Date.now() - 100_000,
    updatedAt: Date.now() - 10_000,
    avatarKind: 'emoji',
    avatarColor: 'blue',
    avatarEmoji: '🤖',
    avatarImageVersion: null,
  })

  const opsSummary = makeBotSummary('ops', 'Ops Bot', opsHome)
  const otherSummary = makeBotSummary('other', 'Other Bot', otherHome)

  const emptyTranscript: AgentTranscript = { busy: false, items: [] }
  const makeDetail = (summary: BotSummary): BotDetail => ({
    bot: summary,
    transcript: emptyTranscript,
    model: MODEL,
    reasoningEffort: 'medium',
    models: [MODEL],
    counts: {
      attachments: 0,
      knowledge: 0,
      pins: 0,
      routines: 0,
      workflows: workflows.countByOwner(summary.id),
    },
  })

  const stubBots: CreateRemoteWebServerOptions['bots'] = {
    list: async () => ({
      bots: [opsSummary, otherSummary],
      groups: [],
      builtinGroupCollapsed: { pinned: false, ungrouped: false },
      models: [MODEL],
      defaultModel: MODEL,
      defaultReasoningEffort: 'medium',
    }),
    create: async () => opsSummary,
    update: async () => opsSummary,
    setAvatarImage: async () => opsSummary,
    removeAvatarImage: async () => opsSummary,
    setPinned: async () => opsSummary,
    createGroup: async () => {
      throw new Error('not used')
    },
    renameGroup: async () => {
      throw new Error('not used')
    },
    deleteGroup: async () => undefined,
    reorderGroups: async () => [],
    setGroupCollapsed: async () => undefined,
    setBotGroup: async () => opsSummary,
    delete: async () => undefined,
    open: async (id) => makeDetail(id === 'other' ? otherSummary : opsSummary),
    listMessagesPage: async () => ({
      items: [],
      page: { hasMore: false, hasNewer: false, oldestMessageId: null, newestMessageId: null, loadedCount: 0 },
    }),
    getMessagesAround: async () => null,
    getToolOutput: async () => null,
    prompt: async () => undefined,
    steerQueued: async () => undefined,
    removeQueued: async () => undefined,
    abort: async () => undefined,
    compact: async () => ({ summary: '', tokensBefore: 0 }),
    attachCliTerminal: async () => {
      throw new Error('not used')
    },
    detachCliTerminal: async () => undefined,
    writeCliTerminal: async () => undefined,
    resizeCliTerminal: async () => undefined,
    newConversation: async (botId: string) => ({ botId, clearedAt: Date.now(), deletedMessages: 0, deletedPins: 0, deletedAttachments: 0, purgedQueued: 0, previousPiSessionFile: null, previousCliSessionId: null }),
    setModel: async (id) => makeDetail(id === 'other' ? otherSummary : opsSummary),
    setReasoningEffort: async (id) => makeDetail(id === 'other' ? otherSummary : opsSummary),
    answer: async () => undefined,
    markRead: async () => undefined,
    listAttachments: async () => ({ attachments: [], totalSizeBytes: 0 }),
    getAttachment: async () => null,
    deleteAttachment: async () => false,
    getAttachmentThumbnail: async () => null,
    saveAttachmentThumbnail: async () => null,
    getAttachmentMediaUrl: async () => null,
    listKnowledge: async () => [],
    saveSkill: async () => {
      throw new Error('not used')
    },
    deleteKnowledge: async () => false,
    listRules: async () => [],
    deleteRule: async () => false,
    listPinnedMessages: async () => [],
    setMessagePinned: async () => [],
    searchMessages: async () => [],
    getTeam: async (teamId) => ({
      teamId,
      leaderBotId: teamId,
      participants: [],
      events: [],
      hasMore: false,
      oldestSeq: null,
      newestSeq: null,
      latestSeq: 0,
      totalEvents: 0,
    }),
    getAiExchange: async () => null,
    listAiExchanges: async () => [],
    listRoutines: async () => [],
    createRoutine: async () => {
      throw new Error('not used')
    },
    updateRoutine: async () => {
      throw new Error('not used')
    },
    setRoutineEnabled: async () => {
      throw new Error('not used')
    },
    deleteRoutine: async () => false,
    runRoutineNow: async () => {
      throw new Error('not used')
    },
    getMetricsDashboard: async () => {
      throw new Error('not used')
    },
    listMetricsTraces: async () => {
      throw new Error('not used')
    },
    getMetricsTraceDetail: async () => null,
    getExchangeCacheDiagnosis: async () => null,
    getToolsMetricsDashboard: async () => {
      throw new Error('not used')
    },
    getSkillsMetricsDashboard: async () => {
      throw new Error('not used')
    },
  }

  const server = createRemoteWebServer({
    dataDir: () => dataDir,
    bots: stubBots,
    getBotHomeDir: (id) => (id === 'ops' ? opsHome : id === 'other' ? otherHome : null),
    workflows: workflows.api,
    eventBus,
    webDistDir: path.join(buildDir, 'remote-web'),
    initialSettings: { enabled: true, port: 0 },
    allowEphemeralPort: true,
  })
  cleanups.push(() => server.close())

  const { apiKey } = await server.api.generateApiKey()
  const status = await server.start()
  return { status, apiKey, workflows, opsPrimary }
}

describe('Remote Web read-only bot Workflows E2E (issue #148)', () => {
  for (const viewport of [
    { label: 'desktop web', width: 1280, height: 800 },
    { label: 'mobile web', width: 390, height: 844 },
  ] as const) {
    test(
      `renders read-only bot-owned workflows list/detail/code/runs with live SSE updates, strict isolation, zero CSP violations, and zero overflow on ${viewport.label}`,
      async () => {
        const { status, apiKey, workflows } = await setupRemoteWebWorkflowsHarness()
        browser = await chromium.launch({ headless: true })
        const context = await browser.newContext({
          viewport: { width: viewport.width, height: viewport.height },
        })
        const page = await context.newPage()

        const cspViolations: string[] = []
        await page.addInitScript(() => {
          ;(window as unknown as { __cspViolations: string[] }).__cspViolations = []
          window.addEventListener('securitypolicyviolation', (e) => {
            ;(window as unknown as { __cspViolations: string[] }).__cspViolations.push(
              `${e.violatedDirective}: ${e.blockedURI || e.sample || 'inline'}`,
            )
          })
        })
        page.on('console', (msg) => {
          if (msg.type() === 'error' && /content security policy/i.test(msg.text())) {
            cspViolations.push(msg.text())
          }
        })

        // Track /workflows network requests to verify lazy-loading (none before opening subview)
        const workflowRequests: string[] = []
        page.on('request', (req) => {
          if (req.url().includes('/workflows')) workflowRequests.push(req.url())
        })

        // 1. Login and open Ops Bot
        await page.goto(status.url!, { waitUntil: 'networkidle' })
        await page.getByTestId('remote-login-key').fill(apiKey)
        await page.getByTestId('remote-login-submit').click()
        await page.locator('[data-testid="bot-row"][data-bot-id="ops"] .rw-bot-row__btn').click()
        await page.getByTestId('bot-chat-title').waitFor()
        if (viewport.width >= 768) {
          await page.getByTestId('bot-workflows-toggle').waitFor()
        } else {
          expect(await page.getByTestId('bot-workflows-toggle').isVisible()).toBe(false)
        }

        // Lazy load check: no /workflows API call before opening Workflows sub-view
        expect(workflowRequests.length).toBe(0)

        // 2. Open Workflows sub-view (inline header button on wide desktop, overflow sheet Views grid on mobile)
        if (viewport.width >= 768) {
          await page.getByTestId('bot-workflows-toggle').click()
        } else {
          await page.getByTestId('bot-menu').click()
          await expect.poll(() => page.getByTestId('bot-overflow-sheet').isVisible()).toBe(true)
          await page.getByTestId('bot-menu-workflows').click()
        }
        await page.getByTestId('bot-workflows-view').waitFor()
        await page.getByTestId('bot-workflows-list').waitFor()

        // Strict isolation: ONLY Ops Bot's 2 owned workflows appear (no Other Bot, System, or Legacy Workspace)
        const rows = page.getByTestId('remote-workflow-row')
        await expect.poll(() => rows.count()).toBe(2)
        const listText = await page.getByTestId('bot-workflows-list').innerText()
        expect(listText).toContain('Nightly Release Audit')
        expect(listText).toContain('Verifies release tags and summarizes build status')
        expect(listText).toContain('Ops Draft Flow')
        expect(listText).toContain('Draft')
        expect(listText).toContain('Succeeded')
        expect(listText).not.toContain('Other Bot Private Flow')
        expect(listText).not.toContain('Assign to Agent')
        expect(listText).not.toContain('Legacy Workspace Flow')

        // Read-only assertion in list view: zero switches/checkboxes/inputs, and only Back + read-only row open buttons exist
        expect(await page.locator('[data-testid="bot-workflows-view"] [role="switch"]').count()).toBe(0)
        expect(await page.locator('[data-testid="bot-workflows-view"] input, [data-testid="bot-workflows-view"] textarea, [data-testid="bot-workflows-view"] select').count()).toBe(0)
        const listButtonTestIds = await page
          .locator('[data-testid="bot-workflows-view"] button')
          .evaluateAll((els) => els.map((el) => el.getAttribute('data-testid')))
        expect(listButtonTestIds.every((id) => id === 'bot-workflows-back' || id === 'remote-workflow-open')).toBe(true)

        // No horizontal overflow in list view
        const listOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)
        expect(listOverflow).toBe(false)

        // 3. Open detail view for Nightly Release Audit
        await rows.filter({ hasText: 'Nightly Release Audit' }).getByTestId('remote-workflow-open').click()
        await page.getByTestId('remote-workflow-detail-view').waitFor()
        await page.getByTestId('remote-workflow-detail-code').waitFor()

        expect(await page.getByTestId('remote-workflow-detail-description').innerText()).toContain(
          'Verifies release tags and summarizes build status',
        )
        expect(await page.getByTestId('remote-workflow-detail-owner').innerText()).toContain('Ops Bot')
        expect(await page.getByTestId('remote-workflow-detail-permissions').innerText()).toContain('opengit-read:*')
        expect(await page.getByTestId('remote-workflow-detail-code').innerText()).toContain("ctx.step('gather'")
        expect(await page.getByTestId('remote-workflow-detail-actions').innerText()).toContain('Audit Issue Release')

        // Expand run and inspect step timeline + output
        const runRow = page.getByTestId('remote-workflow-run-row').first()
        await runRow.getByTestId('remote-workflow-run-toggle').click()
        await runRow.getByTestId('remote-workflow-run-output').waitFor()
        await expect.poll(() => runRow.getByTestId('remote-workflow-step-row').count()).toBeGreaterThanOrEqual(1)
        expect(await runRow.getByTestId('remote-workflow-run-output').innerText()).toContain('"checked": 3')

        // Read-only assertion in detail view: zero inputs/switches, and only Back, Copy code, and Run expand buttons exist
        expect(await page.locator('[data-testid="remote-workflow-detail-view"] [role="switch"]').count()).toBe(0)
        expect(await page.locator('[data-testid="remote-workflow-detail-view"] input, [data-testid="remote-workflow-detail-view"] textarea, [data-testid="remote-workflow-detail-view"] select').count()).toBe(0)
        const detailButtonTestIds = await page
          .locator('[data-testid="remote-workflow-detail-view"] button')
          .evaluateAll((els) => els.map((el) => el.getAttribute('data-testid')))
        expect(
          detailButtonTestIds.every(
            (id) =>
              id === 'remote-workflow-detail-back' ||
              id === 'markdown-code-copy' ||
              id === 'remote-workflow-run-toggle',
          ),
        ).toBe(true)

        // Zero horizontal overflow in detail view
        const detailOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)
        expect(detailOverflow).toBe(false)

        // 4. Back to list -> live SSE update when a new workflow owned by Ops Bot is created
        await page.getByTestId('remote-workflow-detail-back').click()
        await page.getByTestId('bot-workflows-list').waitFor()

        await workflows.api.create({
          name: 'Live SSE Workflow',
          description: 'Added dynamically while Remote Web is open',
          code: 'return { live: true };',
          ownerBotId: 'ops',
          enabled: false,
        })
        await workflows.api.create({
          name: 'Unrelated Other Bot Live Flow',
          description: 'Must not show up for Ops Bot',
          code: 'return { hidden: true };',
          ownerBotId: 'other',
          enabled: true,
        })

        await expect.poll(async () => (await page.getByTestId('bot-workflows-list').innerText()).includes('Live SSE Workflow')).toBe(true)
        expect(await page.getByTestId('bot-workflows-list').innerText()).not.toContain('Unrelated Other Bot Live Flow')

        // Zero CSP violations throughout entire flow
        const pageViolations = await page.evaluate(
          () => (window as unknown as { __cspViolations: string[] }).__cspViolations,
        )
        expect([...cspViolations, ...pageViolations]).toEqual([])
      },
      60_000,
    )
  }
})
