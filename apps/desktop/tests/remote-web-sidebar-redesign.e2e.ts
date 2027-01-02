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
  let groups = initial.groups.map((g) => ({ ...g }))
  const builtinCollapsed = { pinned: false, ungrouped: false }
  let degraded = initial.degraded ?? null
  const eventBus = createEventBus({ validatePayloads: false })
  let groupSeq = 10

  const emitList = () => {
    eventBus.publish('bot.list', {
      bots: bots.map((b) => ({ ...b })),
      groups: groups.map((g) => ({ ...g })),
      builtinGroupCollapsed: { ...builtinCollapsed },
      degraded,
    })
  }

  const findBot = (id: string) => bots.find((b) => b.id === id)

  const fakeModel: AgentModelInfo = {
    provider: 'openai',
    providerName: 'OpenAI',
    id: 'gpt-4o',
    name: 'GPT-4o',
    reasoning: false,
    images: true,
  }

  const api = {
    async list() {
      return {
        bots: bots.map((b) => ({ ...b })),
        groups: groups.map((g) => ({ ...g })),
        builtinGroupCollapsed: { ...builtinCollapsed },
        defaultModel: { provider: 'openai', id: 'gpt-4o' },
        defaultReasoningEffort: 'medium' as const,
        models: [fakeModel],
        cliHarnesses: [],
        degraded,
      }
    },
    async open(botId: string) {
      const bot = findBot(botId)
      if (!bot) throw new Error(`Bot not found: ${botId}`)
      const model: AgentModelInfo = {
        provider: 'openai',
        providerName: 'OpenAI',
        id: 'gpt-4o',
        name: 'GPT-4o',
        reasoning: false,
        images: true,
      }
      return {
        bot: { ...bot },
        transcript: EMPTY_TRANSCRIPT,
        transcriptPage: {
          hasMore: false,
          hasNewer: false,
          oldestMessageId: null,
          newestMessageId: null,
          loadedCount: 0,
        },
        model: bot.resolvedModel,
        reasoningEffort: bot.reasoningEffort ?? 'medium',
        models: [model],
        attachments: [],
        knowledge: [],
        pins: [],
        routines: [],
        counts: { attachments: 0, knowledge: 0, pins: 0, routines: 0, workflows: 0, activeTasks: bot.activeTasks?.activeCount ?? 0 },
        latestPin: null,
        referencedAttachments: [],
        referencedPins: [],
      }
    },
    async listModels() {
      const model: AgentModelInfo = {
        provider: 'openai',
        providerName: 'OpenAI',
        id: 'gpt-4o',
        name: 'GPT-4o',
        reasoning: false,
        images: true,
      }
      return { models: [model], defaultModel: { provider: 'openai', id: 'gpt-4o' }, defaultReasoningEffort: 'medium' as const }
    },
    async listCliHarnesses() {
      return []
    },
    async listMcpServers() {
      return []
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
    async createGroup(name?: string) {
      const group: BotGroup = {
        id: `grp-${++groupSeq}`,
        name: name || 'New section',
        position: groups.length,
        collapsed: false,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }
      groups.push(group)
      emitList()
      return group
    },
    async renameGroup(groupId: string, name: string) {
      const group = groups.find((g) => g.id === groupId)
      if (!group) throw new Error('Group not found')
      group.name = name
      emitList()
      return { ...group }
    },
    async reorderGroups(orderedIds: string[]) {
      const map = new Map(groups.map((g) => [g.id, g]))
      groups = orderedIds
        .map((id, idx) => {
          const g = map.get(id)
          return g ? { ...g, position: idx } : null
        })
        .filter((g): g is BotGroup => g !== null)
      emitList()
      return groups.map((g) => ({ ...g }))
    },
    async setGroupCollapsed(groupId: string, collapsed: boolean) {
      if (groupId === 'pinned') builtinCollapsed.pinned = collapsed
      else if (groupId === 'ungrouped') builtinCollapsed.ungrouped = collapsed
      else {
        const g = groups.find((x) => x.id === groupId)
        if (g) g.collapsed = collapsed
      }
      emitList()
    },
    async deleteGroup(groupId: string) {
      groups = groups.filter((g) => g.id !== groupId)
      for (const b of bots) {
        if (b.groupId === groupId) b.groupId = null
      }
      emitList()
    },
    async newConversation(botId: string) {
      const bot = findBot(botId)
      if (!bot) throw new Error('Not found')
      bot.lastMessage = ''
      bot.unread = 0
      bot.queuedCount = 0
      emitList()
      eventBus.publish('bot.conversationCleared', {
        botId,
        clearedAt: Date.now(),
        deletedMessages: 0,
        deletedPins: 0,
        deletedAttachments: 0,
        purgedQueued: 0,
      })
      return { ...bot }
    },
    async delete(botId: string) {
      const idx = bots.findIndex((b) => b.id === botId)
      if (idx >= 0) bots.splice(idx, 1)
      emitList()
    },
    async getTeam(botId: string) {
      const bot = findBot(botId)
      return {
        teamId: botId,
        leaderBotId: botId,
        leaderName: bot?.name ?? botId,
        participants: [],
        events: [],
        hasMore: false,
        latestSeq: 0,
      }
    },
    async listSkillLibrary() {
      return {
        skills: [],
        sources: [],
        externalSkills: [],
        degraded: false,
      }
    },
  } as unknown as BotsApi

  return {
    api,
    eventBus,
    bots,
    emitList,
    setDegraded(next: { reason: 'corrupt'; message: string } | null) {
      degraded = next
      emitList()
    },
  }
}

async function attachCspMonitor(page: Page) {
  const cspConsoleErrors: string[] = []
  const pageErrors: string[] = []
  await page.addInitScript(() => {
    ;(window as unknown as { __cspViolations?: string[] }).__cspViolations = []
    document.addEventListener('securitypolicyviolation', (event) => {
      ;(window as unknown as { __cspViolations?: string[] }).__cspViolations?.push(
        `${event.violatedDirective}:${event.blockedURI}`,
      )
    })
  })
  page.on('pageerror', (err) => {
    pageErrors.push(err.message)
    console.error('[E2E pageerror]', err)
  })
  page.on('console', (msg) => {
    if (msg.type() === 'error' && /content security policy|csp/i.test(msg.text())) {
      cspConsoleErrors.push(msg.text())
    }
  })
  return {
    async assertZeroViolations() {
      expect(pageErrors).toEqual([])
      const recorded = await page.evaluate(
        () => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
      )
      expect(recorded).toEqual([])
      expect(cspConsoleErrors).toEqual([])
      const inlineStyles = await page.evaluate(() => {
        const sidebar = document.querySelector('[data-testid="remote-bot-list-view"]')
        const menu = document.querySelector('[data-testid="remote-workspace-menu"]')
        const ctx = document.querySelector('[data-testid="bot-row-context-menu"]')
        return (
          (sidebar?.querySelectorAll('[style]').length ?? 0) +
          (menu?.querySelectorAll('[style]').length ?? 0) +
          (ctx?.querySelectorAll('[style]').length ?? 0)
        )
      })
      expect(inlineStyles).toBe(0)
    },
  }
}

describe('Remote Web Bots sidebar redesign (#192 Option A)', () => {
  let browser: Browser | null = null
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    if (browser) {
      await browser.close().catch(() => {})
      browser = null
    }
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  test(
    'desktop 1280x800 width (220/320/560) x zoom (80/100/150) matrix: readable rows, zero overlaps, zero overflow, aligned sections, hover/focus/a11y',
    async () => {
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-rw-192-matrix-'))
      cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))

      const now = Date.now()
      const makeBot = (overrides: Partial<BotSummary>): BotSummary => ({
        id: 'bot-default',
        name: 'Default Bot',
        parentBotId: null,
        groupId: null,
        createdAt: now - 3600_000,
        updatedAt: now - 60_000,
        about: 'Test bot',
        model: null,
        resolvedModel: null,
        reasoningEffort: 'medium',
        settings: defaultBotSettings(),
        mcpServers: [],
        homeDir: dataDir,
        piSessionFile: 'chat-history.jsonl',
        greeted: true,
        lastMessage: 'Latest assistant message preview that should cleanly truncate with ellipsis',
        lastMessageAt: now - 19 * 60_000,
        unread: 0,
        pinned: false,
        avatarKind: 'emoji',
        avatarColor: 'blue',
        avatarEmoji: '🤖',
        avatarImageVersion: null,
        busy: false,
        compacting: false,
        waitingApproval: false,
        queuedCount: 0,
        team: {
          teamId: 'bot-default',
          memberCount: 0,
          activeMemberCount: 0,
          latestSeq: 0,
          latestEventAt: null,
          latestEventType: null,
          latestEventPreview: null,
        },
        ...overrides,
      })

      const harness = createFakeBotsHarness({
        groups: [
          { id: 'grp-eng', name: 'Engineering', position: 0, collapsed: false, createdAt: now, updatedAt: now },
          { id: 'grp-ops', name: 'Operations', position: 1, collapsed: false, createdAt: now, updatedAt: now },
        ],
        bots: [
          makeBot({
            id: 'bot-pinned',
            name: 'Production Incident Commander & Release Coordinator',
            pinned: true,
            groupId: 'grp-eng',
            unread: 4,
            queuedCount: 2,
            queueBlockedReason: 'Waiting on approval',
            activeTasks: { activeCount: 1, waitingCount: 1, runningCount: 0, topTasks: [] },
            team: {
              teamId: 'bot-pinned',
              memberCount: 3,
              activeMemberCount: 1,
              latestSeq: 9,
              latestEventAt: now - 120_000,
              latestEventType: null,
              latestEventPreview: null,
            },
            lastMessageAt: now - 19 * 60_000,
          }),
          makeBot({
            id: 'bot-cli-ok',
            name: 'Antigravity Code Reviewer Bot Very Long Name',
            groupId: 'grp-eng',
            backend: 'cli-agent',
            cliHarnessId: 'antigravity',
            cliModel: 'gemini-2.5-pro',
            cliHarnessAvailable: true,
            busy: true,
            lastMessageAt: now - 22 * 3600_000,
          }),
          makeBot({
            id: 'bot-cli-down',
            name: 'Offline CLI Worker Bot',
            groupId: 'grp-ops',
            backend: 'cli-agent',
            cliHarnessId: 'antigravity',
            cliModel: 'gemini-2.5-flash',
            cliHarnessAvailable: false,
            cliHarnessUnavailableReason: 'Antigravity binary not found',
            compacting: true,
            lastMessageAt: now - 7 * 86_400_000,
          }),
          makeBot({
            id: 'bot-ungrouped',
            name: 'General Assistant',
            groupId: null,
            lastMessage: 'Ready to help with your repository tasks.',
            lastMessageAt: now - 15_000,
          }),
        ],
      })

      const server = createRemoteWebServer({
        dataDir: () => dataDir,
        bots: harness.api,
        getBotHomeDir: () => dataDir,
        eventBus: harness.eventBus,
        getProfileName: () => 'Engineering Profile',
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
      const baseUrl = status.url!

      browser = await chromium.launch({ headless: true })
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
      const page = await context.newPage()
      const csp = await attachCspMonitor(page)

      try {
        await page.goto(baseUrl)
        await page.getByTestId('remote-login-key').fill(apiKey)
        await page.getByTestId('remote-login-submit').click()
        await page.getByTestId('bots-list').waitFor()

        // Select first bot so aria-current="page" and selected styles are exercised.
        await page.locator('[data-testid="bot-row"][data-bot-id="bot-pinned"] .rw-bot-row__btn').click()
        await expect
          .poll(() =>
            page
              .locator('[data-testid="bot-row"][data-bot-id="bot-pinned"] .rw-bot-row__btn')
              .getAttribute('aria-current'),
          )
          .toBe('page')

        // Pinned section omits redundant per-row pin icon
        const pinnedSection = page.locator('[data-testid="bot-group"][data-builtin-group="pinned"]')
        expect(await pinnedSection.getByTestId('bot-pin-indicator').count()).toBe(0)

        // Compact timestamps & tooltips
        const times = await page.evaluate(() =>
          Array.from(document.querySelectorAll('[data-testid="bot-row"]')).map((row) => {
            const t = row.querySelector('.rw-bot-row__time') as HTMLElement
            return {
              id: row.getAttribute('data-bot-id'),
              text: t?.textContent?.trim() ?? '',
              title: t?.getAttribute('title') ?? '',
            }
          }),
        )
        const timeById = new Map(times.map((t) => [t.id, t]))
        expect(timeById.get('bot-pinned')?.text).toBe('19m')
        expect(timeById.get('bot-cli-ok')?.text).toBe('22h')
        expect(timeById.get('bot-cli-down')?.text).toBe('7d')
        expect(timeById.get('bot-ungrouped')?.text).toBe('now')
        for (const t of times) {
          expect(t.title.length, `full timestamp tooltip for ${t.id}`).toBeGreaterThan(5)
        }

        // CLI badges: compact icon only, danger class when unavailable, full tooltip
        const cliMeta = await page.evaluate(() =>
          Array.from(document.querySelectorAll('[data-testid="bot-cli-badge"]')).map((el) => ({
            botId: el.closest('[data-testid="bot-row"]')?.getAttribute('data-bot-id'),
            text: el.textContent?.trim() ?? '',
            title: el.getAttribute('title') ?? '',
            unavailable: el.classList.contains('rw-bot-row__cli-icon--unavailable'),
          })),
        )
        expect(cliMeta.find((c) => c.botId === 'bot-cli-ok')).toMatchObject({
          text: '',
          unavailable: false,
        })
        expect(cliMeta.find((c) => c.botId === 'bot-cli-ok')?.title).toContain('gemini-2.5-pro')
        expect(cliMeta.find((c) => c.botId === 'bot-cli-down')).toMatchObject({
          text: '',
          unavailable: true,
        })
        expect(cliMeta.find((c) => c.botId === 'bot-cli-down')?.title).toContain('Antigravity binary not found')

        // Team indicator pill is on line 2 (inside .rw-bot-row__badges), NOT line 1 (.rw-bot-row__top)
        const teamPlacement = await page.evaluate(() => {
          const row = document.querySelector('[data-testid="bot-row"][data-bot-id="bot-pinned"]')!
          return {
            inTop: Boolean(row.querySelector('.rw-bot-row__top [data-testid="bot-row-team-indicator"]')),
            inBadges: Boolean(row.querySelector('.rw-bot-row__badges [data-testid="bot-row-team-indicator"]')),
          }
        })
        expect(teamPlacement).toEqual({ inTop: false, inBadges: true })

        // Verify matrix: widths [220, 320, 560] x zooms [80, 100, 150]
        const widths = [220, 320, 560] as const
        const zooms = [80, 100, 150] as const

        for (const zoom of zooms) {
          // Set zoom via Workspace & App menu (and verify indicator dot)
          await page.evaluate((z) => {
            window.localStorage.setItem('opengit.remote-web.zoom', String(z))
          }, zoom)
          await page.reload()
          await page.getByTestId('bots-list').waitFor()
          await expect.poll(() => page.evaluate(() => document.documentElement.dataset.zoom)).toBe(String(zoom))

          const indicatorCount = await page.getByTestId('remote-workspace-menu-indicator').count()
          expect(indicatorCount, `indicator dot at zoom ${zoom}%`).toBe(zoom === 100 ? 0 : 1)

          for (const width of widths) {
            await page.evaluate((w) => {
              const root = document.querySelector('.rw-root') as HTMLElement | null
              root?.style.setProperty('--rw-sidebar-width', `${w}px`)
            }, width)
            await page.waitForTimeout(30)

            const tag = `w=${width}@${zoom}%`
            const layout = await page.evaluate(() => {
              const rectOf = (el: Element | null): Box | null => {
                if (!el) return null
                const r = el.getBoundingClientRect()
                return { x: r.x, y: r.y, width: r.width, height: r.height }
              }
              const sidebar = document.querySelector('.rw-sidebar') as HTMLElement
              const topbar = document.querySelector('.rw-topbar--sidebar') as HTMLElement
              const title = document.querySelector('[data-testid="remote-sidebar-title"]') as HTMLElement
              const newBtn = document.querySelector('[data-testid="bots-new"]') as HTMLElement
              const newLabel = newBtn.querySelector('.rw-topbar__new-label') as HTMLElement
              const menuBtn = document.querySelector('[data-testid="remote-workspace-menu-toggle"]') as HTMLElement
              const topbarButtons = Array.from(topbar.querySelectorAll('button')).map((b) => b.getAttribute('data-testid'))

              const rows = Array.from(document.querySelectorAll('[data-testid="bot-row"]')).map((rowEl) => {
                const row = rowEl as HTMLElement
                const nameEl = row.querySelector('.rw-bot-row__name') as HTMLElement
                const cliEl = row.querySelector('[data-testid="bot-cli-badge"]') as HTMLElement | null
                const timeEl = row.querySelector('.rw-bot-row__time') as HTMLElement
                const previewEl = row.querySelector('.rw-bot-row__preview') as HTMLElement
                const badgesEl = row.querySelector('.rw-bot-row__badges') as HTMLElement | null
                const rowMenuEl = row.querySelector('[data-testid="bot-row-menu-btn"]') as HTMLElement | null
                return {
                  id: row.getAttribute('data-bot-id'),
                  scrollWidth: row.scrollWidth,
                  clientWidth: row.clientWidth,
                  nameWidth: nameEl.getBoundingClientRect().width,
                  nameEllipsis: getComputedStyle(nameEl).textOverflow,
                  previewWidth: previewEl.getBoundingClientRect().width,
                  previewEllipsis: getComputedStyle(previewEl).textOverflow,
                  rowMenuOffsetW: rowMenuEl?.offsetWidth ?? 0,
                  rowMenuOffsetH: rowMenuEl?.offsetHeight ?? 0,
                  boxes: {
                    name: rectOf(nameEl),
                    cli: rectOf(cliEl),
                    time: rectOf(timeEl),
                    preview: rectOf(previewEl),
                    badges: rectOf(badgesEl),
                    menu: rectOf(rowMenuEl),
                  },
                }
              })

              const sections = Array.from(document.querySelectorAll('[data-testid="bot-group"]')).map((sec) => {
                const chevron = sec.querySelector('.rw-bot-group__chevron')
                const name = sec.querySelector('[data-testid="bot-group-name"]')
                return {
                  id: sec.getAttribute('data-group-id'),
                  chevronX: chevron?.getBoundingClientRect().x ?? 0,
                  nameX: name?.getBoundingClientRect().x ?? 0,
                }
              })

              return {
                sidebarScrollW: sidebar.scrollWidth,
                sidebarClientW: sidebar.clientWidth,
                topbarScrollW: topbar.scrollWidth,
                topbarClientW: topbar.clientWidth,
                topbarButtons,
                titleText: title.textContent?.trim() ?? '',
                titleScrollW: title.scrollWidth,
                titleClientW: title.clientWidth,
                titleBox: rectOf(title)!,
                topbarBox: rectOf(topbar)!,
                newBtnOffsetW: newBtn.offsetWidth,
                newBtnOffsetH: newBtn.offsetHeight,
                newLabelDisplay: getComputedStyle(newLabel).display,
                menuBtnOffsetW: menuBtn.offsetWidth,
                menuBtnOffsetH: menuBtn.offsetHeight,
                rows,
                sections,
              }
            })

            // Header has ONLY + New and Workspace & App menu trigger
            expect(layout.topbarButtons, `${tag}: header button set`).toEqual([
              'bots-new',
              'remote-workspace-menu-toggle',
            ])
            // "Bots" is never clipped
            expect(layout.titleText, `${tag}: title text`).toBe('Bots')
            expect(layout.titleScrollW, `${tag}: title not clipped`).toBeLessThanOrEqual(layout.titleClientW + 1)
            expect(layout.titleBox.x + layout.titleBox.width, `${tag}: title inside topbar`).toBeLessThanOrEqual(
              layout.topbarBox.x + layout.topbarBox.width + 1,
            )
            // + New collapses below ~264px and stays >= 32x32px
            if (width <= 264) {
              expect(layout.newLabelDisplay, `${tag}: + New label collapsed`).toBe('none')
            } else {
              expect(layout.newLabelDisplay, `${tag}: + New label visible`).not.toBe('none')
            }
            expect(layout.newBtnOffsetW, `${tag}: + New min width`).toBeGreaterThanOrEqual(32)
            expect(layout.newBtnOffsetH, `${tag}: + New min height`).toBeGreaterThanOrEqual(32)
            expect(layout.menuBtnOffsetW, `${tag}: menu trigger min width`).toBeGreaterThanOrEqual(32)
            expect(layout.menuBtnOffsetH, `${tag}: menu trigger min height`).toBeGreaterThanOrEqual(32)

            // Zero horizontal overflow on sidebar and topbar
            expect(layout.sidebarScrollW, `${tag}: sidebar overflow`).toBeLessThanOrEqual(layout.sidebarClientW + 1)
            expect(layout.topbarScrollW, `${tag}: topbar overflow`).toBeLessThanOrEqual(layout.topbarClientW + 1)

            // Every row: zero overflow, readable name/preview with ellipsis, zero bounding-box overlaps
            for (const row of layout.rows) {
              expect(row.scrollWidth, `${tag} ${row.id}: row overflow`).toBeLessThanOrEqual(row.clientWidth + 1)
              expect(row.nameWidth, `${tag} ${row.id}: readable name width`).toBeGreaterThan(24)
              expect(row.nameEllipsis, `${tag} ${row.id}: name ellipsis`).toBe('ellipsis')
              expect(row.previewWidth, `${tag} ${row.id}: readable preview width`).toBeGreaterThan(16)
              expect(row.previewEllipsis, `${tag} ${row.id}: preview ellipsis`).toBe('ellipsis')
              expect(row.rowMenuOffsetW, `${tag} ${row.id}: row menu min width`).toBeGreaterThanOrEqual(32)
              expect(row.rowMenuOffsetH, `${tag} ${row.id}: row menu min height`).toBeGreaterThanOrEqual(32)

              const pairs: Array<[string, Box | null, string, Box | null]> = [
                ['name', row.boxes.name, 'cli', row.boxes.cli],
                ['name', row.boxes.name, 'time', row.boxes.time],
                ['cli', row.boxes.cli, 'time', row.boxes.time],
                ['name', row.boxes.name, 'menu', row.boxes.menu],
                ['time', row.boxes.time, 'menu', row.boxes.menu],
                ['preview', row.boxes.preview, 'badges', row.boxes.badges],
                ['preview', row.boxes.preview, 'menu', row.boxes.menu],
                ['badges', row.boxes.badges, 'menu', row.boxes.menu],
              ]
              for (const [k1, b1, k2, b2] of pairs) {
                if (b1 && b2) {
                  expect(boxesOverlap(b1, b2), `${tag} ${row.id}: ${k1} overlaps ${k2}`).toBe(false)
                }
              }
            }

            // Section headers share consistent left alignment (built-in and custom)
            expect(layout.sections.length).toBe(4)
            const baseChevronX = layout.sections[0].chevronX
            const baseNameX = layout.sections[0].nameX
            for (const sec of layout.sections) {
              expect(Math.abs(sec.chevronX - baseChevronX), `${tag} section ${sec.id} chevron alignment`).toBeLessThanOrEqual(1.5)
              expect(Math.abs(sec.nameX - baseNameX), `${tag} section ${sec.id} title alignment`).toBeLessThanOrEqual(1.5)
            }
          }
        }

        // Reset zoom back to 100% and default sidebar width for interaction checks
        await page.evaluate(() => {
          window.localStorage.setItem('opengit.remote-web.zoom', '100')
          const root = document.querySelector('.rw-root') as HTMLElement | null
          root?.style.setProperty('--rw-sidebar-width', '320px')
        })
        await page.reload()
        await page.getByTestId('bots-list').waitFor()

        // Desktop fine-pointer hover reveals ⋯ without shifting row content width
        const ungroupedRow = page.locator('[data-testid="bot-row"][data-bot-id="bot-ungrouped"]')
        const beforeHover = await ungroupedRow.evaluate((row) => {
          const content = row.querySelector('.rw-bot-row__content') as HTMLElement
          const btn = row.querySelector('[data-testid="bot-row-menu-btn"]') as HTMLElement
          return {
            contentWidth: content.getBoundingClientRect().width,
            btnOpacity: parseFloat(getComputedStyle(btn).opacity),
          }
        })
        expect(beforeHover.btnOpacity).toBe(0)

        await ungroupedRow.hover()
        await expect
          .poll(() =>
            ungroupedRow
              .getByTestId('bot-row-menu-btn')
              .evaluate((el) => parseFloat(getComputedStyle(el).opacity)),
          )
          .toBe(1)
        const afterHoverWidth = await ungroupedRow
          .locator('.rw-bot-row__content')
          .evaluate((el) => el.getBoundingClientRect().width)
        expect(Math.abs(afterHoverWidth - beforeHover.contentWidth)).toBeLessThanOrEqual(0.5)

        // Keyboard Tab stops per row <= 2 on desktop AND explicit :focus-visible outline
        const firstRow = page.locator('[data-testid="bot-row"][data-bot-id="bot-pinned"]')
        await firstRow.locator('.rw-bot-row__btn').focus()
        // Trigger keyboard focus-visible via Tab from preceding element
        await page.getByTestId('bot-group-collapse').first().focus()
        await page.keyboard.press('Tab') // -> firstRow .rw-bot-row__btn
        const tab1 = await page.evaluate(() => {
          const el = document.activeElement as HTMLElement
          const style = getComputedStyle(el)
          return {
            className: el.className,
            outlineStyle: style.outlineStyle,
            outlineWidth: parseFloat(style.outlineWidth),
          }
        })
        expect(tab1.className).toContain('rw-bot-row__btn')
        expect(tab1.outlineStyle).not.toBe('none')
        expect(tab1.outlineWidth).toBeGreaterThanOrEqual(2)

        await page.keyboard.press('Tab') // -> firstRow ⋯ menu button
        const tab2 = await page.evaluate(() => {
          const el = document.activeElement as HTMLElement
          const style = getComputedStyle(el)
          return {
            testId: el.getAttribute('data-testid'),
            outlineStyle: style.outlineStyle,
            outlineWidth: parseFloat(style.outlineWidth),
          }
        })
        expect(tab2.testId).toBe('bot-row-menu-btn')
        expect(tab2.outlineStyle).not.toBe('none')
        expect(tab2.outlineWidth).toBeGreaterThanOrEqual(2)
        await expect
          .poll(() =>
            firstRow.getByTestId('bot-row-menu-btn').evaluate((el) => parseFloat(getComputedStyle(el).opacity)),
          )
          .toBe(1)

        // Next Tab leaves firstRow completely (<= 2 tab stops per row!)
        await page.keyboard.press('Tab')
        const inFirstRowAfter2Tabs = await page.evaluate(() =>
          Boolean(document.activeElement?.closest('[data-testid="bot-row"][data-bot-id="bot-pinned"]')),
        )
        expect(inFirstRowAfter2Tabs).toBe(false)

        // Custom section drag handle & menu are idle-hidden, revealed on focus, and ArrowDown reorders sections!
        const engGroup = page.locator('[data-testid="bot-group"][data-group-id="grp-eng"]')
        const engGrip = engGroup.getByTestId('bot-group-drag-handle')
        expect(await engGrip.evaluate((el) => parseFloat(getComputedStyle(el).opacity))).toBe(0)
        await engGrip.focus()
        await expect.poll(() => engGrip.evaluate((el) => parseFloat(getComputedStyle(el).opacity))).toBe(1)
        await page.keyboard.press('ArrowDown')
        await expect
          .poll(() =>
            page.getByTestId('bot-group-name').evaluateAll((els) => els.map((e) => e.textContent?.trim())),
          )
          .toEqual(['Pinned', 'Operations', 'Engineering', 'Ungrouped'])

        await csp.assertZeroViolations()
      } finally {
        await context.close()
      }
    },
    90_000,
  )

  test(
    'viewport matrix (390x844 mobile, 768x1024 touch tablet), Workspace & App menu, unified row menu, live SSE badges, degraded guards, and zero CSP violations',
    async () => {
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-rw-192-flows-'))
      cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))

      const now = Date.now()
      const harness = createFakeBotsHarness({
        groups: [{ id: 'grp-work', name: 'Work', position: 0, collapsed: false, createdAt: now, updatedAt: now }],
        bots: [
          {
            id: 'bot-a',
            name: 'Alpha Coordinator Bot',
            parentBotId: null,
            groupId: 'grp-work',
            createdAt: now - 3600_000,
            updatedAt: now - 60_000,
            about: 'Alpha',
            model: null,
            resolvedModel: null,
            reasoningEffort: 'medium',
            settings: defaultBotSettings(),
            mcpServers: [],
            homeDir: dataDir,
            piSessionFile: 'chat-history.jsonl',
            greeted: true,
            lastMessage: 'Unread update waiting',
            lastMessageAt: now - 300_000,
            unread: 2,
            pinned: false,
            avatarKind: 'emoji',
            avatarColor: 'blue',
            avatarEmoji: '🤖',
            avatarImageVersion: null,
            busy: false,
            compacting: false,
            waitingApproval: false,
            queuedCount: 0,
            team: {
              teamId: 'bot-a',
              memberCount: 1,
              activeMemberCount: 0,
              latestSeq: 1,
              latestEventAt: now - 60_000,
              latestEventType: null,
              latestEventPreview: null,
            },
          },
          {
            id: 'bot-b',
            name: 'Beta Helper',
            parentBotId: null,
            groupId: null,
            createdAt: now - 7200_000,
            updatedAt: now - 120_000,
            about: 'Beta',
            model: null,
            resolvedModel: null,
            reasoningEffort: 'medium',
            settings: defaultBotSettings(),
            mcpServers: [],
            homeDir: dataDir,
            piSessionFile: 'chat-history.jsonl',
            greeted: true,
            lastMessage: 'Idle and ready',
            lastMessageAt: now - 600_000,
            unread: 0,
            pinned: false,
            avatarKind: 'emoji',
            avatarColor: 'green',
            avatarEmoji: '⚡',
            avatarImageVersion: null,
            busy: false,
            compacting: false,
            waitingApproval: false,
            queuedCount: 0,
            team: {
              teamId: 'bot-b',
              memberCount: 0,
              activeMemberCount: 0,
              latestSeq: 0,
              latestEventAt: null,
              latestEventType: null,
              latestEventPreview: null,
            },
          },
        ],
      })

      const server = createRemoteWebServer({
        dataDir: () => dataDir,
        bots: harness.api,
        getBotHomeDir: () => dataDir,
        eventBus: harness.eventBus,
        getProfileName: () => 'Personal Profile',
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
      const baseUrl = status.url!

      browser = await chromium.launch({ headless: true })

      // 1. Mobile 390x844 (including 150% zoom): zero per-row buttons, >=38px targets, bottom sheet menu, focus restore
      const mobileCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true })
      const mobilePage = await mobileCtx.newPage()
      const mobileCsp = await attachCspMonitor(mobilePage)
      try {
        await mobilePage.goto(baseUrl)
        await mobilePage.getByTestId('remote-login-key').fill(apiKey)
        await mobilePage.getByTestId('remote-login-submit').click()
        await mobilePage.getByTestId('bots-list').waitFor()

        expect(await mobilePage.getByTestId('bot-row-menu-btn').count()).toBe(0)
        expect(await mobilePage.locator('.rw-bot-row__actions').count()).toBe(0)

        const mobileChecks = await mobilePage.evaluate(() => {
          const newBtn = document.querySelector('[data-testid="bots-new"]') as HTMLElement
          const menuBtn = document.querySelector('[data-testid="remote-workspace-menu-toggle"]') as HTMLElement
          const grpToggle = document.querySelector('[data-testid="bot-group-collapse"]') as HTMLElement
          const grpOverflow = getComputedStyle(document.querySelector('[data-testid="bot-group"]') as HTMLElement).overflow
          const sidebar = document.querySelector('.rw-sidebar') as HTMLElement
          const topbar = document.querySelector('.rw-topbar--sidebar') as HTMLElement
          return {
            newW: newBtn.offsetWidth,
            newH: newBtn.offsetHeight,
            menuW: menuBtn.offsetWidth,
            menuH: menuBtn.offsetHeight,
            grpToggleH: grpToggle.offsetHeight,
            grpOverflow,
            sidebarOverflow: sidebar.scrollWidth > sidebar.clientWidth + 1,
            topbarOverflow: topbar.scrollWidth > topbar.clientWidth + 1,
          }
        })
        expect(mobileChecks.newW).toBeGreaterThanOrEqual(38)
        expect(mobileChecks.newH).toBeGreaterThanOrEqual(38)
        expect(mobileChecks.menuW).toBeGreaterThanOrEqual(38)
        expect(mobileChecks.menuH).toBeGreaterThanOrEqual(38)
        expect(mobileChecks.grpToggleH).toBeGreaterThanOrEqual(38)
        expect(mobileChecks.grpOverflow).toBe('visible')
        expect(mobileChecks.sidebarOverflow).toBe(false)
        expect(mobileChecks.topbarOverflow).toBe(false)

        // Open Workspace & App menu on mobile -> Escape restores focus to trigger
        await mobilePage.getByTestId('remote-workspace-menu-toggle').click()
        await mobilePage.getByTestId('remote-workspace-menu').waitFor()
        expect(await mobilePage.getByTestId('remote-profile-name').textContent()).toBe('Personal Profile')
        expect(await mobilePage.getByTestId('remote-push-status').textContent()).toBe('Off')

        // Zoom to 150% via menu and verify zero horizontal overflow on mobile sidebar/topbar/rows
        for (let i = 0; i < 5; i++) {
          await mobilePage.getByTestId('remote-zoom-in').click()
        }
        expect(await mobilePage.getByTestId('remote-zoom-value').textContent()).toBe('150%')
        await mobilePage.keyboard.press('Escape')
        await expect.poll(() => mobilePage.getByTestId('remote-workspace-menu').count()).toBe(0)
        expect(
          await mobilePage.evaluate(() => document.activeElement?.getAttribute('data-testid')),
        ).toBe('remote-workspace-menu-toggle')

        const mobileAt150 = await mobilePage.evaluate(() => {
          const sidebar = document.querySelector('.rw-sidebar') as HTMLElement
          const topbar = document.querySelector('.rw-topbar--sidebar') as HTMLElement
          const title = document.querySelector('[data-testid="remote-sidebar-title"]') as HTMLElement
          const rowsOverflow = Array.from(document.querySelectorAll('[data-testid="bot-row"]')).some(
            (r) => (r as HTMLElement).scrollWidth > (r as HTMLElement).clientWidth + 1,
          )
          return {
            docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
            sidebarOverflow: sidebar.scrollWidth > sidebar.clientWidth + 1,
            topbarOverflow: topbar.scrollWidth > topbar.clientWidth + 1,
            titleClipped: title.scrollWidth > title.clientWidth + 1,
            rowsOverflow,
          }
        })
        expect(mobileAt150).toEqual({
          docOverflow: false,
          sidebarOverflow: false,
          topbarOverflow: false,
          titleClipped: false,
          rowsOverflow: false,
        })
        await mobileCsp.assertZeroViolations()
      } finally {
        await mobileCtx.close()
      }

      // 2. Touch tablet 768x1024 (hover: none, pointer: coarse): subtly visible tappable ⋯ and section triggers, zero overflow at 150% zoom
      const tabletCtx = await browser.newContext({
        viewport: { width: 768, height: 1024 },
        hasTouch: true,
        isMobile: true,
      })
      const tabletPage = await tabletCtx.newPage()
      const tabletCsp = await attachCspMonitor(tabletPage)
      try {
        await tabletPage.goto(baseUrl)
        await tabletPage.getByTestId('remote-login-key').fill(apiKey)
        await tabletPage.getByTestId('remote-login-submit').click()
        await tabletPage.getByTestId('bots-list').waitFor()

        const tabletMetrics = await tabletPage.evaluate(() => {
          const rowBtn = document.querySelector('[data-testid="bot-row-menu-btn"]') as HTMLElement
          const grpBtn = document.querySelector('[data-testid="bot-group-menu"]') as HTMLElement
          const grpToggle = document.querySelector('[data-testid="bot-group-collapse"]') as HTMLElement
          return {
            rowBtnOpacity: parseFloat(getComputedStyle(rowBtn).opacity),
            rowBtnW: rowBtn.offsetWidth,
            rowBtnH: rowBtn.offsetHeight,
            grpBtnOpacity: parseFloat(getComputedStyle(grpBtn).opacity),
            grpBtnW: grpBtn.offsetWidth,
            grpBtnH: grpBtn.offsetHeight,
            grpToggleH: grpToggle.offsetHeight,
            docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
          }
        })
        expect(tabletMetrics.rowBtnOpacity).toBeGreaterThanOrEqual(0.5)
        expect(tabletMetrics.rowBtnW).toBeGreaterThanOrEqual(38)
        expect(tabletMetrics.rowBtnH).toBeGreaterThanOrEqual(38)
        expect(tabletMetrics.grpBtnOpacity).toBeGreaterThanOrEqual(0.5)
        expect(tabletMetrics.grpBtnW).toBeGreaterThanOrEqual(38)
        expect(tabletMetrics.grpBtnH).toBeGreaterThanOrEqual(38)
        expect(tabletMetrics.grpToggleH).toBeGreaterThanOrEqual(38)
        expect(tabletMetrics.docOverflow).toBe(false)

        // Tap ⋯ on Alpha -> Mark as read clears unread badge & restores focus
        const alphaRow = tabletPage.locator('[data-testid="bot-row"][data-bot-id="bot-a"]')
        await alphaRow.getByTestId('bot-row-menu-btn').tap()
        await tabletPage.getByTestId('bot-row-context-menu').waitFor()
        expect(await tabletPage.getByTestId('bot-context-team').textContent()).toContain('(1)')
        expect(await tabletPage.getByTestId('bot-context-members').textContent()).toContain('(1)')
        await tabletPage.getByTestId('bot-context-mark-read').tap()
        await expect.poll(() => alphaRow.getByTestId('bot-unread-badge').count()).toBe(0)

        // Zoom to 150% on tablet -> zero overflow
        await tabletPage.getByTestId('remote-workspace-menu-toggle').tap()
        for (let i = 0; i < 5; i++) {
          await tabletPage.getByTestId('remote-zoom-in').tap()
        }
        await tabletPage.keyboard.press('Escape')
        expect(
          await tabletPage.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1),
        ).toBe(false)
        await tabletCsp.assertZeroViolations()
      } finally {
        await tabletCtx.close()
      }

      // 3. Desktop 1280x800: right-click parity, Escape focus restore, live SSE badge updates, Skill Library active state, degraded DB guards
      const deskCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } })
      const deskPage = await deskCtx.newPage()
      const deskCsp = await attachCspMonitor(deskPage)
      try {
        await deskPage.goto(baseUrl)
        await deskPage.getByTestId('remote-login-key').fill(apiKey)
        await deskPage.getByTestId('remote-login-submit').click()
        await deskPage.getByTestId('bots-list').waitFor()

        // Live SSE update: push unread + queued + active tasks onto Beta -> badges render live
        harness.bots[1].unread = 5
        harness.bots[1].queuedCount = 2
        harness.bots[1].activeTasks = { activeCount: 1, waitingCount: 1, runningCount: 0, topTasks: [] }
        harness.emitList()

        const betaRow = deskPage.locator('[data-testid="bot-row"][data-bot-id="bot-b"]')
        await expect.poll(() => betaRow.getByTestId('bot-unread-badge').textContent()).toBe('5')
        expect(await betaRow.getByTestId('bot-queued-badge').textContent()).toContain('2')
        expect(await betaRow.getByTestId('bot-active-tasks-badge').textContent()).toContain('1')

        // Right-click opens unified menu -> Mark as read present; Escape restores focus
        await betaRow.click({ button: 'right' })
        await deskPage.getByTestId('bot-row-context-menu').waitFor()
        expect(await deskPage.getByTestId('bot-context-mark-read').isVisible()).toBe(true)
        await deskPage.keyboard.press('Escape')
        await expect.poll(() => deskPage.getByTestId('bot-row-context-menu').count()).toBe(0)

        // Open via ⋯ button -> Escape restores focus to ⋯ button
        await betaRow.getByTestId('bot-row-menu-btn').click()
        await deskPage.getByTestId('bot-row-context-menu').waitFor()
        await deskPage.keyboard.press('Escape')
        await expect.poll(() => deskPage.getByTestId('bot-row-context-menu').count()).toBe(0)
        expect(
          await deskPage.evaluate(() => ({
            testId: document.activeElement?.getAttribute('data-testid'),
            botId: document.activeElement?.closest('[data-testid="bot-row"]')?.getAttribute('data-bot-id'),
          })),
        ).toEqual({ testId: 'bot-row-menu-btn', botId: 'bot-b' })

        // Skill Library shows active state in Workspace & App menu when open
        await deskPage.getByTestId('remote-workspace-menu-toggle').click()
        await deskPage.getByTestId('bots-open-skill-library').click()
        await deskPage.getByTestId('skill-library-view').waitFor()
        await deskPage.getByTestId('remote-workspace-menu-toggle').click()
        expect(await deskPage.getByTestId('bots-open-skill-library').getAttribute('data-active')).toBe('true')
        expect(await deskPage.getByTestId('bots-open-skill-library').getAttribute('aria-current')).toBe('page')
        await deskPage.keyboard.press('Escape')

        // Degraded DB mode disables + New and New section consistently
        harness.setDegraded({ reason: 'corrupt', message: 'Database corrupted' })
        await deskPage.getByTestId('bots-degraded-banner').waitFor()
        expect(await deskPage.getByTestId('bots-new').isDisabled()).toBe(true)
        await deskPage.getByTestId('remote-workspace-menu-toggle').click()
        expect(await deskPage.getByTestId('bot-new-section').isDisabled()).toBe(true)
        await deskPage.keyboard.press('Escape')

        await deskCsp.assertZeroViolations()
      } finally {
        await deskCtx.close()
      }
    },
    90_000,
  )

  test(
    'expandable sub-bot groups (#227, #253) pass width (220/320/560) x zoom (80/100/150) matrix in both collapsed and expanded states with plain expanded groups, flush full-width rows, parent-avatar-aligned sub-bot avatars (20px narrow / 32px default), zero overlaps, zero overflow, and zero CSP violations',
    async () => {
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-rw-227-matrix-'))
      cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))

      const now = Date.now()
      const makeBot = (overrides: Partial<BotSummary>): BotSummary => ({
        id: 'bot-default',
        name: 'Default Bot',
        parentBotId: null,
        groupId: null,
        createdAt: now - 3600_000,
        updatedAt: now - 60_000,
        about: 'Test bot',
        model: null,
        resolvedModel: null,
        reasoningEffort: 'medium',
        settings: defaultBotSettings(),
        mcpServers: [],
        homeDir: dataDir,
        piSessionFile: 'chat-history.jsonl',
        greeted: true,
        lastMessage: 'Latest assistant message preview that truncates cleanly with ellipsis',
        lastMessageAt: now - 120_000,
        unread: 0,
        pinned: false,
        avatarKind: 'emoji',
        avatarColor: 'blue',
        avatarEmoji: '🤖',
        avatarImageVersion: null,
        busy: false,
        compacting: false,
        waitingApproval: false,
        queuedCount: 0,
        ...overrides,
      })

      const harness = createFakeBotsHarness({
        groups: [{ id: 'grp-eng', name: 'Engineering', position: 0, collapsed: false, createdAt: now, updatedAt: now }],
        bots: [
          makeBot({
            id: 'bot-lead',
            name: 'Production Incident Commander & Lead',
            pinned: true,
            groupId: 'grp-eng',
            unread: 2,
            queuedCount: 1,
            activeTasks: { activeCount: 1, waitingCount: 1, runningCount: 0, topTasks: [] },
            team: {
              teamId: 'bot-lead',
              memberCount: 2,
              activeMemberCount: 1,
              latestSeq: 5,
              latestEventAt: now - 60_000,
              latestEventType: null,
              latestEventPreview: null,
            },
          }),
          makeBot({
            id: 'bot-sub-busy',
            name: 'Release Verification Sub-Bot Worker',
            parentBotId: 'bot-lead',
            busy: true,
            unread: 3,
            queuedCount: 1,
            backend: 'cli-agent',
            cliHarnessId: 'antigravity',
            cliModel: 'gemini-2.5-pro',
            cliHarnessAvailable: true,
            lastMessageAt: now - 30_000,
          }),
          makeBot({
            id: 'bot-sub-wait',
            name: 'Security Approval Helper Bot',
            parentBotId: 'bot-lead',
            waitingApproval: true,
            unread: 1,
            lastMessageAt: now - 90_000,
          }),
        ],
      })

      const server = createRemoteWebServer({
        dataDir: () => dataDir,
        bots: harness.api,
        getBotHomeDir: () => dataDir,
        eventBus: harness.eventBus,
        getProfileName: () => 'Matrix Profile',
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
      const baseUrl = status.url!

      browser = await chromium.launch({ headless: true })
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
      const page = await context.newPage()
      const csp = await attachCspMonitor(page)

      try {
        await page.goto(baseUrl)
        await page.getByTestId('remote-login-key').fill(apiKey)
        await page.getByTestId('remote-login-submit').click()
        await page.getByTestId('bots-list').waitFor()

        const widths = [220, 320, 560] as const
        const zooms = [80, 100, 150] as const

        for (const zoom of zooms) {
          await page.evaluate((z) => {
            window.localStorage.setItem('opengit.remote-web.zoom', String(z))
          }, zoom)
          await page.reload()
          await page.getByTestId('bots-list').waitFor()
          await expect.poll(() => page.evaluate(() => document.documentElement.dataset.zoom)).toBe(String(zoom))

          for (const expanded of [false, true]) {
            const toggle = page.locator('[data-testid="bot-row"][data-bot-id="bot-lead"]').getByTestId('bot-row-expand-toggle')
            const curExpanded = (await toggle.getAttribute('aria-expanded')) === 'true'
            if (curExpanded !== expanded) {
              await toggle.click()
              await expect.poll(() => toggle.getAttribute('aria-expanded')).toBe(String(expanded))
            }

            for (const width of widths) {
              await page.evaluate((w) => {
                const root = document.querySelector('.rw-root') as HTMLElement | null
                root?.style.setProperty('--rw-sidebar-width', `${w}px`)
              }, width)
              await page.waitForTimeout(25)

              const tag = `w=${width}@${zoom}% expanded=${expanded}`
              const layout = await page.evaluate(() => {
                const rectOf = (el: Element | null): Box | null => {
                  if (!el) return null
                  const r = el.getBoundingClientRect()
                  return { x: r.x, y: r.y, width: r.width, height: r.height }
                }
                const sidebar = document.querySelector('.rw-sidebar') as HTMLElement
                const parentGroup = document.querySelector(
                  '[data-testid="bot-parent-group"][data-parent-bot-id="bot-lead"]',
                ) as HTMLElement
                const parentGroupStyle = getComputedStyle(parentGroup)
                const rows = Array.from(document.querySelectorAll('[data-testid="bot-row"]')).map((rowEl) => {
                  const row = rowEl as HTMLElement
                  const btnEl = row.querySelector('.rw-bot-row__btn') as HTMLElement
                  const avatarEl = row.querySelector('.rw-avatar') as HTMLElement
                  const expandEl = row.querySelector('[data-testid="bot-row-expand-toggle"]') as HTMLElement | null
                  const nameEl = row.querySelector('.rw-bot-row__name') as HTMLElement
                  const cliEl = row.querySelector('[data-testid="bot-cli-badge"]') as HTMLElement | null
                  const timeEl = row.querySelector('.rw-bot-row__time') as HTMLElement
                  const previewEl = row.querySelector('.rw-bot-row__preview') as HTMLElement
                  const badgesEl = row.querySelector('.rw-bot-row__badges') as HTMLElement | null
                  const rowMenuEl = row.querySelector('[data-testid="bot-row-menu-btn"]') as HTMLElement | null
                  const avatarRect = avatarEl.getBoundingClientRect()
                  const rowRect = row.getBoundingClientRect()
                  return {
                    id: row.getAttribute('data-bot-id'),
                    isSub: row.getAttribute('data-sub-bot') === 'true',
                    paddingLeft: parseFloat(getComputedStyle(row).paddingLeft),
                    btnPaddingLeft: parseFloat(getComputedStyle(btnEl).paddingLeft),
                    rowX: rowRect.x,
                    rowWidth: rowRect.width,
                    avatarX: avatarRect.x,
                    avatarCenter: avatarRect.x + avatarRect.width / 2,
                    scrollWidth: row.scrollWidth,
                    clientWidth: row.clientWidth,
                    nameWidth: nameEl.getBoundingClientRect().width,
                    previewWidth: previewEl.getBoundingClientRect().width,
                    boxes: {
                      expand: rectOf(expandEl),
                      avatar: rectOf(avatarEl),
                      name: rectOf(nameEl),
                      cli: rectOf(cliEl),
                      time: rectOf(timeEl),
                      preview: rectOf(previewEl),
                      badges: rectOf(badgesEl),
                      menu: rectOf(rowMenuEl),
                    },
                  }
                })
                return {
                  sidebarScrollW: sidebar.scrollWidth,
                  sidebarClientW: sidebar.clientWidth,
                  parentGroupBg: parentGroupStyle.backgroundColor,
                  parentGroupBoxShadow: parentGroupStyle.boxShadow,
                  rows,
                }
              })

              expect(layout.sidebarScrollW, `${tag}: sidebar overflow`).toBeLessThanOrEqual(layout.sidebarClientW + 1)
              expect(layout.parentGroupBg, `${tag}: plain expanded/collapsed parent group bg`).toBe('rgba(0, 0, 0, 0)')
              expect(layout.parentGroupBoxShadow, `${tag}: no parent group inset accent bar`).toBe('none')
              const leadRow = layout.rows.find((r) => r.id === 'bot-lead')!
              const expectedSubBtnPaddingLeft = width <= 280 ? 20 : 32
              for (const row of layout.rows) {
                expect(row.scrollWidth, `${tag} ${row.id}: row overflow`).toBeLessThanOrEqual(row.clientWidth + 1)
                expect(row.nameWidth, `${tag} ${row.id}: name readable`).toBeGreaterThan(20)
                expect(row.previewWidth, `${tag} ${row.id}: preview readable`).toBeGreaterThan(12)
                if (row.isSub) {
                  expect(row.paddingLeft, `${tag} ${row.id}: flush list-item zero left padding`).toBe(0)
                  expect(row.btnPaddingLeft, `${tag} ${row.id}: responsive chevron-gutter btn padding-left`).toBe(
                    expectedSubBtnPaddingLeft,
                  )
                  expect(Math.abs(row.rowX - leadRow.rowX), `${tag} ${row.id}: flush X with parent`).toBeLessThanOrEqual(1)
                  expect(
                    Math.abs(row.rowWidth - leadRow.rowWidth),
                    `${tag} ${row.id}: full-width row matching parent`,
                  ).toBeLessThanOrEqual(1)
                  expect(
                    Math.abs(row.avatarX - leadRow.avatarX),
                    `${tag} ${row.id}: avatar X aligns with parent avatar`,
                  ).toBeLessThanOrEqual(1)
                  expect(
                    Math.abs(row.avatarCenter - leadRow.avatarCenter),
                    `${tag} ${row.id}: avatar center aligns with parent avatar`,
                  ).toBeLessThanOrEqual(1)
                }
                const pairs: Array<[string, Box | null, string, Box | null]> = [
                  ['expand', row.boxes.expand, 'avatar', row.boxes.avatar],
                  ['expand', row.boxes.expand, 'name', row.boxes.name],
                  ['expand', row.boxes.expand, 'preview', row.boxes.preview],
                  ['avatar', row.boxes.avatar, 'name', row.boxes.name],
                  ['avatar', row.boxes.avatar, 'preview', row.boxes.preview],
                  ['name', row.boxes.name, 'cli', row.boxes.cli],
                  ['name', row.boxes.name, 'time', row.boxes.time],
                  ['name', row.boxes.name, 'menu', row.boxes.menu],
                  ['preview', row.boxes.preview, 'badges', row.boxes.badges],
                  ['badges', row.boxes.badges, 'menu', row.boxes.menu],
                ]
                for (const [k1, b1, k2, b2] of pairs) {
                  if (b1 && b2) {
                    expect(boxesOverlap(b1, b2), `${tag} ${row.id}: ${k1} overlaps ${k2}`).toBe(false)
                  }
                }
              }
            }
          }
        }

        await csp.assertZeroViolations()
      } finally {
        await context.close()
      }
    },
    90_000,
  )
})
