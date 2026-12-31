/**
 * End-to-end tests for flat event-sourced Bot Channels (#166) and shared Bot chat
 * transcript rendering in the read-only participant transcript drawer (#179):
 * - Sub-bots hidden from Desktop Bots list and Remote Web Bots list
 * - Opening a root bot's Channel sub-view from header and row entry point
 * - Participant roster (owner + direct sub-bots with status), live message/lifecycle/settle events
 * - Search and message vs lifecycle filters
 * - Participant read-only transcript drawer reusing BotTranscriptItem + botStore pipeline
 *   (origin-bot bubbles, Markdown, collapsible tool cards with full output, attachments/image preview,
 *   pinned display indicators, read-only pending approval status, pagination, live updates,
 *   #178 cleared-transcript sync, narrow layout, and zero composer/mutating controls)
 * - Individual sub-bot delete confirmation retaining channel history + bot.left + left participant state
 * - Root bot delete confirmation stating sub-bot count and cascading deletion
 */
import { existsSync, mkdirSync, promises as fs, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chromium, type Browser } from 'playwright-core'
import { afterEach, describe, expect, test } from 'vitest'
import type { AgentModelInfo } from '../src/shared/agentChat'
import { defaultBotSettings } from '../src/shared/bots'
import type { AiBackend } from '../src/main/aiBackend'
import { createBotsApi } from '../src/main/bots'
import { openBotsDb } from '../src/main/botsDb'
import { createEventBus } from '../src/main/events'
import { createRemoteWebServer } from '../src/main/remoteWebServer'
import { cleanupFixtures, createFixture } from './fixture'
import { AI_KEY, buildDir, configureAi, launchApp, openBotsWindow, type LaunchedApp } from './harness'

const require = createRequire(import.meta.url)

// Valid 1x1 PNG image for attachment preview lightbox testing in the drawer.
const TINY_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

let app: LaunchedApp | null = null
let browser: Browser | null = null
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  await browser?.close()
  browser = null
  await app?.close()
  app = null
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  await cleanupFixtures()
})

interface RecordedChatRequest {
  system: string
  messages: Array<{ role: string; text: string }>
  lastUser: string
  tools: string[]
}

type FakeAiReply =
  | string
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

async function startMultiTurnAi(reply: (req: RecordedChatRequest) => FakeAiReply) {
  const requests: RecordedChatRequest[] = []
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += String(chunk)
    })
    req.on('end', () => {
      if (req.method === 'GET' && req.url?.endsWith('/models')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'stand-in', object: 'model' }] }))
        return
      }
      const parsed = JSON.parse(raw) as {
        messages?: Array<{ role?: string; content?: unknown }>
        tools?: Array<{ function?: { name?: string }; name?: string }>
        stream?: boolean
      }
      const msgs = (parsed.messages ?? []).map((m) => ({
        role: m.role ?? '',
        text: extractText(m.content),
      }))
      const system = msgs
        .filter((m) => m.role === 'system' || m.role === 'developer')
        .map((m) => m.text)
        .join('\n')
      const userMsgs = msgs.filter((m) => m.role === 'user')
      const tools = (parsed.tools ?? [])
        .map((t) => t.function?.name ?? t.name ?? '')
        .filter((name): name is string => Boolean(name))
      const record: RecordedChatRequest = {
        system,
        messages: msgs,
        lastUser: userMsgs.at(-1)?.text ?? '',
        tools,
      }
      requests.push(record)
      const rawReply = reply(record)
      const answer: Exclude<FakeAiReply, string> =
        typeof rawReply === 'string' ? { type: 'text', text: rawReply } : rawReply

      if (parsed.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        if (answer.type === 'tool_call') {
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
                          id: answer.id,
                          type: 'function',
                          function: { name: answer.name, arguments: JSON.stringify(answer.args) },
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
          return
        }
        res.end(
          [
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: answer.text }, finish_reason: null }] })}\n\n`,
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
            'data: [DONE]\n\n',
          ].join(''),
        )
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          id: 'stand-in',
          choices: [{ message: { role: 'assistant', content: answer.type === 'text' ? answer.text : '' }, finish_reason: 'stop' }],
        }),
      )
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}

describe('Bots: flat event-sourced teams (Desktop & Remote Web E2E)', () => {
  test('hides sub-bots from Desktop Bots list, supports solo and populated teams, streams live team events, opens debug transcript drawer, and confirms team member & leader cascade deletes', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# bot teams demo\n')
      f.commit('Initial', '2026-12-20T10:00:00Z')
    })
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bot-teams-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    let toolSeq = 0
    const analystOfferedToolSets: string[][] = []
    const ownerOfferedToolSets: string[][] = []
    let ownerSawAnalystReplyViaReadTeam = false
    let analystCalledRead = false
    let analystResponded = false
    const LONG_ANALYST_REPLY = `ANALYST_TEAM_REPLY_42: ${'checklist-item '.repeat(12)}all release gates verified.`
    const endpoint = await startMultiTurnAi((req) => {
      const last = req.messages.at(-1)
      if (req.system.includes('You are "Team Leader"')) {
        ownerOfferedToolSets.push([...req.tools])
        if (last?.role === 'tool' && last.text.includes('ANALYST_TEAM_REPLY_42')) {
          ownerSawAnalystReplyViaReadTeam = true
        }
        if (req.lastUser.includes('ANALYST_TEAM_REPLY_42')) {
          if (last?.role === 'tool') {
            if (last.text.includes('Closed team message')) {
              return 'Leader acknowledged Analyst completion.'
            }
            toolSeq++
            return {
              type: 'tool_call',
              id: `call-owner-close-${toolSeq}`,
              name: 'respond_to_team_message',
              args: { noResponse: true },
            }
          }
          toolSeq++
          return {
            type: 'tool_call',
            id: `call-owner-read-${toolSeq}`,
            name: 'read_team',
            args: {},
          }
        }
        if (req.lastUser.includes('Call read_team')) {
          if (last?.role === 'tool') {
            return 'Leader noted team settle.'
          }
          toolSeq++
          return {
            type: 'tool_call',
            id: `call-owner-settle-read-${toolSeq}`,
            name: 'read_team',
            args: {},
          }
        }
        if (last?.role === 'tool') {
          return 'Dispatched multi-mention to Analyst and Scribe.'
        }
        if (req.lastUser.includes('Ask Analyst')) {
          toolSeq++
          return {
            type: 'tool_call',
            id: `call-mention-${toolSeq}`,
            name: 'post_team_message',
            args: {
              text: '@Analyst @Scribe TEAM_TASK_TOKEN_77: review release checklist.',
            },
          }
        }
        if (req.lastUser.includes('Post announcement')) {
          toolSeq++
          return {
            type: 'tool_call',
            id: `call-announce-${toolSeq}`,
            name: 'post_team_message',
            args: {
              text: 'ZERO_MENTION_ANNOUNCEMENT: release window starts now.',
            },
          }
        }
        if (req.lastUser.includes('Broadcast to team')) {
          toolSeq++
          return {
            type: 'tool_call',
            id: `call-broadcast-${toolSeq}`,
            name: 'post_team_message',
            args: {
              text: '@all BROADCAST_TOKEN_241: sync before deploy.',
            },
          }
        }
      }
      if (req.system.includes('You are "Analyst"')) {
        analystOfferedToolSets.push([...req.tools])
        if (req.lastUser.includes('BROADCAST_TOKEN_241') && last?.role !== 'tool') {
          toolSeq++
          return {
            type: 'tool_call',
            id: `call-resp-analyst-broadcast-${toolSeq}`,
            name: 'respond_to_team_message',
            args: { noResponse: true },
          }
        }
        if (req.lastUser.includes('TEAM_TASK_TOKEN_77')) {
          if (!analystCalledRead) {
            analystCalledRead = true
            toolSeq++
            return {
              type: 'tool_call',
              id: `call-read-${toolSeq}`,
              name: 'read_team',
              args: {},
            }
          }
          if (!analystResponded) {
            analystResponded = true
            toolSeq++
            return {
              type: 'tool_call',
              id: `call-resp-analyst-${toolSeq}`,
              name: 'respond_to_team_message',
              args: { text: LONG_ANALYST_REPLY },
            }
          }
          return 'PRIVATE_ANALYST_SCRATCHPAD_NEVER_LEAK'
        }
      }
      if (req.system.includes('You are "Scribe"')) {
        if (
          (req.lastUser.includes('TEAM_TASK_TOKEN_77') || req.lastUser.includes('BROADCAST_TOKEN_241')) &&
          last?.role !== 'tool'
        ) {
          toolSeq++
          return {
            type: 'tool_call',
            id: `call-resp-scribe-${toolSeq}`,
            name: 'respond_to_team_message',
            args: { noResponse: true },
          }
        }
        return 'PRIVATE_SCRIBE_SCRATCHPAD_NEVER_LEAK'
      }
      return 'Idle.'
    })
    cleanups.push(() => endpoint.close())

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    const { page, electron } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, endpoint.url, 'stand-in', 'openai', AI_KEY)

    // Create leader first and verify solo-team Team view & low-clutter Bots list pill before adding members!
    const createdOwner = (await page.evaluate(() =>
      window.opengit.invoke('bots.create', [{ name: 'Team Leader', about: 'Coordinates team members.' }]),
    )) as { ok: boolean; value: { id: string; homeDir: string } }
    expect(createdOwner.ok).toBe(true)
    const ownerId = createdOwner.value.id

    const botsPage = await openBotsWindow(app, { trigger: 'tab-bar' })
    await botsPage.getByTestId('bots-list').waitFor()
    const ownerRow = botsPage.locator(`[data-testid="bot-row"][data-bot-id="${ownerId}"]`)
    await ownerRow.waitFor()
    // Solo leader has zero members and no unseen activity -> list pill stays low-clutter (absent)
    expect(await ownerRow.getByTestId('bot-row-team-indicator').count()).toBe(0)
    // Clicking solo leader -> Team sub-view is messages-only (zero roster/deleted-toggle/drawer DOM)
    await ownerRow.click()
    await botsPage.getByTestId('bot-team-toggle').click()
    await botsPage.getByTestId('bot-team-view').waitFor()
    expect(await botsPage.getByTestId('bot-team-participants').count()).toBe(0)
    expect(await botsPage.getByTestId('bot-team-show-deleted-toggle').count()).toBe(0)
    expect(await botsPage.getByTestId('bot-team-transcript-drawer').count()).toBe(0)
    await botsPage.getByTestId('bot-team-back').click()
    await botsPage.getByTestId('bot-chat-title').getByText('Team Leader').waitFor()

    // Solo leader Members view reachable from all 3 Desktop entry points:
    // (a) Header toolbar toggle (`bot-members-toggle`), (b) top bot menu (`bot-menu`), (c) parent row (`bot-row-members-btn` + right-click context menu).
    await botsPage.getByTestId('bot-members-toggle').click()
    await botsPage.getByTestId('bot-members-view').waitFor()
    expect(await botsPage.getByTestId('bot-team-participants').textContent()).toContain('Members (1)')
    expect(await botsPage.getByTestId('bot-team-participants').textContent()).toContain('Team leader')
    expect(await botsPage.getByTestId('bot-team-show-deleted-toggle').count()).toBe(0)
    await botsPage.getByTestId('bot-team-empty-members').waitFor()
    expect(await botsPage.getByTestId('bot-team-empty-members').textContent()).toContain('No team members yet')
    // Back from Members returns to Team, and Back from Team returns to Chat (`Chat <- Team <- Members`).
    await botsPage.getByTestId('bot-members-back').click()
    await botsPage.getByTestId('bot-team-view').waitFor()
    await botsPage.getByTestId('bot-team-back').click()
    await botsPage.getByTestId('bot-chat-title').getByText('Team Leader').waitFor()

    // Entry point (b): top bot menu (`bot-menu` -> Members)
    await botsPage.getByTestId('bot-menu').click()
    await botsPage.getByRole('menuitem', { name: /^Members$/ }).click()
    await botsPage.getByTestId('bot-members-view').waitFor()
    await botsPage.getByTestId('bot-members-toggle').click()
    await botsPage.getByTestId('bot-chat-title').getByText('Team Leader').waitFor()

    // Entry point (c): parent row hover action (`bot-row-members-btn`) and right-click context menu (`Members`)
    await ownerRow.hover()
    await ownerRow.getByTestId('bot-row-members-btn').click()
    await botsPage.getByTestId('bot-members-view').waitFor()
    await botsPage.getByTestId('bot-members-toggle').click()
    await ownerRow.click({ button: 'right' })
    await botsPage.getByRole('menuitem', { name: /^Members$/ }).click()
    await botsPage.getByTestId('bot-members-view').waitFor()
    await botsPage.getByTestId('bot-members-toggle').click()

    // Add 2 direct team members via IPC
    const createdAnalyst = (await page.evaluate(
      (pid: string) =>
        window.opengit.invoke('bots.create', [{ name: 'Analyst', about: 'Checks releases.', parentBotId: pid }]),
      ownerId,
    )) as { ok: boolean; value: { id: string; homeDir: string } }
    expect(createdAnalyst.ok).toBe(true)
    const analystId = createdAnalyst.value.id

    const createdScribe = (await page.evaluate(
      (pid: string) =>
        window.opengit.invoke('bots.create', [{ name: 'Scribe', about: 'Writes notes.', parentBotId: pid }]),
      ownerId,
    )) as { ok: boolean; value: { id: string; homeDir: string } }
    expect(createdScribe.ok).toBe(true)
    const scribeId = createdScribe.value.id

    // 1. Desktop Bots list shows ONLY top-level Team Leader; team members are hidden from list rows.
    await expect.poll(() => ownerRow.getByTestId('bot-row-team-indicator').textContent()).toContain('Team (2)')
    expect(await botsPage.getByTestId('bot-row').count()).toBe(1)
    expect(await botsPage.locator(`[data-testid="bot-row"][data-bot-id="${analystId}"]`).count()).toBe(0)
    expect(await botsPage.locator(`[data-testid="bot-row"][data-bot-id="${scribeId}"]`).count()).toBe(0)

    // 2. Open leader chat and trigger an @mention to Analyst -> live team message + settle event.
    await ownerRow.click()
    await botsPage.getByTestId('bot-chat-title').getByText('Team Leader').waitFor()
    await botsPage.getByTestId('bot-input').fill('Ask Analyst to check release')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Leader acknowledged Analyst completion.' }).waitFor({
      timeout: 15_000,
    })

    // Verify both leader and team member have canonical team tools (and NEVER legacy channel tool names!) + direct messaging tools.
    expect(ownerSawAnalystReplyViaReadTeam).toBe(true)
    expect(ownerOfferedToolSets.length).toBeGreaterThan(0)
    expect(ownerOfferedToolSets[0]).toContain('post_team_message')
    expect(ownerOfferedToolSets[0]).toContain('respond_to_team_message')
    expect(ownerOfferedToolSets[0]).toContain('read_team')
    expect(ownerOfferedToolSets[0]).toContain('get_team_event')
    expect(ownerOfferedToolSets[0]).toContain('search_team')
    expect(ownerOfferedToolSets[0]).not.toContain('post_channel_message')
    expect(ownerOfferedToolSets[0]).toContain('message_bot')
    expect(ownerOfferedToolSets[0]).toContain('respond_to_message')

    expect(analystOfferedToolSets.length).toBeGreaterThan(0)
    for (const offered of analystOfferedToolSets) {
      expect(offered).toContain('message_bot')
      expect(offered).toContain('respond_to_message')
      expect(offered).toContain('post_team_message')
      expect(offered).toContain('respond_to_team_message')
      expect(offered).toContain('read_team')
      expect(offered).toContain('get_team_event')
      expect(offered).toContain('search_team')
      expect(offered).not.toContain('post_channel_message')
    }

    // Also post a zero-recipient announcement to verify 0-mention UI rendering!
    await botsPage.getByTestId('bot-input').fill('Post announcement now')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage
      .getByTestId('bot-message-assistant')
      .filter({ hasText: 'Dispatched multi-mention to Analyst and Scribe.' })
      .nth(1)
      .waitFor({ timeout: 15_000 })

    // Also post an @all broadcast to verify distinct broadcast badge & accessible expanded-recipient details (#241)!
    await botsPage.getByTestId('bot-input').fill('Broadcast to team now')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage
      .getByTestId('bot-message-assistant')
      .filter({ hasText: 'Dispatched multi-mention to Analyst and Scribe.' })
      .nth(2)
      .waitFor({ timeout: 15_000 })

    const sqlite = require('node:sqlite') as {
      DatabaseSync: new (file: string) => {
        prepare: (sql: string) => { all: (...args: unknown[]) => Array<Record<string, unknown>> }
        close: () => void
      }
    }
    const checkDb = new sqlite.DatabaseSync(path.join(userDataDir, 'bots.sqlite'))
    try {
      const ownerRows = checkDb.prepare('SELECT role, payload FROM bot_messages WHERE bot_id = ?').all(ownerId)
      expect(ownerRows.some((r) => String(r.payload).includes('sub-bot-settle'))).toBe(false)
      // Private scratchpad text NEVER leaked into bot.turn.settled!
      const settleRows = checkDb
        .prepare("SELECT payload FROM bot_team_events WHERE team_id = ? AND type = 'bot.turn.settled'")
        .all(ownerId)
      expect(settleRows.length).toBeGreaterThanOrEqual(1)
      for (const row of settleRows) {
        expect(String(row.payload)).not.toContain('PRIVATE_ANALYST_SCRATCHPAD_NEVER_LEAK')
        expect(String(row.payload)).not.toContain('PRIVATE_SCRIBE_SCRATCHPAD_NEVER_LEAK')
      }
    } finally {
      checkDb.close()
    }

    // 3. Unseen Team activity dot is preserved when opening Members (never calls markTeamViewed), and cleared only when viewing Team.
    await expect.poll(() => botsPage.getByTestId('bot-team-activity-dot').count()).toBe(1)
    await botsPage.getByTestId('bot-members-toggle').click()
    await botsPage.getByTestId('bot-members-view').waitFor()
    expect(await botsPage.getByTestId('bot-team-activity-dot').count()).toBe(1)

    // Members roster lists Leader + Analyst + Scribe; Show deleted bots toggle is absent when no deleted bots exist.
    const roster = botsPage.getByTestId('bot-team-participants')
    await expect.poll(() => roster.getByTestId('bot-team-participant').count()).toBe(3)
    expect(await roster.textContent()).toContain('Members (3)')
    expect(await roster.textContent()).toContain('Team leader')
    expect(await roster.textContent()).toContain('Team member')
    expect(await roster.getByTestId('bot-team-show-deleted-toggle').count()).toBe(0)
    expect(await roster.textContent()).toContain('Team Leader')
    expect(await roster.textContent()).toContain('Analyst')
    expect(await roster.textContent()).toContain('Scribe')
    expect(await roster.getByTestId('team-participant-slug').allTextContents()).toEqual([
      '@team-leader',
      '@analyst',
      '@scribe',
    ])
    expect(await botsPage.locator('[data-testid="bot-members-view"] [style]').count()).toBe(0)

    // Navigating Back from Members opens the messages-only Team sub-view and clears the unseen activity dot.
    await botsPage.getByTestId('bot-members-back').click()
    await botsPage.getByTestId('bot-team-view').waitFor()
    await expect.poll(() => botsPage.getByTestId('bot-team-activity-dot').count()).toBe(0)
    expect(await botsPage.getByTestId('bot-team-readonly-badge').textContent()).toContain('Read-only')
    expect(await botsPage.locator('[data-testid="bot-team-view"] [style]').count()).toBe(0)
    // Team sub-view is messages-only: zero participant roster, deleted toggle, or transcript drawer DOM.
    expect(await botsPage.getByTestId('bot-team-participants').count()).toBe(0)
    expect(await botsPage.getByTestId('bot-team-show-deleted-toggle').count()).toBe(0)
    expect(await botsPage.getByTestId('bot-team-transcript-drawer').count()).toBe(0)

    // Chronological event stream renders multi-mention post (@analyst + @scribe), reply context (#replyToSeq + preview),
    // zero-mention announcement (0 mention chips), and lifecycle-only bot.turn.settled.
    const stream = botsPage.getByTestId('bot-team-events')
    await stream.locator('[data-testid="bot-team-event"][data-event-type="message.posted"]').first().waitFor()
    await stream.locator('[data-testid="bot-team-event"][data-event-type="bot.turn.settled"]').first().waitFor()
    const multiMentionEvent = stream
      .locator('[data-testid="bot-team-event"][data-event-type="message.posted"]')
      .filter({ hasText: 'TEAM_TASK_TOKEN_77', hasNotText: 'ANALYST_TEAM_REPLY_42' })
    await multiMentionEvent.waitFor()
    expect(await multiMentionEvent.textContent()).toContain('@team-leader')
    expect(await multiMentionEvent.getByTestId('bot-team-mention').allTextContents()).toEqual([
      '@analyst',
      '@scribe',
    ])

    const replyEvent = stream
      .locator('[data-testid="bot-team-event"][data-event-type="message.posted"]')
      .filter({ hasText: 'ANALYST_TEAM_REPLY_42' })
    await replyEvent.waitFor()
    const replyCtx = replyEvent.getByTestId('bot-team-reply-context')
    await replyCtx.waitFor()
    expect(await replyCtx.textContent()).toContain('@team-leader')
    expect(await replyCtx.textContent()).toContain('TEAM_TASK_TOKEN_77')

    const zeroMentionEvent = stream
      .locator('[data-testid="bot-team-event"][data-event-type="message.posted"]')
      .filter({ hasText: 'ZERO_MENTION_ANNOUNCEMENT' })
    await zeroMentionEvent.waitFor()
    expect(await zeroMentionEvent.getByTestId('bot-team-mention').count()).toBe(0)

    // Verify @all broadcast renders distinct badge, literal @all text, and accessible expanded-recipient disclosure (#241).
    const broadcastEvent = stream
      .locator('[data-testid="bot-team-event"][data-event-type="message.posted"]')
      .filter({ hasText: 'BROADCAST_TOKEN_241' })
    await broadcastEvent.waitFor()
    expect(await broadcastEvent.getAttribute('data-mention-all')).toBe('true')
    const broadcastBadge = broadcastEvent.getByTestId('bot-team-broadcast-badge')
    await broadcastBadge.waitFor()
    expect(await broadcastBadge.textContent()).toContain('@all')
    expect(await broadcastBadge.textContent()).toContain('2 members')
    expect(await broadcastBadge.getAttribute('aria-label')).toContain('@analyst')
    expect(await broadcastBadge.getAttribute('aria-label')).toContain('@scribe')
    expect(await broadcastEvent.getByTestId('bot-team-event-text').textContent()).toContain('@all')
    await broadcastEvent.getByTestId('bot-team-broadcast-recipients-toggle').click()
    const expandedMentions = await broadcastEvent.getByTestId('bot-team-mention').allTextContents()
    expect(expandedMentions.some((t) => t.includes('@analyst'))).toBe(true)
    expect(expandedMentions.some((t) => t.includes('@scribe'))).toBe(true)
    expect(await botsPage.locator('[data-testid="bot-team-view"] [style]').count()).toBe(0)

    // 4. Filter messages vs lifecycle & search.
    await botsPage.getByTestId('bot-team-filter-messages').click()
    await expect
      .poll(() => stream.locator('[data-testid="bot-team-event"][data-event-type="bot.joined"]').count())
      .toBe(0)
    expect(await stream.locator('[data-testid="bot-team-event"][data-event-type="message.posted"]').count()).toBe(4)

    await botsPage.getByTestId('bot-team-filter-lifecycle').click()
    await expect
      .poll(() => stream.locator('[data-testid="bot-team-event"][data-event-type="message.posted"]').count())
      .toBe(0)
    expect(await stream.locator('[data-testid="bot-team-event"][data-event-type="bot.joined"]').count()).toBeGreaterThanOrEqual(3)

    await botsPage.getByTestId('bot-team-filter-all').click()
    await botsPage.getByTestId('bot-team-search').fill('TEAM_TASK_TOKEN_77')
    await expect.poll(() => stream.getByTestId('bot-team-event').count()).toBeGreaterThanOrEqual(1)
    await botsPage.getByTestId('bot-team-search').fill('')
    await expect.poll(() => stream.getByTestId('bot-team-event').count()).toBeGreaterThanOrEqual(5)

    // 5. Switch to Members -> clicking Analyst opens its individual read-only transcript drawer using the shared Bot chat row UI.
    await botsPage.getByTestId('bot-members-toggle').click()
    await botsPage.getByTestId('bot-members-view').waitFor()
    const analystParticipant = botsPage.locator(`[data-testid="bot-team-participant"][data-bot-id="${analystId}"]`)
    await analystParticipant.locator('button.og-bots__team-participant-btn').click()
    const drawer = botsPage.getByTestId('bot-team-transcript-drawer')
    await drawer.waitFor()
    expect(await drawer.getByTestId('bot-team-drawer-name').textContent()).toBe('Analyst')
    expect(await drawer.getAttribute('aria-label')).toBe('Transcript for Analyst')
    await drawer.getByTestId('bot-message-assistant').filter({ hasText: 'PRIVATE_ANALYST_SCRATCHPAD_NEVER_LEAK' }).waitFor()
    // Shared Bot chat row primitives render instead of legacy debug markup.
    expect(await drawer.getByTestId('bot-team-drawer-item').count()).toBe(0)
    expect(await drawer.locator('[data-testid="bot-message-user"][data-origin="bot"]').count()).toBeGreaterThanOrEqual(1)
    expect(await drawer.getByTestId('bot-origin-avatar').count()).toBeGreaterThanOrEqual(1)
    expect(await drawer.getByTestId('bot-message-origin').first().textContent()).toContain('from Team Leader')
    expect(await drawer.getByTestId('bot-copy-btn').count()).toBeGreaterThanOrEqual(1)
    // Shared collapsible tool card expands to show tool output.
    const drawerTool = drawer.getByTestId('bot-tool').first()
    await drawerTool.waitFor()
    await drawerTool.locator('button.og-chat__tool-head').click()
    await drawerTool.getByTestId('bot-tool-output').waitFor()
    // Read-only mode suppresses composer and mutating controls.
    expect(await drawer.getByTestId('bot-composer').count()).toBe(0)
    expect(await drawer.getByTestId('bot-pin-btn').count()).toBe(0)
    expect(await drawer.getByTestId('bot-quote-btn').count()).toBe(0)
    expect(await drawer.getByTestId('bot-approval').count()).toBe(0)
    expect((await drawer.textContent()) ?? '').not.toContain('message_bot')
    // Pressing Escape closes the drawer without leaving the Members page!
    await botsPage.keyboard.press('Escape')
    await expect.poll(() => botsPage.getByTestId('bot-team-transcript-drawer').count()).toBe(0)
    expect(await botsPage.getByTestId('bot-members-view').isVisible()).toBe(true)

    // 6. Deleting an individual team member (Analyst) asks confirmation, removes its home, appends bot.left,
    // hides Analyst from the Members roster by default behind the local "Show deleted bots" toggle, and retains team activity history.
    await analystParticipant.getByTestId('team-member-delete').click()
    const subDeleteDialog = botsPage.getByRole('dialog')
    await subDeleteDialog.waitFor()
    expect(await subDeleteDialog.textContent()).toContain('Delete team member "Analyst"?')
    expect(await subDeleteDialog.textContent()).toContain('Team activity history will be retained')
    await subDeleteDialog.getByRole('button', { name: 'Delete team member' }).click()

    await expect.poll(() => existsSync(createdAnalyst.value.homeDir)).toBe(false)
    // Deleted team member is hidden by default; Members count stays live-only; toggle appears OFF with deleted count.
    await expect.poll(() => analystParticipant.count()).toBe(0)
    await expect.poll(() => roster.getByTestId('bot-team-participant').count()).toBe(2)
    expect(await roster.textContent()).toContain('Members (2)')
    const showDeletedToggle = roster.getByTestId('bot-team-show-deleted-toggle')
    await showDeletedToggle.waitFor()
    expect(await showDeletedToggle.getAttribute('aria-pressed')).toBe('false')
    expect(await showDeletedToggle.textContent()).toBe('Show deleted bots (1)')
    const desktopListId = await showDeletedToggle.getAttribute('aria-controls')
    expect(desktopListId).toBeTruthy()
    expect(await roster.locator(`ul[id="${desktopListId}"]`).count()).toBe(1)

    // Historical message, deleted mention indicator, and bot.left remain readable on the messages-only Team view.
    await botsPage.getByTestId('bot-members-back').click()
    await botsPage.getByTestId('bot-team-view').waitFor()
    await stream.locator('[data-testid="bot-team-event"][data-event-type="bot.left"]').waitFor()
    expect(await stream.textContent()).toContain('TEAM_TASK_TOKEN_77')
    expect(
      await multiMentionEvent
        .locator(`[data-testid="bot-team-mention"][data-bot-id="${analystId}"]`)
        .getAttribute('data-deleted'),
    ).toBe('true')
    // Return to Members to exercise deleted-bots toggle & team-switch reset.
    await botsPage.getByTestId('bot-members-toggle').click()
    await botsPage.getByTestId('bot-members-view').waitFor()
    await showDeletedToggle.waitFor()

    // Toggling ON reveals Analyst appended after live participants as a disabled Left row without member actions.
    await showDeletedToggle.click()
    expect(await showDeletedToggle.getAttribute('aria-pressed')).toBe('true')
    expect(await showDeletedToggle.textContent()).toBe('Show deleted bots (1)')
    expect(await roster.textContent()).toContain('Members (2)')
    await expect.poll(() => roster.getByTestId('bot-team-participant').count()).toBe(3)
    await analystParticipant.waitFor()
    expect(await analystParticipant.getAttribute('data-status')).toBe('left')
    expect(await analystParticipant.locator('button.og-bots__team-participant-btn').isDisabled()).toBe(true)
    expect(await analystParticipant.getByTestId('team-member-open').count()).toBe(0)
    expect(await analystParticipant.getByTestId('team-member-delete').count()).toBe(0)
    expect(await roster.getByTestId('bot-team-participant').last().getAttribute('data-bot-id')).toBe(analystId)

    // Keyboard activation (Space / Enter) toggles cleanly.
    await showDeletedToggle.focus()
    await botsPage.keyboard.press('Space')
    expect(await showDeletedToggle.getAttribute('aria-pressed')).toBe('false')
    await expect.poll(() => analystParticipant.count()).toBe(0)
    await botsPage.keyboard.press('Enter')
    expect(await showDeletedToggle.getAttribute('aria-pressed')).toBe('true')
    await analystParticipant.waitFor()

    // Switching directly to a second root bot's Team (and back, A -> B -> A) resets the toggle OFF without unmounting.
    const secondTeamSetup = (await page.evaluate(async () => {
      const owner2 = (await window.opengit.invoke('bots.create', [
        { name: 'Second Leader', about: 'Second team.' },
      ])) as { ok: boolean; value: { id: string } }
      const ghostSub = (await window.opengit.invoke('bots.create', [
        { name: 'Ghost Sub', about: 'Temporary member.', parentBotId: owner2.value.id },
      ])) as { ok: boolean; value: { id: string } }
      await window.opengit.invoke('bots.delete', [ghostSub.value.id])
      return { owner2Id: owner2.value.id, ghostSubId: ghostSub.value.id }
    })) as { owner2Id: string; ghostSubId: string }

    const owner2Row = botsPage.locator(`[data-testid="bot-row"][data-bot-id="${secondTeamSetup.owner2Id}"]`)
    await owner2Row.waitFor()
    // Warm cache for Team B Members first, then switch back to A, turn toggle ON, and test cached A -> B -> A.
    await owner2Row.getByTestId('bot-row-members-btn').click({ force: true })
    await expect
      .poll(() => botsPage.getByTestId('bot-members-view').getAttribute('data-team-id'))
      .toBe(secondTeamSetup.owner2Id)
    expect(await showDeletedToggle.getAttribute('aria-pressed')).toBe('false')
    expect(
      await botsPage.locator(`[data-testid="bot-team-participant"][data-bot-id="${secondTeamSetup.ghostSubId}"]`).count(),
    ).toBe(0)

    const owner1Row = botsPage.locator(`[data-testid="bot-row"][data-bot-id="${ownerId}"]`)
    await owner1Row.getByTestId('bot-row-members-btn').click({ force: true })
    await expect.poll(() => botsPage.getByTestId('bot-members-view').getAttribute('data-team-id')).toBe(ownerId)
    expect(await showDeletedToggle.getAttribute('aria-pressed')).toBe('false')
    await showDeletedToggle.click()
    expect(await showDeletedToggle.getAttribute('aria-pressed')).toBe('true')
    await analystParticipant.waitFor()

    // Direct switch Team A (ON) -> cached Team B -> Team A: both B and A start OFF.
    await owner2Row.getByTestId('bot-row-members-btn').click({ force: true })
    await expect
      .poll(() => botsPage.getByTestId('bot-members-view').getAttribute('data-team-id'))
      .toBe(secondTeamSetup.owner2Id)
    expect(await showDeletedToggle.getAttribute('aria-pressed')).toBe('false')
    expect(
      await botsPage.locator(`[data-testid="bot-team-participant"][data-bot-id="${secondTeamSetup.ghostSubId}"]`).count(),
    ).toBe(0)

    await owner1Row.getByTestId('bot-row-members-btn').click({ force: true })
    await expect.poll(() => botsPage.getByTestId('bot-members-view').getAttribute('data-team-id')).toBe(ownerId)
    expect(await showDeletedToggle.getAttribute('aria-pressed')).toBe('false')
    expect(await analystParticipant.count()).toBe(0)

    // Clean up helper root bot before verifying final root deletion.
    await page.evaluate((id: string) => window.opengit.invoke('bots.delete', [id]), secondTeamSetup.owner2Id)

    // Verify narrow dedicated Bots window (360px) wraps Members & Team cleanly with zero horizontal overflow.
    const botsBw = await electron.browserWindow(botsPage)
    const prevBounds = await botsBw.evaluate((w) => w.getBounds())
    await botsBw.evaluate((w) => w.setSize(360, 720))
    await expect.poll(() => botsPage.evaluate(() => window.innerWidth)).toBeLessThanOrEqual(420)
    await showDeletedToggle.click()
    await analystParticipant.waitFor()
    const narrowMembersOverflow = await botsPage.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
    expect(narrowMembersOverflow).toBeLessThanOrEqual(1)
    await botsPage.getByTestId('bot-members-back').click()
    await botsPage.getByTestId('bot-team-view').waitFor()
    const narrowTeamOverflow = await botsPage.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
    expect(narrowTeamOverflow).toBeLessThanOrEqual(1)
    await botsBw.evaluate((w, b) => w.setSize(b.width, b.height), prevBounds)

    // 7. Deleting the root leader asks confirmation explicitly stating how many team members (1 remaining: Scribe) will be deleted, and cascades deletion.
    await botsPage.getByTestId('bot-delete').click()
    const rootDeleteDialog = botsPage.getByRole('dialog')
    await rootDeleteDialog.waitFor()
    expect(await rootDeleteDialog.textContent()).toContain('1 team member')
    await rootDeleteDialog.getByRole('button', { name: 'Delete bot' }).click()

    await expect.poll(() => existsSync(createdOwner.value.homeDir)).toBe(false)
    await expect.poll(() => existsSync(createdScribe.value.homeDir)).toBe(false)
    await expect.poll(() => botsPage.getByTestId('bot-row').count()).toBe(0)
  })

  test('hides team members from Remote Web Bots list, renders solo & populated Team views, streams bots:team SSE, and shows cascaded team member count in root delete confirmation', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-remote-channels-e2e-'))
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))

    const TEST_MODEL: AgentModelInfo = {
      provider: 'standin',
      providerName: 'Stand-in',
      id: 'stand-in',
      name: 'Stand-in Model',
      images: false,
    }
    const fakeBackend: AiBackend = {
      async listCatalogProviders() { return [] },
      async listAvailableModels() { return [TEST_MODEL] },
      async listChatModels() { return [TEST_MODEL] },
      async resolveModel() { return TEST_MODEL },
      async complete() { throw new Error('unused') },
      async runReadOnlyTask() { throw new Error('unused') },
      async syncSettings() {},
      async createChatSession() { throw new Error('unused') },
      shutdown() {},
    }

    const eventBus = createEventBus()
    const botsMgr = createBotsApi({
      backend: fakeBackend,
      dataDir: () => dir,
      eventBus,
    })

    const owner = await botsMgr.api.create({ name: 'Remote Owner', about: 'Top-level.' })
    const sub1 = await botsMgr.api.create({ name: 'Hidden Worker 1', about: 'Sub 1.', parentBotId: owner.id })
    const sub2 = await botsMgr.api.create({ name: 'Hidden Worker 2', about: 'Sub 2.', parentBotId: owner.id })
    const owner2 = await botsMgr.api.create({ name: 'Remote Owner 2', about: 'Second top-level.' })
    const owner2Sub = await botsMgr.api.create({ name: 'Other Deleted Sub', about: 'Temp.', parentBotId: owner2.id })
    await botsMgr.api.delete(owner2Sub.id)

    const server = createRemoteWebServer({
      bots: botsMgr.api,
      getBotHomeDir: (id) => botsMgr.getBotContext(id)?.homeDir ?? null,
      eventBus,
      dataDir: () => dir,
      webDistDir: path.join(buildDir, 'remote-web'),
      initialSettings: { enabled: true, port: 0 },
      allowEphemeralPort: true,
    })
    cleanups.push(async () => {
      await server.close()
      await botsMgr.shutdown()
      eventBus.dispose()
    })

    const status = await server.start()
    const { apiKey } = await server.api.generateApiKey()
    const baseUrl = status.url!

    browser = await chromium.launch({ headless: true })
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
    const page = await context.newPage()
    const cspViolations: string[] = []
    const pageErrors: string[] = []
    page.on('pageerror', (err) => pageErrors.push(err.message))
    page.on('console', (msg) => {
      if (msg.type() === 'error' && /Content Security Policy|CSP/i.test(msg.text())) {
        cspViolations.push(msg.text())
      }
    })
    await page.goto(baseUrl)
    await page.getByTestId('remote-login-key').fill(apiKey)
    await page.getByTestId('remote-login-submit').click()
    await page.getByTestId('bots-list').waitFor()

    // Only top-level owners render in the Remote Web Bots list; all sub-bots are hidden.
    await expect.poll(() => page.getByTestId('bot-row').count()).toBe(2)
    expect(await page.locator(`[data-testid="bot-row"][data-bot-id="${owner.id}"]`).count()).toBe(1)
    expect(await page.locator(`[data-testid="bot-row"][data-bot-id="${owner2.id}"]`).count()).toBe(1)
    expect(await page.locator(`[data-testid="bot-row"][data-bot-id="${sub1.id}"]`).count()).toBe(0)
    expect(await page.locator(`[data-testid="bot-row"][data-bot-id="${sub2.id}"]`).count()).toBe(0)
    expect(await page.locator(`[data-testid="bot-row"][data-bot-id="${owner2Sub.id}"]`).count()).toBe(0)

    // Root bot delete confirmation in Remote Web explicitly states that 2 team members will be deleted.
    const row = page.locator(`[data-testid="bot-row"][data-bot-id="${owner.id}"]`)
    await row.getByTestId('bot-row-menu-btn').click()
    await page.getByTestId('bot-row-context-menu').waitFor()
    await page.getByTestId('bot-context-delete').click()
    const dialog = page.getByTestId('confirm-dialog')
    await dialog.waitFor()
    expect(await dialog.textContent()).toContain('2 team members')
    await dialog.getByTestId('confirm-cancel').click()

    // Seed 0-mention, multi-mention, and reply events (including local paths to verify Remote Web sanitization)
    const remoteDb = botsMgr.getDb()!
    const zeroEv = remoteDb.appendTeamEvent({
      teamId: owner.id,
      type: 'message.posted',
      actorBotId: owner.id,
      payload: {
        senderBotId: owner.id,
        senderNameAtSend: 'Remote Owner',
        mentions: [],
        text: 'REMOTE_ZERO_MENTION_NOTE',
      },
      at: Date.now() + 10,
    })
    const multiEv = remoteDb.appendTeamEvent({
      teamId: owner.id,
      type: 'message.posted',
      actorBotId: owner.id,
      payload: {
        senderBotId: owner.id,
        senderNameAtSend: 'Remote Owner',
        mentions: [
          { botId: sub1.id, nameAtSend: 'Hidden Worker 1' },
          { botId: sub2.id, nameAtSend: 'Hidden Worker 2' },
        ],
        text: '@"Hidden Worker 1" @"Hidden Worker 2" check /Users/alice/private/build.log',
      },
      at: Date.now() + 20,
    })
    remoteDb.appendTeamEvent({
      teamId: owner.id,
      type: 'message.posted',
      actorBotId: sub1.id,
      payload: {
        senderBotId: sub1.id,
        senderNameAtSend: 'Hidden Worker 1',
        mentions: [],
        replyToSeq: multiEv.seq,
        replyToAuthorBotId: owner.id,
        replyToAuthorNameAtSend: 'Remote Owner',
        replyToPreview: 'check /Users/alice/private/build.log',
        text: 'REMOTE_REPLY_BODY inspected /Users/alice/private/build.log cleanly.',
      },
      at: Date.now() + 30,
    })

    // Open leader chat and switch to Team sub-view in Remote Web.
    await row.click()
    await page.getByTestId('bot-team-toggle').click()
    await page.getByTestId('bot-team-view').waitFor()
    const rwStream = page.getByTestId('bot-team-events')

    const rwZero = rwStream.locator(`[data-testid="bot-team-event"][data-seq="${zeroEv.seq}"]`)
    await rwZero.waitFor()
    expect(await rwZero.getByTestId('bot-team-mention').count()).toBe(0)

    const rwMulti = rwStream.locator(`[data-testid="bot-team-event"][data-seq="${multiEv.seq}"]`)
    await rwMulti.waitFor()
    expect(await rwMulti.textContent()).toContain('@remote-owner')
    expect(await rwMulti.getByTestId('bot-team-mention').allTextContents()).toEqual([
      '@hidden-worker-1',
      '@hidden-worker-2',
    ])

    const rwReply = rwStream
      .locator('[data-testid="bot-team-event"][data-event-type="message.posted"]')
      .filter({ hasText: 'REMOTE_REPLY_BODY' })
    await rwReply.waitFor()
    const rwReplyCtx = rwReply.getByTestId('bot-team-reply-context')
    await rwReplyCtx.waitFor()
    expect(await rwReplyCtx.textContent()).toContain(`#${multiEv.seq}`)
    expect(await rwReplyCtx.textContent()).toContain('@remote-owner')
    // Local filesystem paths must be stripped in both body and replyToPreview!
    expect(await rwStream.textContent()).not.toContain('/Users/alice/private')

    // Live SSE team event renders multi-mention + reply context without manual refresh!
    const liveReplyEv = remoteDb.appendTeamEvent({
      teamId: owner.id,
      type: 'message.posted',
      actorBotId: sub2.id,
      payload: {
        senderBotId: sub2.id,
        senderNameAtSend: 'Hidden Worker 2',
        mentions: [{ botId: sub1.id, nameAtSend: 'Hidden Worker 1' }],
        replyToSeq: zeroEv.seq,
        replyToAuthorBotId: owner.id,
        replyToAuthorNameAtSend: 'Remote Owner',
        replyToPreview: 'REMOTE_ZERO_MENTION_NOTE',
        text: 'LIVE_SSE_REPLY_TOKEN @hidden-worker-1 confirmed.',
      },
      at: Date.now() + 40,
    })
    eventBus.publish('bot.team', {
      teamId: owner.id,
      event: liveReplyEv,
      latestSeq: liveReplyEv.seq,
    })
    const rwLive = rwStream.locator(`[data-testid="bot-team-event"][data-seq="${liveReplyEv.seq}"]`)
    await rwLive.waitFor({ timeout: 10_000 })
    expect(await rwLive.getByTestId('bot-team-reply-context').textContent()).toContain(`#${zeroEv.seq}`)
    expect(await rwLive.getByTestId('bot-team-mention').allTextContents()).toEqual(['@hidden-worker-1'])

    // Team view is messages-only (zero roster/deleted-toggle DOM) while keeping participant-backed attribution & mentions.
    expect(await page.getByTestId('bot-team-participants').count()).toBe(0)
    expect(await page.getByTestId('bot-team-show-deleted-toggle').count()).toBe(0)

    // Switch to Members via inline header toggle (`bot-members-toggle`); also verify solo/owner-only bot reaches Members from header.
    await page.getByTestId('bot-members-toggle').click()
    await page.getByTestId('bot-members-view').waitFor()

    // Show deleted bots toggle is absent before any member is deleted on Remote Owner.
    const rwRoster = page.getByTestId('bot-team-participants')
    await expect.poll(() => rwRoster.getByTestId('bot-team-participant').count()).toBe(3)
    expect(await rwRoster.textContent()).toContain('Members (3)')
    expect(await rwRoster.textContent()).toContain('Team leader')
    expect(await rwRoster.textContent()).toContain('Team member')
    expect(await rwRoster.getByTestId('team-participant-slug').allTextContents()).toEqual([
      '@remote-owner',
      '@hidden-worker-1',
      '@hidden-worker-2',
    ])
    expect(await page.locator('[data-testid="bot-members-view"] [style]').count()).toBe(0)
    expect(await rwRoster.getByTestId('bot-team-show-deleted-toggle').count()).toBe(0)

    // Delete sub1 via UI delete button in Remote Web Members roster.
    const rwSub1Row = rwRoster.locator(`[data-testid="bot-team-participant"][data-bot-id="${sub1.id}"]`)
    await rwSub1Row.getByTestId('team-member-delete').click()
    const rwDelDialog = page.getByTestId('confirm-dialog')
    await rwDelDialog.waitFor()
    await rwDelDialog.getByTestId('confirm-ok').click()

    // Deleted sub1 is hidden by default, live count is 2, toggle appears OFF with (1).
    await expect.poll(() => rwSub1Row.count()).toBe(0)
    await expect.poll(() => rwRoster.getByTestId('bot-team-participant').count()).toBe(2)
    expect(await rwRoster.textContent()).toContain('Members (2)')
    const rwToggle = rwRoster.getByTestId('bot-team-show-deleted-toggle')
    await rwToggle.waitFor()
    expect(await rwToggle.getAttribute('aria-pressed')).toBe('false')
    expect(await rwToggle.textContent()).toBe('Show deleted bots (1)')

    // Navigating Back from Members returns to messages-only Team where bot.left, sanitized previews, and deleted mention chips remain readable.
    await page.getByTestId('bot-members-back').click()
    await page.getByTestId('bot-team-view').waitFor()
    await rwStream.locator('[data-testid="bot-team-event"][data-event-type="bot.left"]').waitFor({ timeout: 10_000 })
    expect(await rwStream.textContent()).toContain('REMOTE_REPLY_BODY')
    expect(await rwStream.textContent()).not.toContain('/Users/alice/private')
    expect(
      await rwMulti.locator(`[data-testid="bot-team-mention"][data-bot-id="${sub1.id}"]`).getAttribute('data-deleted'),
    ).toBe('true')

    // Re-open Members via BotOverflowSheet (`bot-menu-members`) to exercise deleted toggle & concurrent deletion.
    await page.getByTestId('bot-menu').click()
    await page.getByTestId('bot-menu-members').click()
    await page.getByTestId('bot-members-view').waitFor()
    await rwToggle.waitFor()

    // Toggle ON reveals sub1 as a disabled Left row without action buttons.
    await rwToggle.click()
    expect(await rwToggle.getAttribute('aria-pressed')).toBe('true')
    expect(await rwRoster.textContent()).toContain('Members (2)')
    await rwSub1Row.waitFor()
    expect(await rwSub1Row.getAttribute('data-status')).toBe('left')
    expect(await rwSub1Row.locator('button.rw-team__participant-btn').isDisabled()).toBe(true)
    expect(await rwSub1Row.getByTestId('team-member-open').count()).toBe(0)
    expect(await rwSub1Row.getByTestId('team-member-delete').count()).toBe(0)

    // Concurrent server-side deletion of sub2 while toggle is ON keeps toggle ON, increments count to (2),
    // and lists deleted members newest-left-first (sub2 before sub1) after live leader.
    await botsMgr.api.delete(sub2.id)
    await expect.poll(() => rwToggle.textContent(), { timeout: 10_000 }).toBe('Show deleted bots (2)')
    expect(await rwToggle.getAttribute('aria-pressed')).toBe('true')
    expect(await rwRoster.textContent()).toContain('Members (1)')
    await expect.poll(() => rwRoster.getByTestId('bot-team-participant').count()).toBe(3)
    const revealedIds = await rwRoster
      .getByTestId('bot-team-participant')
      .evaluateAll((els) => els.map((el) => el.getAttribute('data-bot-id')))
    expect(revealedIds).toEqual([owner.id, sub2.id, sub1.id])

    // Toggling OFF hides both deleted rows immediately and displays solo empty-members copy!
    await rwToggle.click()
    expect(await rwToggle.getAttribute('aria-pressed')).toBe('false')
    await expect.poll(() => rwRoster.getByTestId('bot-team-participant').count()).toBe(1)
    await page.getByTestId('bot-team-empty-members').waitFor()
    expect(await page.getByTestId('bot-team-empty-members').textContent()).toContain('No team members yet')

    // Solo/owner-only bot still exposes inline `bot-members-toggle` in the desktop header!
    expect(await page.getByTestId('bot-members-toggle').isVisible()).toBe(true)

    // Toggling ON then switching teams via BotRowActionMenu (`bot-context-members`: owner -> owner2 -> owner) resets toggle OFF on every switch.
    await rwToggle.click()
    expect(await rwToggle.getAttribute('aria-pressed')).toBe('true')
    const owner2Row = page.locator(`[data-testid="bot-row"][data-bot-id="${owner2.id}"]`)
    await owner2Row.getByTestId('bot-row-menu-btn').click()
    await page.getByTestId('bot-row-context-menu').waitFor()
    await page.getByTestId('bot-context-members').click()
    await expect.poll(() => page.getByTestId('bot-members-view').getAttribute('data-team-id')).toBe(owner2.id)
    expect(await rwToggle.getAttribute('aria-pressed')).toBe('false')
    expect(
      await rwRoster.locator(`[data-testid="bot-team-participant"][data-bot-id="${owner2Sub.id}"]`).count(),
    ).toBe(0)

    await row.getByTestId('bot-row-menu-btn').click()
    await page.getByTestId('bot-row-context-menu').waitFor()
    await page.getByTestId('bot-context-members').click()
    await expect.poll(() => page.getByTestId('bot-members-view').getAttribute('data-team-id')).toBe(owner.id)
    expect(await rwToggle.getAttribute('aria-pressed')).toBe('false')
    expect(await rwRoster.getByTestId('bot-team-participant').count()).toBe(1)

    // Mobile viewport (390x844): verify touch-friendly toggle target height (>=44px) and zero horizontal overflow on Members & Team (OFF and ON).
    await page.setViewportSize({ width: 390, height: 844 })
    await rwToggle.waitFor()
    const toggleBox = await rwToggle.boundingBox()
    expect(toggleBox).not.toBeNull()
    expect(toggleBox!.height).toBeGreaterThanOrEqual(44)
    const mobileOverflowOff = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
    expect(mobileOverflowOff).toBeLessThanOrEqual(1)
    await rwToggle.click()
    await expect.poll(() => rwRoster.getByTestId('bot-team-participant').count()).toBe(3)
    const mobileOverflowOn = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
    expect(mobileOverflowOn).toBeLessThanOrEqual(1)
    // Back from Members -> Team -> Chat on mobile
    await page.getByTestId('bot-members-back').click()
    await page.getByTestId('bot-team-view').waitFor()
    const mobileTeamOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
    expect(mobileTeamOverflow).toBeLessThanOrEqual(1)
    await page.getByTestId('bot-team-back').click()
    await page.getByTestId('bot-chat-title').getByText('Remote Owner').waitFor()

    expect(cspViolations).toEqual([])
    expect(pageErrors).toEqual([])
  })

  test('renders shared Bot chat rows in read-only team transcript drawer with live updates, pagination, Markdown, tool full output, attachments/preview, and zero mutating controls (#179)', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# drawer parity demo\n')
      f.commit('Initial', '2026-12-28T10:00:00Z')
    })
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bot-channel-drawer-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    const ownerId = 'bot-owner17900'
    const workerId = 'bot-workr17900'
    const workerHome = path.join(userDataDir, 'bots', workerId)
    const workerAttachmentsDir = path.join(workerHome, 'attachments')
    mkdirSync(workerAttachmentsDir, { recursive: true })
    const imageFilePath = path.join(workerAttachmentsDir, '0001-aa-preview.png')
    writeFileSync(imageFilePath, TINY_PNG_BYTES)

    // Pre-seed owner + worker sub-bot + >100 historical messages, attachments, pins,
    // truncated tool output, pending approval, system, routine-trigger, notice, and notification rows.
    const dbPath = path.join(userDataDir, 'bots.sqlite')
    const seed = openBotsDb(dbPath)
    const LONG_TOOL_SENTINEL = 'FULL_TOOL_OUTPUT_TAIL_TOKEN_9988'
    try {
      const baseAt = 1_700_000_000_000
      seed.insertBot({
        id: ownerId,
        name: 'John Keating',
        parentBotId: null,
        createdAt: baseAt,
        updatedAt: baseAt,
        about: 'Leads the channel.',
        model: null,
        reasoningEffort: null,
        settings: defaultBotSettings(),
        piSessionFile: null,
        greeted: true,
        lastMessage: 'Root chat sentinel',
        lastMessageAt: baseAt + 5000,
        unread: 0,
      })
      seed.insertMessage(
        ownerId,
        { kind: 'assistant', text: 'ROOT_CHAT_PRESERVED_TOKEN_777', thinking: '', streaming: false, at: baseAt + 5000 },
        baseAt + 5000,
      )
      seed.insertBot({
        id: workerId,
        name: 'Research Sub',
        parentBotId: ownerId,
        createdAt: baseAt + 1000,
        updatedAt: baseAt + 1000,
        about: 'Inspects logs and builds.',
        model: null,
        reasoningEffort: null,
        settings: defaultBotSettings(),
        piSessionFile: null,
        greeted: true,
        lastMessage: 'Latest assistant markdown reply',
        lastMessageAt: baseAt + 300_000,
        unread: 0,
      })
      // Seed 108 older turns so Load older messages is required to reach the oldest message.
      seed.insertMessage(
        workerId,
        { kind: 'user', text: 'OLDEST_PAGE_MESSAGE_TOKEN_001', at: baseAt + 2000 },
        baseAt + 2000,
      )
      for (let i = 1; i <= 108; i++) {
        const at = baseAt + 2000 + i * 1000
        seed.insertMessage(
          workerId,
          i % 2 === 1
            ? { kind: 'user', text: `History user #${i}`, at }
            : { kind: 'assistant', text: `History reply #${i}`, thinking: '', streaming: false, at },
          at,
        )
      }

      // Rich recent rows on the latest page:
      const t = baseAt + 200_000
      seed.insertMessage(
        workerId,
        {
          kind: 'user',
          text: 'Run nightly release check',
          origin: {
            kind: 'system',
            source: 'routine',
            routineId: 'rt-179',
            routineName: 'Release Watch',
            triggerKind: 'manual',
          },
          at: t,
        },
        t,
      )
      seed.insertMessage(
        workerId,
        {
          kind: 'user',
          text: 'System status ping',
          origin: { kind: 'system', source: 'background-job', label: 'Background' },
          at: t + 1000,
        },
        t + 1000,
      )
      seed.insertMessage(
        workerId,
        {
          kind: 'user',
          text: 'Please inspect the release logs and diagram.',
          origin: { kind: 'bot', botId: ownerId, botName: 'John Keating' },
          chain: { chainId: 'chain-179', hops: 1, path: [ownerId, workerId] },
          at: t + 2000,
        },
        t + 2000,
      )
      const hugeOutput = `${'line-of-tool-output '.repeat(400)}\n${LONG_TOOL_SENTINEL}`
      seed.insertMessage(
        workerId,
        {
          kind: 'tool',
          id: 'tool-long-179',
          name: 'bash',
          summary: 'cat build.log',
          input: 'cat build.log --verbose',
          output: hugeOutput,
          status: 'done',
          durationMs: 42,
        },
        t + 3000,
      )
      seed.insertMessage(
        workerId,
        {
          kind: 'approval',
          requestId: 'req-readonly-179',
          tool: 'delete_issue',
          summary: 'Delete issue #999',
          allowAlways: true,
          answer: 'pending',
        },
        t + 4000,
      )
      seed.insertMessage(
        workerId,
        { kind: 'notice', tone: 'info', text: 'Compacted earlier history.' },
        t + 5000,
      )
      seed.insertMessage(
        workerId,
        {
          kind: 'notification',
          notificationId: 'notif-179',
          botId: workerId,
          botName: 'Research Sub',
          title: 'Build Notice',
          message: 'Artifact **ready** for review.',
          at: t + 6000,
        },
        t + 6000,
      )
      const pinnedAssistantId = seed.insertMessage(
        workerId,
        {
          kind: 'assistant',
          text: 'Verified **Markdown bold** and `inline_code_179` with attached preview.',
          thinking: 'Checking build logs carefully.',
          streaming: false,
          at: t + 7000,
          attachments: [
            {
              name: 'preview.png',
              attachmentId: 'att-img-179',
              attachmentKind: 'image',
              mimeType: 'image/png',
            },
          ],
        },
        t + 7000,
      )
      seed.insertAttachment({
        id: 'att-img-179',
        botId: workerId,
        messageId: pinnedAssistantId,
        storedName: '0001-aa-preview.png',
        storedPath: imageFilePath,
        originalPath: imageFilePath,
        originalName: 'preview.png',
        mimeType: 'image/png',
        sizeBytes: TINY_PNG_BYTES.length,
        kind: 'image',
        extractionStatus: 'done',
        extractionError: null,
        extractedText: '',
        imageDescription: 'Tiny test preview',
        createdAt: t + 7000,
      })
      seed.pinMessage(workerId, pinnedAssistantId, { kind: 'user' }, t + 8000)
    } finally {
      seed.close()
    }

    let liveCall = 0
    const endpoint = await startMultiTurnAi((req) => {
      const last = req.messages.at(-1)
      if (req.lastUser.includes('LIVE_DRAWER_PING')) {
        if (last?.role === 'tool') {
          return 'LIVE_DRAWER_REPLY_99 with **live markdown**!'
        }
        liveCall++
        return {
          type: 'tool_call',
          id: `live-tool-${liveCall}`,
          name: 'bot_search_history',
          args: { query: 'OLDEST_PAGE_MESSAGE_TOKEN_001' },
        }
      }
      return 'OK'
    })
    cleanups.push(() => endpoint.close())

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, endpoint.url, 'stand-in', 'openai', AI_KEY)

    // Open Leader chat -> verify root chat message is present, then switch to Members view.
    const botsPage = await openBotsWindow(app, { trigger: 'tab-bar' })
    await botsPage.locator(`[data-testid="bot-row"][data-bot-id="${ownerId}"]`).click()
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'ROOT_CHAT_PRESERVED_TOKEN_777' }).waitFor()
    await botsPage.getByTestId('bot-members-toggle').click()
    await botsPage.getByTestId('bot-members-view').waitFor()

    // Click Research Sub to open the shared read-only transcript drawer.
    const workerParticipant = botsPage.locator(`[data-testid="bot-team-participant"][data-bot-id="${workerId}"]`)
    await workerParticipant.locator('button.og-bots__team-participant-btn').click()
    const drawer = botsPage.getByTestId('bot-team-transcript-drawer')
    await drawer.waitFor()
    expect(await drawer.getByTestId('bot-team-drawer-name').textContent()).toBe('Research Sub')

    const drawerScroller = drawer.getByTestId('bot-team-drawer-messages')

    // Verify Markdown, thinking block, origin-bot bubble + avatar, pinned indicator, copy button,
    // routine trigger, system-origin, notice, notification, and read-only pending approval status.
    const pinnedAssistant = drawer.getByTestId('bot-message-assistant').filter({ hasText: 'inline_code_179' })
    await pinnedAssistant.waitFor()
    expect(await pinnedAssistant.locator('strong').textContent()).toBe('Markdown bold')
    expect(await pinnedAssistant.locator('code').textContent()).toBe('inline_code_179')
    expect(await pinnedAssistant.getByTestId('bot-thinking').count()).toBe(1)
    expect(await pinnedAssistant.getByTestId('bot-message-pinned-indicator').count()).toBe(1)
    expect(await pinnedAssistant.getByTestId('bot-copy-btn').count()).toBe(1)

    const originRow = drawer.locator('[data-testid="bot-message-user"][data-origin="bot"]').first()
    await originRow.waitFor()
    expect(await originRow.getByTestId('bot-origin-avatar').count()).toBe(1)
    expect(await originRow.getByTestId('bot-message-origin').textContent()).toContain('from John Keating')
    expect(await originRow.textContent()).toContain('hop 1')

    await drawer.getByTestId('bot-routine-trigger').waitFor()
    await drawer.getByTestId('bot-message-system').waitFor()
    await drawer.getByTestId('bot-notice').waitFor()
    await drawer.getByTestId('bot-message-notification').waitFor()
    const approvalCard = drawer.getByTestId('bot-tool').filter({ hasText: 'delete_issue' })
    await approvalCard.waitFor()
    expect(await approvalCard.textContent()).toContain('denied')

    // Verify ZERO composer, pin, quote, approval-response, or legacy debug controls in the drawer.
    expect(await drawer.getByTestId('bot-composer').count()).toBe(0)
    expect(await drawer.getByTestId('bot-input').count()).toBe(0)
    expect(await drawer.getByTestId('bot-send').count()).toBe(0)
    expect(await drawer.getByTestId('bot-pin-btn').count()).toBe(0)
    expect(await drawer.getByTestId('bot-quote-btn').count()).toBe(0)
    expect(await drawer.getByTestId('bot-approval').count()).toBe(0)
    expect(await drawer.getByTestId('bot-allow').count()).toBe(0)
    expect(await drawer.getByTestId('bot-allow-always').count()).toBe(0)
    expect(await drawer.getByTestId('bot-deny').count()).toBe(0)
    expect(await drawer.getByTestId('bot-team-drawer-item').count()).toBe(0)

    // Verify narrow drawer has zero horizontal overflow.
    const overflowPx = await drawerScroller.evaluate((el) => el.scrollWidth - el.clientWidth)
    expect(overflowPx).toBeLessThanOrEqual(1)

    // Verify tool expansion loads full output via loadToolOutput.
    const bashTool = drawer.getByTestId('bot-tool').filter({ hasText: 'cat build.log' })
    await bashTool.locator('button.og-chat__tool-head').click()
    await bashTool.getByTestId('bot-tool-call').waitFor()
    expect(await bashTool.getByTestId('bot-tool-call').textContent()).toContain('cat build.log --verbose')
    await expect
      .poll(async () => (await bashTool.getByTestId('bot-tool-output').textContent()) ?? '')
      .toContain(LONG_TOOL_SENTINEL)

    // Verify image attachment preview lightbox opens cleanly from the drawer.
    await pinnedAssistant.getByTestId('chat-message-image-preview').click()
    const modal = botsPage.getByTestId('image-preview-modal')
    await modal.waitFor()
    expect(await modal.getByTestId('image-preview-name').textContent()).toBe('preview.png')
    await modal.getByTestId('image-preview-close').click()
    await expect.poll(() => botsPage.getByTestId('image-preview-modal').count()).toBe(0)

    // Verify older-message pagination loads older messages in the drawer.
    await drawerScroller.evaluate((el) => {
      el.scrollTop = 0
    })
    const loadOlderBtn = drawer.getByTestId('bot-load-older-btn')
    await loadOlderBtn.waitFor()
    await loadOlderBtn.click()
    await expect.poll(() => drawer.getByTestId('bot-load-older-btn').count()).toBe(0)
    await drawerScroller.evaluate((el) => {
      el.scrollTop = 0
    })
    await drawer
      .getByTestId('bot-message-user')
      .filter({ hasText: 'OLDEST_PAGE_MESSAGE_TOKEN_001' })
      .waitFor()

    // Scroll back to bottom so live updates auto-scroll into view.
    await drawerScroller.evaluate((el) => {
      el.scrollTop = el.scrollHeight
    })

    // Verify LIVE updates while the drawer remains open (no manual Refresh!).
    const promptRes = (await page.evaluate(
      (id: string) => window.opengit.invoke('bots.prompt', [id, 'LIVE_DRAWER_PING']),
      workerId,
    )) as { ok: boolean }
    expect(promptRes.ok).toBe(true)

    const liveReply = drawer.getByTestId('bot-message-assistant').filter({ hasText: 'LIVE_DRAWER_REPLY_99' })
    await liveReply.waitFor({ timeout: 15_000 })
    expect(await liveReply.locator('strong').textContent()).toBe('live markdown')
    expect(await drawer.getByTestId('bot-tool').filter({ hasText: 'bot_search_history' }).count()).toBeGreaterThanOrEqual(1)

    // Verify #178 cleared-transcript broadcast immediately clears the open drawer to empty state.
    await workerParticipant.getByTestId('team-member-new-conversation').click()
    const clearDialog = botsPage.getByRole('dialog')
    await clearDialog.waitFor()
    await clearDialog.getByRole('button', { name: 'New conversation' }).click()
    await drawer.getByTestId('bot-team-drawer-empty').waitFor()
    expect(await drawer.getByTestId('bot-team-drawer-empty').textContent()).toContain('New conversation started')

    // Verify returning to root bot chat (Members -> Team -> Chat) preserved the root bot's own transcript untouched.
    await botsPage.getByTestId('bot-members-back').click()
    await botsPage.getByTestId('bot-team-view').waitFor()
    await botsPage.getByTestId('bot-team-back').click()
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'ROOT_CHAT_PRESERVED_TOKEN_777' }).waitFor()
  })

  test('enforces unique team slugs, live-projects renamed @<slug> across historical events, and surfaces legacy collision banners on Remote Web (#238)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-remote-slug-identity-e2e-'))
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))

    const TEST_MODEL: AgentModelInfo = {
      provider: 'standin',
      providerName: 'Stand-in',
      id: 'stand-in',
      name: 'Stand-in Model',
      images: false,
    }
    const fakeBackend: AiBackend = {
      async listCatalogProviders() { return [] },
      async listAvailableModels() { return [TEST_MODEL] },
      async listChatModels() { return [TEST_MODEL] },
      async resolveModel() { return TEST_MODEL },
      async complete() { throw new Error('unused') },
      async runReadOnlyTask() { throw new Error('unused') },
      async syncSettings() {},
      async createChatSession() { throw new Error('unused') },
      shutdown() {},
    }

    const eventBus = createEventBus()
    const botsMgr = createBotsApi({
      backend: fakeBackend,
      dataDir: () => dir,
      eventBus,
    })

    const leader = await botsMgr.api.create({ name: 'Release Leader', about: 'Leads releases.' })
    const qaBot = await botsMgr.api.create({ name: 'QA Bot', about: 'Runs QA.', parentBotId: leader.id })
    const docsBot = await botsMgr.api.create({ name: 'Docs Bot', about: 'Writes docs.', parentBotId: leader.id })

    // Seed a historical team message mentioning QA Bot via canonical ID, plus an @all broadcast (#241).
    const db = botsMgr.getDb()!
    const histEv = db.appendTeamEvent({
      teamId: leader.id,
      type: 'message.posted',
      actorBotId: leader.id,
      payload: {
        senderBotId: leader.id,
        senderNameAtSend: 'Release Leader',
        mentions: [{ botId: qaBot.id, nameAtSend: 'QA Bot' }],
        text: '@qa-bot run pre-release checks.',
      },
      at: Date.now() + 10,
    })
    const broadcastEv = db.appendTeamEvent({
      teamId: leader.id,
      type: 'message.posted',
      actorBotId: leader.id,
      payload: {
        senderBotId: leader.id,
        senderNameAtSend: 'Release Leader',
        mentionAll: true,
        mentions: [
          { botId: qaBot.id, nameAtSend: 'QA Bot' },
          { botId: docsBot.id, nameAtSend: 'Docs Bot' },
        ],
        text: '@all BROADCAST_RW_241 review /Users/alice/private/release.md.',
      },
      at: Date.now() + 20,
    })

    // Seed a second team with legacy colliding + unsluggable rows via raw SQL (simulating pre-upgrade DB).
    const legacyLeader = await botsMgr.api.create({ name: 'Legacy Lead', about: 'Legacy team.' })
    const legacySub1 = await botsMgr.api.create({ name: 'Legacy Alpha', about: 'Alpha.', parentBotId: legacyLeader.id })
    const legacySub2 = await botsMgr.api.create({ name: 'Legacy Beta', about: 'Beta.', parentBotId: legacyLeader.id })
    const legacySub3 = await botsMgr.api.create({ name: 'Legacy Gamma', about: 'Gamma.', parentBotId: legacyLeader.id })
    const rawDb = new DatabaseSync(path.join(dir, 'bots.sqlite'))
    try {
      rawDb.prepare('UPDATE bots SET name = ? WHERE id = ?').run('QA-Bot', legacySub1.id)
      rawDb.prepare('UPDATE bots SET name = ? WHERE id = ?').run('QA Bot', legacySub2.id)
      rawDb.prepare('UPDATE bots SET name = ? WHERE id = ?').run('🤖✨', legacySub3.id)
    } finally {
      rawDb.close()
    }

    const server = createRemoteWebServer({
      bots: botsMgr.api,
      getBotHomeDir: (id) => botsMgr.getBotContext(id)?.homeDir ?? null,
      eventBus,
      dataDir: () => dir,
      webDistDir: path.join(buildDir, 'remote-web'),
      initialSettings: { enabled: true, port: 0 },
      allowEphemeralPort: true,
    })
    cleanups.push(async () => {
      await server.close()
      await botsMgr.shutdown()
      eventBus.dispose()
    })

    const status = await server.start()
    const { apiKey } = await server.api.generateApiKey()
    browser = await chromium.launch({ headless: true })
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
    const page = await context.newPage()
    const cspViolations: string[] = []
    const pageErrors: string[] = []
    page.on('pageerror', (err) => pageErrors.push(err.message))
    page.on('console', (msg) => {
      if (msg.type() === 'error' && /Content Security Policy|CSP/i.test(msg.text())) {
        cspViolations.push(msg.text())
      }
    })

    await page.goto(status.url!)
    await page.getByTestId('remote-login-key').fill(apiKey)
    await page.getByTestId('remote-login-submit').click()
    await page.getByTestId('bots-list').waitFor()

    // 1. Open Release Leader -> Team -> verify initial projected @qa-bot mention chip and @all broadcast UI (#241).
    await page.locator(`[data-testid="bot-row"][data-bot-id="${leader.id}"]`).click()
    await page.getByTestId('bot-team-toggle').click()
    await page.getByTestId('bot-team-view').waitFor()
    const histRow = page.locator(`[data-testid="bot-team-event"][data-seq="${histEv.seq}"]`)
    await histRow.waitFor()
    expect(await histRow.getByTestId('bot-team-mention').allTextContents()).toEqual(['@qa-bot'])

    const rwBroadcastRow = page.locator(`[data-testid="bot-team-event"][data-seq="${broadcastEv.seq}"]`)
    await rwBroadcastRow.waitFor()
    expect(await rwBroadcastRow.getAttribute('data-mention-all')).toBe('true')
    const rwBroadcastBadge = rwBroadcastRow.getByTestId('bot-team-broadcast-badge')
    await rwBroadcastBadge.waitFor()
    expect(await rwBroadcastBadge.textContent()).toContain('@all')
    expect(await rwBroadcastBadge.textContent()).toContain('2 members')
    expect(await rwBroadcastBadge.getAttribute('aria-label')).toContain('@qa-bot')
    expect(await rwBroadcastBadge.getAttribute('aria-label')).toContain('@docs-bot')
    const rwBroadcastBody = (await rwBroadcastRow.getByTestId('bot-team-event-text').textContent()) ?? ''
    expect(rwBroadcastBody).toContain('@all BROADCAST_RW_241')
    expect(rwBroadcastBody).not.toContain('/Users/alice/private/release.md')
    await rwBroadcastRow.getByTestId('bot-team-broadcast-recipients-toggle').click()
    const rwExpandedBefore = await rwBroadcastRow.getByTestId('bot-team-mention').allTextContents()
    expect(rwExpandedBefore.some((t) => t.includes('@qa-bot'))).toBe(true)
    expect(rwExpandedBefore.some((t) => t.includes('@docs-bot'))).toBe(true)
    expect(await page.locator('[data-testid="bot-team-view"] [style]').count()).toBe(0)

    // 2. Open QA Bot detail via Members -> Edit dialog rejects duplicate slug, reserved "all", and emoji-only name, then accepts a valid rename.
    await page.getByTestId('bot-members-toggle').click()
    await page.getByTestId('bot-members-view').waitFor()
    const qaRow = page.locator(`[data-testid="bot-team-participant"][data-bot-id="${qaBot.id}"]`)
    await qaRow.locator('button.rw-team__participant-btn').click()
    await page.getByTestId('bot-menu').click()
    await page.getByTestId('bot-edit').click()
    const dialog = page.getByTestId('bot-form-dialog')
    await dialog.waitFor()

    // Duplicate derived slug ("Docs-Bot" collides with "Docs Bot" / @docs-bot)
    await dialog.getByTestId('bot-dialog-name').fill('Docs-Bot')
    await dialog.getByTestId('bot-dialog-submit').click()
    await dialog.getByTestId('bot-dialog-error').waitFor()
    expect(await dialog.getByTestId('bot-dialog-error').textContent()).toMatch(/docs-bot|Docs Bot/i)

    // Reserved "all"
    await dialog.getByTestId('bot-dialog-name').fill('All')
    await dialog.getByTestId('bot-dialog-submit').click()
    expect(await dialog.getByTestId('bot-dialog-error').textContent()).toMatch(/reserved|@all/i)

    // Unsluggable emoji-only name
    await dialog.getByTestId('bot-dialog-name').fill('🤖🚀')
    await dialog.getByTestId('bot-dialog-submit').click()
    expect(await dialog.getByTestId('bot-dialog-error').textContent()).toMatch(/ASCII|letter|number|slug/i)

    // Valid rename -> "Release QA" -> closes dialog
    await dialog.getByTestId('bot-dialog-name').fill('Release QA')
    await dialog.getByTestId('bot-dialog-submit').click()
    await expect.poll(() => page.getByTestId('bot-form-dialog').count()).toBe(0)

    // Navigate back to Leader -> Team -> historical event now projects @release-qa while keeping canonical botId!
    await page.locator(`[data-testid="bot-row"][data-bot-id="${leader.id}"]`).click()
    await page.getByTestId('bot-team-toggle').click()
    await page.getByTestId('bot-team-view').waitFor()
    await expect
      .poll(async () => await histRow.getByTestId('bot-team-mention').allTextContents())
      .toEqual(['@release-qa'])
    expect(
      await histRow.getByTestId('bot-team-mention').first().getAttribute('data-bot-id'),
    ).toBe(qaBot.id)
    // Historical @all broadcast keeps literal @all untouched while projecting renamed recipient to @release-qa!
    expect(await rwBroadcastRow.getByTestId('bot-team-event-text').textContent()).toContain('@all BROADCAST_RW_241')
    await rwBroadcastRow.getByTestId('bot-team-broadcast-recipients-toggle').click()
    await expect
      .poll(async () => (await rwBroadcastRow.getByTestId('bot-team-mention').allTextContents()).join(' '))
      .toContain('@release-qa')
    // Narrow responsive viewport keeps @all broadcast clean with zero horizontal overflow & zero inline styles
    await page.setViewportSize({ width: 360, height: 800 })
    const narrowRwOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
    expect(narrowRwOverflow).toBeLessThanOrEqual(1)
    expect(await page.locator('[data-testid="bot-team-view"] [style]').count()).toBe(0)
    await page.setViewportSize({ width: 1280, height: 800 })
    // Docs Bot untouched
    expect(docsBot.id).toBeTruthy()

    // 3. Switch to Legacy Lead -> both Team and Members surface collision banners & per-member warnings with 0 inline styles!
    await page.locator(`[data-testid="bot-row"][data-bot-id="${legacyLeader.id}"]`).click()
    await page.getByTestId('bot-team-toggle').click()
    await page.getByTestId('bot-team-view').waitFor()
    const teamBanner = page.getByTestId('bot-team-name-collision-banner')
    await teamBanner.waitFor()
    const teamBannerText = (await teamBanner.textContent()) ?? ''
    expect(teamBannerText).toContain('qa-bot')
    expect(teamBannerText).toContain('🤖✨')
    expect(await page.locator('[data-testid="bot-team-view"] [style]').count()).toBe(0)

    await page.getByTestId('bot-members-toggle').click()
    await page.getByTestId('bot-members-view').waitFor()
    const membersBanner = page.getByTestId('bot-members-name-collision-banner')
    await membersBanner.waitFor()
    expect(await page.getByTestId('team-participant-slug-warning').count()).toBe(3)
    expect(await page.locator('[data-testid="bot-members-view"] [style]').count()).toBe(0)

    expect(cspViolations).toEqual([])
    expect(pageErrors).toEqual([])
  })
})
