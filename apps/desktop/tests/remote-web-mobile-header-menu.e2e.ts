import { afterEach, describe, expect, test } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { chromium, type Browser, type Page } from 'playwright-core'
import { createRemoteWebServer } from '../src/main/remoteWebServer'
import { createEventBus } from '../src/main/events'
import { defaultBotSettings, type BotGroup, type BotSummary } from '../src/shared/bots'
import type { BotsApi } from '../src/shared/api'
import { EMPTY_TRANSCRIPT, type AgentModelInfo } from '../src/shared/agentChat'
import type { AiReasoningEffort } from '../src/shared/types'
import { buildDir } from './harness'

interface Box {
  x: number
  y: number
  width: number
  height: number
}

function boxesOverlap(a: Box, b: Box, tolerance = 0.5): boolean {
  if (a.width <= 0 || a.height <= 0 || b.width <= 0 || b.height <= 0) return false
  return (
    a.x < b.x + b.width - tolerance &&
    a.x + a.width > b.x + tolerance &&
    a.y < b.y + b.height - tolerance &&
    a.y + a.height > b.y + tolerance
  )
}

function createFakeBotsHarness(initial: {
  bots: BotSummary[]
  groups: BotGroup[]
  degraded?: { reason: 'corrupt'; message: string } | null
}) {
  const bots = initial.bots.map((b) => ({ ...b }))
  const groups = initial.groups.map((g) => ({ ...g }))
  const builtinCollapsed = { pinned: false, ungrouped: false }
  let degraded = initial.degraded ?? null
  const eventBus = createEventBus({ validatePayloads: false })

  const modelChanges: Array<{ botId: string; model: { provider: string; id: string } | null }> = []
  const reasoningChanges: Array<{ botId: string; effort: AiReasoningEffort }> = []
  const compactedBotIds: string[] = []
  const newConversationBotIds: string[] = []
  const deletedBotIds: string[] = []

  const deepseekModel: AgentModelInfo = {
    provider: 'deepseek',
    providerName: 'DeepSeek',
    id: 'deepseek-v4.1-flash',
    name: 'DeepSeek V4.1 Flash',
    reasoning: true,
    reasoningLevels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    images: true,
  }
  const gptModel: AgentModelInfo = {
    provider: 'openai',
    providerName: 'OpenAI',
    id: 'gpt-4o',
    name: 'GPT-4o',
    reasoning: false,
    images: true,
  }
  const models: AgentModelInfo[] = [deepseekModel, gptModel]

  const emitList = () => {
    eventBus.publish('bot.list', {
      bots: bots.map((b) => ({ ...b })),
      groups: groups.map((g) => ({ ...g })),
      builtinGroupCollapsed: { ...builtinCollapsed },
      degraded,
    })
  }

  const findBot = (id: string) => bots.find((b) => b.id === id)

  const api = {
    async list() {
      return {
        bots: bots.map((b) => ({ ...b })),
        groups: groups.map((g) => ({ ...g })),
        builtinGroupCollapsed: { ...builtinCollapsed },
        defaultModel: { provider: 'deepseek', id: 'deepseek-v4.1-flash' },
        defaultReasoningEffort: 'high' as const,
        models,
        cliHarnesses: [
          {
            id: 'antigravity' as const,
            label: 'Antigravity',
            installed: true,
            available: true,
            models: ['gemini-2.5-pro-ultra-long-preview'],
            defaultModel: 'gemini-2.5-pro-ultra-long-preview',
            reasoningEfforts: ['low', 'medium', 'high'] as AiReasoningEffort[],
          },
        ],
        degraded,
      }
    },
    async open(botId: string) {
      const bot = findBot(botId)
      if (!bot) throw new Error(`Bot not found: ${botId}`)
      const resolvedModel =
        bot.backend === 'cli-agent'
          ? null
          : (models.find((m) => m.provider === bot.model?.provider && m.id === bot.model?.id) ?? deepseekModel)
      return {
        bot: { ...bot },
        transcript: {
          ...EMPTY_TRANSCRIPT,
          items: [
            {
              id: `msg-${botId}-1`,
              kind: 'assistant' as const,
              text: 'Ready to help with your roadmap.',
              thinking: 'Internal reasoning step',
              at: 1_700_000_000_000,
            },
          ],
        },
        transcriptPage: {
          hasMore: false,
          hasNewer: false,
          oldestMessageId: `msg-${botId}-1`,
          newestMessageId: `msg-${botId}-1`,
          loadedCount: 1,
        },
        model: resolvedModel,
        reasoningEffort: bot.reasoningEffort ?? 'high',
        models,
        attachments: [],
        knowledge: [],
        pins: [],
        routines: [],
        counts: {
          attachments: 2,
          knowledge: 3,
          pins: 1,
          routines: 1,
          workflows: 1,
          activeTasks: bot.activeTasks?.activeCount ?? 0,
        },
        latestPin: {
          messageId: `msg-${botId}-1`,
          pinnedBy: 'user' as const,
          pinnedAt: 1_700_000_000_000,
          excerpt: 'Ready to help with your roadmap.',
        },
        referencedAttachments: [],
        referencedPins: [
          {
            messageId: `msg-${botId}-1`,
            pinnedBy: 'user' as const,
            pinnedAt: 1_700_000_000_000,
          },
        ],
      }
    },
    async listModels() {
      return {
        models,
        defaultModel: { provider: 'deepseek', id: 'deepseek-v4.1-flash' },
        defaultReasoningEffort: 'high' as const,
      }
    },
    async listCliHarnesses() {
      return [
        {
          id: 'antigravity' as const,
          label: 'Antigravity',
          installed: true,
          available: true,
          models: ['gemini-2.5-pro-ultra-long-preview'],
          defaultModel: 'gemini-2.5-pro-ultra-long-preview',
          reasoningEfforts: ['low', 'medium', 'high'] as AiReasoningEffort[],
        },
      ]
    },
    async listMcpServers() {
      return []
    },
    async listAttachments() {
      return []
    },
    async listKnowledge() {
      return []
    },
    async listSkillInclusions() {
      return []
    },
    async listRoutines() {
      return []
    },
    async listWorkflows() {
      return []
    },
    async listTasks(botId: string) {
      const bot = findBot(botId)
      return {
        botId,
        tasks: [],
        activeCount: bot?.activeTasks?.activeCount ?? 0,
        totalCount: 0,
        hasMore: false,
        updatedAt: Date.now(),
      }
    },
    async getTeam(botId: string) {
      const bot = findBot(botId)
      const subs = bots.filter((b) => b.parentBotId === botId)
      const participants = [
        ...(bot
          ? [
              {
                botId: bot.id,
                name: bot.name,
                role: 'leader' as const,
                status: 'idle' as const,
                busy: bot.busy,
                compacting: bot.compacting,
                waitingApproval: bot.waitingApproval,
                queuedCount: bot.queuedCount,
                activeTasks: bot.activeTasks ?? null,
                avatarKind: bot.avatarKind,
                avatarColor: bot.avatarColor,
                avatarEmoji: bot.avatarEmoji,
                avatarImageVersion: bot.avatarImageVersion,
                highWaterMark: bot.team?.latestSeq ?? 0,
                leftAt: null,
              },
            ]
          : []),
        ...subs.map((s) => ({
          botId: s.id,
          name: s.name,
          role: 'member' as const,
          status: 'idle' as const,
          busy: s.busy,
          compacting: s.compacting,
          waitingApproval: s.waitingApproval,
          queuedCount: s.queuedCount,
          activeTasks: s.activeTasks ?? null,
          avatarKind: s.avatarKind,
          avatarColor: s.avatarColor,
          avatarEmoji: s.avatarEmoji,
          avatarImageVersion: s.avatarImageVersion,
          highWaterMark: bot?.team?.latestSeq ?? 0,
          leftAt: null,
        })),
      ]
      return {
        teamId: botId,
        leaderBotId: botId,
        participants,
        events: [],
        hasMore: false,
        oldestSeq: null,
        newestSeq: null,
        latestSeq: bot?.team?.latestSeq ?? 0,
        totalEvents: 0,
      }
    },
    async listPins(botId: string) {
      return [
        {
          messageId: `msg-${botId}-1`,
          pinnedBy: 'user' as const,
          pinnedAt: 1_700_000_000_000,
          role: 'assistant' as const,
          kind: 'text' as const,
          excerpt: 'Ready to help with your roadmap.',
          createdAt: 1_700_000_000_000,
        },
      ]
    },
    async setModel(botId: string, model: { provider: string; id: string } | null) {
      const bot = findBot(botId)
      if (!bot) throw new Error('Not found')
      bot.model = model
      modelChanges.push({ botId, model })
      emitList()
      return api.open(botId)
    },
    async setReasoningEffort(botId: string, effort: AiReasoningEffort) {
      const bot = findBot(botId)
      if (!bot) throw new Error('Not found')
      bot.reasoningEffort = effort
      reasoningChanges.push({ botId, effort })
      emitList()
      return api.open(botId)
    },
    async updateSettings(botId: string, patch: { showThinkingAndTools?: boolean }) {
      const bot = findBot(botId)
      if (!bot) throw new Error('Not found')
      bot.settings = { ...bot.settings, ...patch }
      emitList()
      return { ...bot }
    },
    async markRead(botId: string) {
      const bot = findBot(botId)
      if (!bot) throw new Error('Not found')
      bot.unread = 0
      emitList()
      return { ...bot }
    },
    async setPinned(botId: string, pinned: boolean) {
      const bot = findBot(botId)
      if (!bot) throw new Error('Not found')
      bot.pinned = pinned
      emitList()
      return { ...bot }
    },
    async setBotGroup(botId: string, groupId: string | null, opts?: { unpin?: boolean }) {
      const bot = findBot(botId)
      if (!bot) throw new Error('Not found')
      bot.groupId = groupId
      if (opts?.unpin) bot.pinned = false
      emitList()
      return { ...bot }
    },
    async compact(botId: string) {
      compactedBotIds.push(botId)
      return { compacted: true }
    },
    async newConversation(botId: string) {
      newConversationBotIds.push(botId)
      const bot = findBot(botId)
      if (!bot) throw new Error('Not found')
      return { ...bot }
    },
    async update(botId: string, patch: { name?: string }) {
      const bot = findBot(botId)
      if (!bot) throw new Error('Not found')
      if (patch.name) bot.name = patch.name
      emitList()
      return { ...bot }
    },
    async delete(botId: string) {
      const idx = bots.findIndex((b) => b.id === botId)
      if (idx >= 0) bots.splice(idx, 1)
      deletedBotIds.push(botId)
      emitList()
      return { deleted: true }
    },
  } as unknown as BotsApi

  return {
    api,
    bots,
    eventBus,
    emitList,
    modelChanges,
    reasoningChanges,
    compactedBotIds,
    newConversationBotIds,
    deletedBotIds,
    setDegraded(next: { reason: 'corrupt'; message: string } | null) {
      degraded = next
      emitList()
    },
    updateBot(botId: string, patch: Partial<BotSummary>) {
      const bot = findBot(botId)
      if (!bot) return
      Object.assign(bot, patch)
      emitList()
    },
  }
}

function makeBot(id: string, name: string, overrides: Partial<BotSummary> = {}): BotSummary {
  const now = Date.now()
  return {
    id,
    name,
    parentBotId: null,
    groupId: null,
    createdAt: now - 86_400_000,
    updatedAt: now - 300_000,
    about: `${name} description`,
    model: { provider: 'deepseek', id: 'deepseek-v4.1-flash' },
    resolvedModel: {
      provider: 'deepseek',
      providerName: 'DeepSeek',
      id: 'deepseek-v4.1-flash',
      name: 'DeepSeek V4.1 Flash',
      reasoning: true,
      reasoningLevels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      images: true,
    },
    reasoningEffort: 'high',
    settings: defaultBotSettings(),
    mcpServers: [],
    homeDir: `/tmp/${id}`,
    piSessionFile: `/tmp/${id}.jsonl`,
    greeted: true,
    lastMessage: 'Ready to help with your roadmap.',
    lastMessageAt: now - 60_000,
    unread: 0,
    pinned: false,
    avatarKind: 'emoji',
    avatarColor: 'blue',
    avatarEmoji: '🧭',
    avatarImageVersion: null,
    busy: false,
    compacting: false,
    waitingApproval: false,
    queuedCount: 0,
    team: {
      teamId: id,
      memberCount: 0,
      activeMemberCount: 0,
      latestSeq: 0,
      latestEventAt: null,
      latestEventType: null,
      latestEventPreview: null,
    },
    ...overrides,
  }
}

async function attachCspCapture(page: Page): Promise<{ consoleErrors: string[]; pageErrors: string[] }> {
  const consoleErrors: string[] = []
  const pageErrors: string[] = []
  await page.addInitScript(() => {
    const violations: string[] = []
    ;(window as unknown as { __cspViolations?: string[] }).__cspViolations = violations
    document.addEventListener('securitypolicyviolation', (event) => {
      violations.push(`${event.effectiveDirective}:${event.violatedDirective}`)
    })
  })
  page.on('console', (msg) => {
    if (msg.type() === 'error' && /content security policy/i.test(msg.text())) {
      consoleErrors.push(msg.text())
    }
  })
  page.on('pageerror', (err) => pageErrors.push(err.message))
  return { consoleErrors, pageErrors }
}

async function loginRemoteWeb(page: Page, url: string, apiKey: string) {
  await page.goto(url, { waitUntil: 'networkidle' })
  await page.getByTestId('remote-login-key').fill(apiKey)
  await page.getByTestId('remote-login-submit').click()
  await expect.poll(() => page.getByTestId('remote-app-shell').isVisible()).toBe(true)
}

async function setZoomViaBotMenu(page: Page, targetPercent: number) {
  await page.getByTestId('bot-menu').click()
  await expect.poll(() => page.getByTestId('bot-overflow-sheet').isVisible()).toBe(true)
  const readVal = async () => Number((await page.getByTestId('remote-zoom-value').textContent())?.replace('%', '') ?? 100)
  let current = await readVal()
  if (targetPercent === 100 && current !== 100) {
    await page.getByTestId('remote-zoom-reset').click()
    current = await readVal()
  }
  for (let i = 0; i < 10 && current !== targetPercent; i++) {
    if (current < targetPercent) {
      await page.getByTestId('remote-zoom-in').click()
    } else {
      await page.getByTestId('remote-zoom-out').click()
    }
    current = await readVal()
  }
  expect(current).toBe(targetPercent)
  await page.keyboard.press('Escape')
  await expect.poll(() => page.getByTestId('bot-overflow-sheet').count()).toBe(0)
}

describe('Remote Web mobile & narrow open-bot header, controls bar, and grouped overflow sheet (#193)', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      try {
        await fn()
      } catch {
        // ignore cleanup errors
      }
    }
  })

  test(
    'collapses open-bot header icons below 768px and <= 560px container width, shows composite amber/blue activity dot, and preserves wide desktop inline icons across zoom levels',
    async () => {
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-rw-header-193-'))
      cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))

      const harness = createFakeBotsHarness({
        bots: [
          makeBot('bot-owner', 'Open Git Product Owner', {
            unread: 2,
            activeTasks: {
              activeCount: 2,
              waitingCount: 2,
              runningCount: 0,
              topTasks: [
                {
                  taskId: 't1',
                  kind: 'direct_wait',
                  title: 'Wait for worker',
                  targetName: 'Release Sub-bot',
                  status: 'waiting',
                },
              ],
            },
            team: {
              teamId: 'bot-owner',
              memberCount: 2,
              activeMemberCount: 1,
              latestSeq: 6,
              latestEventAt: Date.now() - 30_000,
              latestEventType: 'message.posted',
              latestEventPreview: 'Sub-bot update',
            },
          }),
          makeBot('bot-sub', 'Release Sub-bot', {
            parentBotId: 'bot-owner',
            groupId: 'grp-eng',
          }),
        ],
        groups: [{ id: 'grp-eng', name: 'Engineering', position: 0, collapsed: false, createdAt: 1_700_000_000_000, updatedAt: 1_700_000_000_000 }],
      })

      const server = createRemoteWebServer({
        dataDir: () => dataDir,
        bots: harness.api,
        getBotHomeDir: () => dataDir,
        eventBus: harness.eventBus,
        getProfileName: () => 'Work',
        getTheme: () => 'dark',
        webDistDir: path.join(buildDir, 'remote-web'),
        initialSettings: { enabled: true, port: 0 },
        allowEphemeralPort: true,
      })
      cleanups.push(async () => {
        await server.close()
        harness.eventBus.dispose()
      })

      const status = await server.start()
      const { apiKey } = await server.api.generateApiKey()
      const browser: Browser = await chromium.launch()
      cleanups.push(() => browser.close())

      // 1. Mobile 390x844 across 80%, 100%, 150% Display Zoom
      const mobileCtx = await browser.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      })
      const mobilePage = await mobileCtx.newPage()
      const mobileErrors = await attachCspCapture(mobilePage)
      try {
        await loginRemoteWeb(mobilePage, status.url!, apiKey)
        await mobilePage.locator('[data-testid="bot-row"][data-bot-id="bot-owner"] .rw-bot-row__btn').click()
        await expect.poll(() => mobilePage.getByTestId('bot-chat-title').textContent()).toBe('Open Git Product Owner')

        const inlineToggleIds = [
          'bot-team-toggle',
          'bot-members-toggle',
          'bot-attachments-toggle',
          'bot-knowledge-toggle',
          'bot-routines-toggle',
          'bot-workflows-toggle',
          'bot-tasks-toggle',
        ]

        for (const zoom of [100, 150, 80, 100]) {
          if (zoom !== 100 || (await mobilePage.evaluate(() => document.documentElement.dataset.zoom)) !== '100') {
            await setZoomViaBotMenu(mobilePage, zoom)
          }

          for (const id of inlineToggleIds) {
            expect(await mobilePage.getByTestId(id).isVisible(), `mobile@${zoom}% hides ${id}`).toBe(false)
          }

          const metrics = await mobilePage.evaluate(() => {
            const topbar = document.querySelector('.rw-topbar--chat') as HTMLElement
            const back = document.querySelector('[data-testid="bot-back"]') as HTMLElement
            const avatar = topbar.querySelector('[data-testid="bot-avatar"]') as HTMLElement
            const title = document.querySelector('[data-testid="bot-chat-title"]') as HTMLElement
            const search = document.querySelector('[data-testid="bot-search-toggle"]') as HTMLElement
            const menu = document.querySelector('[data-testid="bot-menu"]') as HTMLElement
            const rect = (el: HTMLElement) => {
              const r = el.getBoundingClientRect()
              return { x: r.x, y: r.y, width: r.width, height: r.height }
            }
            return {
              docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
              topbarRect: rect(topbar),
              backRect: rect(back),
              avatarRect: rect(avatar),
              titleRect: rect(title),
              titleTooltip: title.getAttribute('title'),
              searchRect: rect(search),
              menuRect: rect(menu),
              viewportWidth: window.innerWidth,
            }
          })

          expect(metrics.docOverflow, `mobile@${zoom}% zero horizontal overflow`).toBeLessThanOrEqual(0)
          expect(metrics.titleTooltip).toBe('Open Git Product Owner')
          expect(metrics.titleRect.width, `mobile@${zoom}% readable bot name width`).toBeGreaterThanOrEqual(70)
          expect(metrics.menuRect.x + metrics.menuRect.width, `mobile@${zoom}% menu inside viewport`).toBeLessThanOrEqual(
            metrics.viewportWidth + 1,
          )
          expect(boxesOverlap(metrics.backRect, metrics.avatarRect)).toBe(false)
          expect(boxesOverlap(metrics.avatarRect, metrics.titleRect)).toBe(false)
          expect(boxesOverlap(metrics.titleRect, metrics.searchRect)).toBe(false)
          expect(boxesOverlap(metrics.searchRect, metrics.menuRect)).toBe(false)

          if (zoom === 100) {
            expect(metrics.backRect.width).toBeGreaterThanOrEqual(38)
            expect(metrics.backRect.height).toBeGreaterThanOrEqual(38)
            expect(metrics.searchRect.width).toBeGreaterThanOrEqual(38)
            expect(metrics.searchRect.height).toBeGreaterThanOrEqual(38)
            expect(metrics.menuRect.width).toBeGreaterThanOrEqual(38)
            expect(metrics.menuRect.height).toBeGreaterThanOrEqual(38)
          }
        }

        // Composite activity indicator on ⋮: amber (active tasks) takes priority over blue (channel activity)
        const dot = mobilePage.getByTestId('bot-menu-activity-dot')
        await expect.poll(() => dot.isVisible()).toBe(true)
        expect(await dot.getAttribute('data-tone')).toBe('amber')
        expect(await mobilePage.getByTestId('bot-menu').getAttribute('aria-label')).toContain('2 active tasks')

        // Live SSE: clear active tasks -> transitions to blue team activity dot
        harness.updateBot('bot-owner', {
          activeTasks: { activeCount: 0, waitingCount: 0, runningCount: 0, topTasks: [] },
        })
        await expect.poll(() => dot.getAttribute('data-tone')).toBe('blue')
        expect(await mobilePage.getByTestId('bot-menu').getAttribute('aria-label')).toContain('team activity')

        // Switching to a non-chat sub-view hides the composite activity dot on ⋮
        await mobilePage.getByTestId('bot-menu').click()
        await mobilePage.getByTestId('bot-menu-tasks').click()
        await expect.poll(() => mobilePage.getByTestId('bot-tasks-view').isVisible()).toBe(true)
        expect(await dot.count()).toBe(0)
        await mobilePage.getByTestId('bot-tasks-back').click()
        await expect.poll(() => dot.isVisible()).toBe(true)

        // Clearing team activity removes the dot and restores plain "Bot menu" aria-label
        harness.updateBot('bot-owner', {
          team: {
            teamId: 'bot-owner',
            memberCount: 2,
            activeMemberCount: 0,
            latestSeq: 1,
            latestEventAt: null,
            latestEventType: null,
            latestEventPreview: null,
          },
        })
        await expect.poll(() => dot.count()).toBe(0)
        expect(await mobilePage.getByTestId('bot-menu').getAttribute('aria-label')).toBe('Bot menu')

        // Restore active tasks for tablet/desktop checks
        harness.updateBot('bot-owner', {
          activeTasks: {
            activeCount: 1,
            waitingCount: 1,
            runningCount: 0,
            topTasks: [
              {
                taskId: 't2',
                kind: 'direct_wait',
                title: 'Wait',
                targetName: 'Release Sub-bot',
                status: 'waiting',
              },
            ],
          },
        })

        // Verify Search & Back actions work on mobile
        await mobilePage.getByTestId('bot-search-toggle').click()
        await expect.poll(() => mobilePage.getByTestId('bot-search-panel').isVisible()).toBe(true)
        await mobilePage.getByTestId('bot-search-close').click()
        await mobilePage.getByTestId('bot-back').click()
        await expect.poll(() => mobilePage.getByTestId('remote-bot-list-view').isVisible()).toBe(true)

        expect(mobileErrors.consoleErrors).toEqual([])
        expect(mobileErrors.pageErrors).toEqual([])
        const mobileCsp = await mobilePage.evaluate(
          () => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
        )
        expect(mobileCsp).toEqual([])
      } finally {
        await mobileCtx.close()
      }

      // 2. Touch tablet 768x1024 (sidebar 320px -> chat pane 448px <= 560px => collapsed!)
      const tabletCtx = await browser.newContext({
        viewport: { width: 768, height: 1024 },
        hasTouch: true,
      })
      const tabletPage = await tabletCtx.newPage()
      try {
        await loginRemoteWeb(tabletPage, status.url!, apiKey)
        await tabletPage.locator('[data-testid="bot-row"][data-bot-id="bot-owner"] .rw-bot-row__btn').click()
        await expect.poll(() => tabletPage.getByTestId('bot-chat-title').textContent()).toBe('Open Git Product Owner')
        expect(await tabletPage.getByTestId('bot-attachments-toggle').isVisible()).toBe(false)
        await expect.poll(() => tabletPage.getByTestId('bot-menu-activity-dot').isVisible()).toBe(true)
        expect(await tabletPage.getByTestId('bot-menu-activity-dot').getAttribute('data-tone')).toBe('amber')
        const tabletMetrics = await tabletPage.evaluate(() => {
          const title = document.querySelector('[data-testid="bot-chat-title"]') as HTMLElement
          const menu = document.querySelector('[data-testid="bot-menu"]') as HTMLElement
          return {
            overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            titleW: title.getBoundingClientRect().width,
            menuW: menu.getBoundingClientRect().width,
            menuH: menu.getBoundingClientRect().height,
          }
        })
        expect(tabletMetrics.overflow).toBeLessThanOrEqual(0)
        expect(tabletMetrics.titleW).toBeGreaterThanOrEqual(120)
        expect(tabletMetrics.menuW).toBeGreaterThanOrEqual(38)
        expect(tabletMetrics.menuH).toBeGreaterThanOrEqual(38)
      } finally {
        await tabletCtx.close()
      }

      // 3. Desktop 1280x800: inline icons visible at 100% & 80%, collapse at 150% zoom and on narrow split pane
      const deskCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } })
      const deskPage = await deskCtx.newPage()
      const deskErrors = await attachCspCapture(deskPage)
      try {
        await loginRemoteWeb(deskPage, status.url!, apiKey)
        await deskPage.locator('[data-testid="bot-row"][data-bot-id="bot-owner"] .rw-bot-row__btn').click()
        await expect.poll(() => deskPage.getByTestId('bot-chat-title').textContent()).toBe('Open Git Product Owner')

        // Wide desktop at 100%: inline icons visible, root Back hidden, composite dot hidden (inline tasks dot visible)
        expect(await deskPage.getByTestId('bot-back').isVisible()).toBe(false)
        for (const id of [
          'bot-team-toggle',
          'bot-members-toggle',
          'bot-attachments-toggle',
          'bot-knowledge-toggle',
          'bot-routines-toggle',
          'bot-workflows-toggle',
          'bot-tasks-toggle',
        ]) {
          expect(await deskPage.getByTestId(id).isVisible(), `desktop@100% shows ${id}`).toBe(true)
        }
        expect(await deskPage.getByTestId('bot-menu-activity-dot').count()).toBe(0)
        expect(await deskPage.getByTestId('bot-tasks-active-dot').isVisible()).toBe(true)

        // Direct inline click works on wide desktop
        await deskPage.getByTestId('bot-knowledge-toggle').click()
        await expect.poll(() => deskPage.getByTestId('bot-knowledge-view').isVisible()).toBe(true)
        await deskPage.getByTestId('bot-knowledge-toggle').click()
        await expect.poll(() => deskPage.getByTestId('bot-transcript').isVisible()).toBe(true)

        // Desktop at 150% zoom: effective chat pane (~533px <= 560px) collapses inline icons and shows amber dot
        await setZoomViaBotMenu(deskPage, 150)
        expect(await deskPage.getByTestId('bot-attachments-toggle').isVisible()).toBe(false)
        await expect.poll(() => deskPage.getByTestId('bot-menu-activity-dot').isVisible()).toBe(true)
        expect(
          await deskPage.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
        ).toBeLessThanOrEqual(0)

        // Reset to 100% -> inline icons return
        await setZoomViaBotMenu(deskPage, 100)
        await expect.poll(() => deskPage.getByTestId('bot-attachments-toggle').isVisible()).toBe(true)

        // Narrow desktop split pane (resize viewport to 860x800: 860 - 320 = 540px <= 560px) -> collapses
        await deskPage.setViewportSize({ width: 860, height: 800 })
        await expect.poll(() => deskPage.getByTestId('bot-attachments-toggle').isVisible()).toBe(false)
        await expect.poll(() => deskPage.getByTestId('bot-menu-activity-dot').isVisible()).toBe(true)

        // Back to 1280x800 and open sub-bot via Members -> Back button visible on wide desktop for sub-bots
        await deskPage.setViewportSize({ width: 1280, height: 800 })
        await expect.poll(() => deskPage.getByTestId('bot-members-toggle').isVisible()).toBe(true)
        await deskPage.getByTestId('bot-members-toggle').click()
        await deskPage.locator('[data-testid="bot-team-participant"][data-bot-id="bot-sub"] [data-testid="team-member-open"]').click()
        await expect.poll(() => deskPage.getByTestId('bot-chat-title').textContent()).toBe('Release Sub-bot')
        expect(await deskPage.getByTestId('bot-back').isVisible()).toBe(true)
        expect(await deskPage.getByTestId('bot-subbot-banner').isVisible()).toBe(true)
        expect(await deskPage.getByTestId('bot-team-toggle').count()).toBe(0)
        expect(await deskPage.getByTestId('bot-members-toggle').count()).toBe(0)

        expect(deskErrors.consoleErrors).toEqual([])
        expect(deskErrors.pageErrors).toEqual([])
      } finally {
        await deskCtx.close()
      }
    },
    60_000,
  )

  test(
    'renders model/reasoning strip and CLI controls only on Chat, gives model majority width with compact accessible reasoning labels and >=16px mobile font, and keeps CLI controls compact',
    async () => {
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-rw-controls-193-'))
      cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))

      const harness = createFakeBotsHarness({
        bots: [
          makeBot('bot-pi', 'DeepSeek Assistant', {
            team: {
              teamId: 'bot-pi',
              memberCount: 1,
              activeMemberCount: 0,
              latestSeq: 2,
              latestEventAt: null,
              latestEventType: null,
              latestEventPreview: null,
            },
          }),
          makeBot('bot-cli', 'CLI Engineer', {
            backend: 'cli-agent',
            cliHarnessId: 'antigravity',
            cliModel: 'gemini-2.5-pro-ultra-long-preview',
            cliReasoningEffort: 'high',
            cliHarnessAvailable: true,
          }),
        ],
        groups: [],
      })

      const server = createRemoteWebServer({
        dataDir: () => dataDir,
        bots: harness.api,
        getBotHomeDir: () => dataDir,
        eventBus: harness.eventBus,
        getProfileName: () => 'Work',
        getTheme: () => 'dark',
        webDistDir: path.join(buildDir, 'remote-web'),
        initialSettings: { enabled: true, port: 0 },
        allowEphemeralPort: true,
      })
      cleanups.push(async () => {
        await server.close()
        harness.eventBus.dispose()
      })

      const status = await server.start()
      const { apiKey } = await server.api.generateApiKey()
      const browser: Browser = await chromium.launch()
      cleanups.push(() => browser.close())

      const ctx = await browser.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      })
      const page = await ctx.newPage()
      const errors = await attachCspCapture(page)
      try {
        await loginRemoteWeb(page, status.url!, apiKey)
        await page.locator('[data-testid="bot-row"][data-bot-id="bot-pi"] .rw-bot-row__btn').click()
        await expect.poll(() => page.getByTestId('bot-controls-bar').isVisible()).toBe(true)

        // Compact reasoning label, accessible aria-label, majority model width, >=16px font
        const stripMetrics = await page.evaluate(() => {
          const bar = document.querySelector('[data-testid="bot-controls-bar"]') as HTMLElement
          const model = document.querySelector('[data-testid="bot-model"]') as HTMLSelectElement
          const reasoning = document.querySelector('[data-testid="bot-reasoning"]') as HTMLSelectElement
          const selectedOpt = reasoning.selectedOptions[0]?.textContent?.trim() ?? ''
          return {
            barWidth: bar.getBoundingClientRect().width,
            modelWidth: model.getBoundingClientRect().width,
            reasoningWidth: reasoning.getBoundingClientRect().width,
            modelFont: parseFloat(getComputedStyle(model).fontSize),
            reasoningFont: parseFloat(getComputedStyle(reasoning).fontSize),
            reasoningAria: reasoning.getAttribute('aria-label'),
            selectedOpt,
            overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          }
        })

        expect(stripMetrics.reasoningAria).toBe('Bot reasoning effort')
        expect(stripMetrics.selectedOpt).toBe('Effort: High')
        expect(stripMetrics.modelWidth).toBeGreaterThan(stripMetrics.reasoningWidth)
        expect(stripMetrics.modelWidth).toBeGreaterThan(stripMetrics.barWidth * 0.5)
        expect(stripMetrics.reasoningWidth).toBeLessThanOrEqual(stripMetrics.barWidth * 0.43)
        expect(stripMetrics.modelFont).toBeGreaterThanOrEqual(16)
        expect(stripMetrics.reasoningFont).toBeGreaterThanOrEqual(16)
        expect(stripMetrics.overflow).toBeLessThanOrEqual(0)

        // Changing reasoning effort still invokes handler cleanly
        await page.getByTestId('bot-reasoning').selectOption('medium')
        await expect.poll(() => harness.reasoningChanges.length).toBe(1)
        expect(harness.reasoningChanges[0]).toEqual({ botId: 'bot-pi', effort: 'medium' })

        // Verify .rw-controls-bar is hidden on EVERY non-chat sub-view (including Members -> Team -> Chat)
        await page.getByTestId('bot-menu').click()
        await expect.poll(() => page.getByTestId('bot-overflow-sheet').isVisible()).toBe(true)
        await page.getByTestId('bot-menu-members').click()
        await expect.poll(() => page.getByTestId('bot-members-view').isVisible()).toBe(true)
        expect(await page.getByTestId('bot-controls-bar').count(), 'controls hidden on bot-members-view').toBe(0)
        await page.getByTestId('bot-members-back').click()
        await expect.poll(() => page.getByTestId('bot-team-view').isVisible()).toBe(true)
        await page.getByTestId('bot-team-back').click()
        await expect.poll(() => page.getByTestId('bot-controls-bar').isVisible()).toBe(true)

        for (const [menuId, viewId, backId] of [
          ['bot-menu-team', 'bot-team-view', 'bot-team-back'],
          ['bot-menu-attachments', 'bot-attachments-view', 'bot-attachments-back'],
          ['bot-menu-knowledge', 'bot-knowledge-view', 'bot-knowledge-back'],
          ['bot-menu-routines', 'bot-routines-view', 'bot-routines-back'],
          ['bot-menu-workflows', 'bot-workflows-view', 'bot-workflows-back'],
          ['bot-menu-tasks', 'bot-tasks-view', 'bot-tasks-back'],
        ] as const) {
          await page.getByTestId('bot-menu').click()
          await expect.poll(() => page.getByTestId('bot-overflow-sheet').isVisible()).toBe(true)
          await page.getByTestId(menuId).click()
          await expect.poll(() => page.getByTestId(viewId).isVisible()).toBe(true)
          expect(await page.getByTestId('bot-controls-bar').count(), `controls hidden on ${viewId}`).toBe(0)
          await page.getByTestId(backId).click()
          await expect.poll(() => page.getByTestId('bot-controls-bar').isVisible()).toBe(true)
        }

        // Switch to wide desktop -> full "Reasoning: Medium" label restored
        await page.setViewportSize({ width: 1280, height: 800 })
        await expect
          .poll(() => page.getByTestId('bot-reasoning').evaluate((el: HTMLSelectElement) => el.selectedOptions[0]?.textContent?.trim()))
          .toBe('Reasoning: Medium')

        // Switch back to mobile 390x844 and check CLI bot controls compactness & chat-only rendering
        await page.setViewportSize({ width: 390, height: 844 })
        await page.getByTestId('bot-back').click()
        await page.locator('[data-testid="bot-row"][data-bot-id="bot-cli"] .rw-bot-row__btn').click()
        await expect.poll(() => page.getByTestId('bot-cli-controls').isVisible()).toBe(true)

        const cliMetrics = await page.evaluate(() => {
          const bar = document.querySelector('[data-testid="bot-cli-controls"]') as HTMLElement
          const cfg = document.querySelector('[data-testid="bot-cli-configure"]') as HTMLElement
          const barRect = bar.getBoundingClientRect()
          const cfgRect = cfg.getBoundingClientRect()
          return {
            height: barRect.height,
            overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            cfgRight: cfgRect.right,
            viewportWidth: window.innerWidth,
          }
        })
        expect(cliMetrics.height, 'CLI controls stay single-line compact').toBeLessThanOrEqual(56)
        expect(cliMetrics.overflow).toBeLessThanOrEqual(0)
        expect(cliMetrics.cfgRight).toBeLessThanOrEqual(cliMetrics.viewportWidth + 1)

        // CLI controls also hide above non-chat sub-views
        await page.getByTestId('bot-menu').click()
        await page.getByTestId('bot-menu-tasks').click()
        await expect.poll(() => page.getByTestId('bot-tasks-view').isVisible()).toBe(true)
        expect(await page.getByTestId('bot-cli-controls').count()).toBe(0)

        expect(errors.consoleErrors).toEqual([])
        expect(errors.pageErrors).toEqual([])
      } finally {
        await ctx.close()
      }
    },
    60_000,
  )

  test(
    'groups Bot overflow sheet into Views (2-column grid), Chat & Bot, and Device & App with Theme parity, guards, confirmations, Escape/backdrop focus restoration, :focus-visible rings, and zero CSP violations',
    async () => {
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-rw-sheet-193-'))
      cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))

      const harness = createFakeBotsHarness({
        bots: [
          makeBot('bot-root', 'Open Git Product Owner', {
            unread: 3,
            activeTasks: {
              activeCount: 2,
              waitingCount: 2,
              runningCount: 0,
              topTasks: [
                {
                  taskId: 't1',
                  kind: 'direct_wait',
                  title: 'Wait',
                  targetName: 'Worker Sub-bot',
                  status: 'waiting',
                },
              ],
            },
            team: {
              teamId: 'bot-root',
              memberCount: 1,
              activeMemberCount: 1,
              latestSeq: 5,
              latestEventAt: Date.now() - 10_000,
              latestEventType: 'message.posted',
              latestEventPreview: 'Ping',
            },
          }),
          makeBot('bot-sub', 'Worker Sub-bot', {
            parentBotId: 'bot-root',
          }),
        ],
        groups: [{ id: 'grp-1', name: 'Product', position: 0, collapsed: false, createdAt: 1_700_000_000_000, updatedAt: 1_700_000_000_000 }],
      })

      const server = createRemoteWebServer({
        dataDir: () => dataDir,
        bots: harness.api,
        getBotHomeDir: () => dataDir,
        eventBus: harness.eventBus,
        getProfileName: () => 'Work',
        getTheme: () => 'dark',
        webDistDir: path.join(buildDir, 'remote-web'),
        initialSettings: { enabled: true, port: 0 },
        allowEphemeralPort: true,
      })
      cleanups.push(async () => {
        await server.close()
        harness.eventBus.dispose()
      })

      const status = await server.start()
      const { apiKey } = await server.api.generateApiKey()
      const browser: Browser = await chromium.launch()
      cleanups.push(() => browser.close())

      const ctx = await browser.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      })
      const page = await ctx.newPage()
      const errors = await attachCspCapture(page)
      try {
        await loginRemoteWeb(page, status.url!, apiKey)
        await page.locator('[data-testid="bot-row"][data-bot-id="bot-root"] .rw-bot-row__btn').click()
        await expect.poll(() => page.getByTestId('bot-chat-title').textContent()).toBe('Open Git Product Owner')

        // Re-set unread > 0 via SSE so Mark as read appears inside the sheet
        harness.updateBot('bot-root', { unread: 3 })

        await page.getByTestId('bot-menu').click()
        await expect.poll(() => page.getByTestId('bot-overflow-sheet').isVisible()).toBe(true)

        // Verify 3 groups, 2-column Views grid geometry, live indicators, touch targets >= 38px, zero horizontal overflow
        const sheetMetrics = await page.evaluate(() => {
          const sheet = document.querySelector('[data-testid="bot-overflow-sheet"] .rw-sheet') as HTMLElement
          const list = sheet.querySelector('.rw-menu-list') as HTMLElement
          const viewsGroup = document.querySelector('[data-testid="bot-overflow-group-views"]') as HTMLElement
          const chatGroup = document.querySelector('[data-testid="bot-overflow-group-chat"]') as HTMLElement
          const deviceGroup = document.querySelector('[data-testid="bot-overflow-group-device"]') as HTMLElement
          const tiles = Array.from(document.querySelectorAll('.rw-overflow-tile')) as HTMLElement[]
          const items = Array.from(sheet.querySelectorAll('.rw-menu-item')) as HTMLElement[]
          return {
            groupOrder: [
              viewsGroup.getBoundingClientRect().top,
              chatGroup.getBoundingClientRect().top,
              deviceGroup.getBoundingClientRect().top,
            ],
            tileBoxes: tiles.map((t) => {
              const r = t.getBoundingClientRect()
              return { id: t.getAttribute('data-testid'), x: r.x, y: r.y, w: r.width, h: r.height }
            }),
            minItemHeight: Math.min(...items.map((el) => el.getBoundingClientRect().height)),
            listOverflowX: list.scrollWidth - list.clientWidth,
            docOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            inlineStyles: sheet.querySelectorAll('[style]').length,
          }
        })

        expect(sheetMetrics.groupOrder[0]).toBeLessThan(sheetMetrics.groupOrder[1]!)
        expect(sheetMetrics.groupOrder[1]).toBeLessThan(sheetMetrics.groupOrder[2]!)
        expect(sheetMetrics.tileBoxes.length).toBe(8)
        // First two tiles sit side by side in 2-column grid
        expect(Math.abs(sheetMetrics.tileBoxes[0]!.y - sheetMetrics.tileBoxes[1]!.y)).toBeLessThanOrEqual(1)
        expect(sheetMetrics.tileBoxes[1]!.x).toBeGreaterThan(sheetMetrics.tileBoxes[0]!.x + 40)
        for (const tile of sheetMetrics.tileBoxes) {
          expect(tile.h, `${tile.id} height >= 38px`).toBeGreaterThanOrEqual(38)
        }
        expect(sheetMetrics.minItemHeight).toBeGreaterThanOrEqual(38)
        expect(sheetMetrics.listOverflowX).toBeLessThanOrEqual(0)
        expect(sheetMetrics.docOverflowX).toBeLessThanOrEqual(0)
        expect(sheetMetrics.inlineStyles).toBe(0)

        // Live status indicators in Views grid
        expect(await page.getByTestId('bot-menu-team-activity-dot').isVisible()).toBe(true)
        expect(await page.getByTestId('bot-menu-tasks-active-pill').textContent()).toContain('2 active')

        // Escape closes sheet and restores focus to bot-menu trigger
        await page.keyboard.press('Escape')
        await expect.poll(() => page.getByTestId('bot-overflow-sheet').count()).toBe(0)
        await expect
          .poll(() => page.evaluate(() => document.activeElement?.getAttribute('data-testid')))
          .toBe('bot-menu')

        // Focus-visible ring present on keyboard-focused header button and model select
        const headerOutline = await page.evaluate(() => {
          const el = document.querySelector('[data-testid="bot-menu"]') as HTMLElement
          return parseFloat(getComputedStyle(el).outlineWidth)
        })
        expect(headerOutline).toBeGreaterThanOrEqual(2)

        // Backdrop click closes sheet and restores focus to bot-menu trigger
        await page.getByTestId('bot-menu').click()
        await expect.poll(() => page.getByTestId('bot-overflow-sheet').isVisible()).toBe(true)
        await page.getByTestId('bot-overflow-sheet').click({ position: { x: 10, y: 10 } })
        await expect.poll(() => page.getByTestId('bot-overflow-sheet').count()).toBe(0)
        await expect
          .poll(() => page.evaluate(() => document.activeElement?.getAttribute('data-testid')))
          .toBe('bot-menu')

        // Chat & Bot actions: Mark as read clears unread & hides Mark as read on reopen
        await page.getByTestId('bot-menu').click()
        await expect.poll(() => page.getByTestId('bot-menu-mark-read').isVisible()).toBe(true)
        await page.getByTestId('bot-menu-mark-read').click()
        await expect.poll(() => page.getByTestId('bot-overflow-sheet').count()).toBe(0)
        await page.getByTestId('bot-menu').click()
        expect(await page.getByTestId('bot-menu-mark-read').count()).toBe(0)

        // Device & App: Theme toggle parity (switches theme & closes sheet)
        const themeBefore = await page.evaluate(() => document.documentElement.dataset.theme)
        await page.getByTestId('bot-menu-theme').click()
        await expect.poll(() => page.getByTestId('bot-overflow-sheet').count()).toBe(0)
        const themeAfter = await page.evaluate(() => document.documentElement.dataset.theme)
        expect(themeAfter).not.toBe(themeBefore)

        // Device & App: Notifications on this device opens PushNotificationSheet
        await page.getByTestId('bot-menu').click()
        expect(await page.getByTestId('bot-menu-push-status').textContent()).toBe('Off')
        await page.getByTestId('bot-menu-push').click()
        await expect.poll(() => page.getByTestId('remote-push-sheet').isVisible()).toBe(true)
        await page.getByTestId('remote-push-close').click()
        await expect.poll(() => page.getByTestId('remote-push-sheet').count()).toBe(0)

        // Active sub-view highlight inside Views grid
        await page.getByTestId('bot-menu').click()
        await page.getByTestId('bot-menu-tasks').click()
        await expect.poll(() => page.getByTestId('bot-tasks-view').isVisible()).toBe(true)
        await page.getByTestId('bot-menu').click()
        expect(await page.getByTestId('bot-menu-tasks').getAttribute('aria-current')).toBe('page')
        expect(await page.getByTestId('bot-menu-tasks').getAttribute('data-active')).toBe('true')
        await page.keyboard.press('Escape')

        // Chat & Bot confirmations: Compact & New conversation dialogs open cleanly
        await page.getByTestId('bot-menu').click()
        await page.getByTestId('bot-menu-compact').click()
        await expect.poll(() => page.getByTestId('compact-dialog').isVisible()).toBe(true)
        await page.getByRole('button', { name: 'Cancel' }).click()

        await page.getByTestId('bot-menu').click()
        await page.getByTestId('bot-menu-new-conversation').click()
        await expect.poll(() => page.getByTestId('confirm-dialog').isVisible()).toBe(true)
        await page.getByTestId('confirm-cancel').click()

        // Sub-bot exclusions: open sub-bot via Members and verify Team/Members/Pin/Move hidden
        await page.getByTestId('bot-menu').click()
        await page.getByTestId('bot-menu-members').click()
        await page.locator('[data-testid="bot-team-participant"][data-bot-id="bot-sub"] [data-testid="team-member-open"]').click()
        await expect.poll(() => page.getByTestId('bot-chat-title').textContent()).toBe('Worker Sub-bot')
        await page.getByTestId('bot-menu').click()
        expect(await page.getByTestId('bot-menu-team').count()).toBe(0)
        expect(await page.getByTestId('bot-menu-members').count()).toBe(0)
        expect(await page.getByTestId('bot-menu-pin').count()).toBe(0)
        expect(await page.getByTestId('bot-menu-move-section').count()).toBe(0)
        expect(await page.getByTestId('bot-edit').textContent()).toContain('Edit team member')
        expect(await page.getByTestId('bot-delete').textContent()).toContain('Delete team member')
        await page.keyboard.press('Escape')

        // Busy-bot guards: Compact & New conversation disabled while bot is busy; Views & Device remain active
        await page.getByTestId('bot-back').click()
        await expect.poll(() => page.getByTestId('bot-chat-title').textContent()).toBe('Open Git Product Owner')
        await expect.poll(() => page.getByTestId('bot-members-view').isVisible()).toBe(true)
        await page.getByTestId('bot-members-back').click()
        await expect.poll(() => page.getByTestId('bot-team-view').isVisible()).toBe(true)
        await page.getByTestId('bot-team-back').click()
        await expect.poll(() => page.getByTestId('bot-controls-bar').isVisible()).toBe(true)
        harness.updateBot('bot-root', { busy: true })
        await page.getByTestId('bot-menu').click()
        await expect.poll(() => page.getByTestId('bot-menu-compact').isDisabled()).toBe(true)
        expect(await page.getByTestId('bot-menu-new-conversation').isDisabled()).toBe(true)
        expect(await page.getByTestId('bot-menu-tasks').isDisabled()).toBe(false)
        expect(await page.getByTestId('bot-menu-theme').isDisabled()).toBe(false)

        // Sign out works from Device & App group
        await page.locator('[data-testid="bot-overflow-sheet"]').getByRole('button', { name: 'Sign out' }).click()
        await expect.poll(() => page.getByTestId('remote-login-screen').isVisible()).toBe(true)

        expect(errors.consoleErrors).toEqual([])
        expect(errors.pageErrors).toEqual([])
        const cspViolations = await page.evaluate(
          () => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
        )
        expect(cspViolations).toEqual([])
      } finally {
        await ctx.close()
      }
    },
    60_000,
  )
})
