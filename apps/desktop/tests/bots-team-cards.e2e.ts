import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { AI_KEY, launchApp, openBotsWindow, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  await app?.close()
  app = null
  for (const fn of cleanups.splice(0)) await fn()
})

interface RecordedReq {
  messages: Array<{ role: string; text: string }>
  lastUser: string
  toolNames: string[]
}

type MockReply =
  | string
  | { type: 'text'; text: string }
  | { type: 'tool_call'; id: string; name: string; args: Record<string, unknown> }

function extractText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : (part as { text?: string })?.text ?? ''))
      .join('')
  }
  return ''
}

async function startStandinAiServer(
  onRequest: (req: RecordedReq) => MockReply | Promise<MockReply>,
) {
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => {
      raw += String(c)
    })
    req.on('end', () => {
      void (async () => {
        if (req.method === 'GET' && req.url?.endsWith('/models')) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ object: 'list', data: [{ id: 'cards-standin' }] }))
          return
        }
        const parsed = JSON.parse(raw) as {
          stream?: boolean
          messages?: Array<{ role?: string; content?: unknown }>
          tools?: Array<{ function?: { name?: string } }>
        }
        const messages = (parsed.messages ?? []).map((m) => ({
          role: m.role ?? '',
          text: extractText(m.content),
        }))
        const toolNames = (parsed.tools ?? []).map((t) => t.function?.name ?? '').filter(Boolean)
        const lastUser = messages.filter((m) => m.role === 'user').at(-1)?.text ?? ''
        const rawReply = await onRequest({ messages, lastUser, toolNames })
        const answer: Exclude<MockReply, string> =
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
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: answer.text }, finish_reason: null }] })}\n\n`,
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
              'data: [DONE]\n\n',
            ].join(''),
          )
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            id: 'chatcmpl-cards',
            object: 'chat.completion',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: answer.type === 'text' ? answer.text : '' },
                finish_reason: 'stop',
              },
            ],
          }),
        )
      })()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${addr.port}/v1`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

describe('Desktop Team Cards / Boards E2E (issue #240)', () => {
  test(
    'creates boards via bot tools and UI, supports accessible moves, card detail Markdown/comments/history, filters, and archive/restore with zero inline styles',
    { timeout: 90_000 },
    async () => {
      const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-desktop-cards-e2e-'))
      cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

      let toolStep = 0
      let watchStep = 0
      let unwatchStep = 0
      const ai = await startStandinAiServer((req) => {
        if (req.lastUser.includes('Create sprint board')) {
          if (toolStep === 0) {
            toolStep = 1
            expect(req.toolNames).toContain('create_team_board')
            expect(req.toolNames).toContain('list_team_boards')
            expect(req.toolNames).toContain('watch_team_card')
            expect(req.toolNames).toContain('unwatch_team_card')
            return {
              type: 'tool_call',
              id: 'call-board-1',
              name: 'create_team_board',
              args: { name: 'Sprint Alpha', description: 'Bot-created board', color: 'teal' },
            }
          }
          return 'Created Sprint Alpha board.'
        }
        const unwatchMatch = /\bUNWATCH_CARD:([a-z0-9-]+)/i.exec(req.lastUser)
        if (unwatchMatch) {
          if (unwatchStep === 0) {
            unwatchStep = 1
            return {
              type: 'tool_call',
              id: 'call-unwatch-1',
              name: 'unwatch_team_card',
              args: { cardId: unwatchMatch[1] },
            }
          }
          return 'Stopped watching card.'
        }
        const watchMatch = /\bWATCH_CARD:([a-z0-9-]+)/i.exec(req.lastUser)
        if (watchMatch) {
          if (watchStep === 0) {
            watchStep = 1
            return {
              type: 'tool_call',
              id: 'call-watch-1',
              name: 'watch_team_card',
              args: { cardId: watchMatch[1] },
            }
          }
          return 'Now watching card.'
        }
        return 'OK'
      })
      cleanups.push(() => ai.close())

      await fs.writeFile(
        path.join(userDataDir, 'settings.json'),
        JSON.stringify({
          ai: {
            providers: [
              {
                id: 'custom-cards-standin',
                kind: 'custom',
                name: 'Cards Stand-in',
                api: 'openai-completions',
                baseUrl: ai.url,
                apiKey: AI_KEY,
                enabled: true,
                models: [{ id: 'cards-standin', name: 'Cards Stand-in', images: false, reasoning: false }],
              },
            ],
            defaultModel: { provider: 'custom-cards-standin', id: 'cards-standin' },
            chatModel: { provider: 'custom-cards-standin', id: 'cards-standin' },
            chatDisabledModels: [],
          },
        }),
        'utf8',
      )

      app = await launchApp({ userDataDir })
      const { page } = app
      await page.getByTestId('welcome-view').waitFor()
      const botsPage = await openBotsWindow(app)

      await botsPage.getByTestId('bots-new').click()
      await botsPage.getByLabel('Name').fill('Cards Leader')
      await botsPage.getByRole('button', { name: 'Create bot' }).click()
      await botsPage.getByTestId('bot-chat-title').filter({ hasText: 'Cards Leader' }).waitFor()

      // 1. Bot creates a board via create_team_board tool
      await botsPage.getByTestId('bot-input').fill('Create sprint board')
      await botsPage.getByTestId('bot-input').press('Enter')
      await botsPage
        .getByTestId('bot-message-assistant')
        .filter({ hasText: 'Created Sprint Alpha board.' })
        .waitFor({ timeout: 20_000 })

      // 2. Open Boards sub-view on team leader
      await botsPage.getByTestId('bot-boards-toggle').click()
      await botsPage.getByTestId('bot-boards-view').waitFor()
      await botsPage
        .getByTestId('boards-active-banner')
        .filter({ hasText: 'Sprint Alpha' })
        .waitFor()

      // Verify default columns To do, Doing, Done and palette color attribute (zero inline styles)
      const columns = botsPage.getByTestId('boards-column')
      await expect.poll(async () => await columns.count()).toBe(3)
      expect(await botsPage.getByTestId('boards-active-banner').getAttribute('data-board-color')).toBe('teal')

      const inlineStyleCount = await botsPage
        .locator('[data-testid="bot-boards-view"] [style]')
        .count()
      expect(inlineStyleCount).toBe(0)

      // 3. Add a card to To do, move it to Doing using accessible Move button
      const todoCol = columns.nth(0)
      await todoCol.getByTestId('column-add-card-btn').click()
      await todoCol.getByTestId('column-new-card-input').fill('Ship Boards UI')
      await todoCol.getByTestId('column-new-card-submit').click()

      const card = todoCol.getByTestId('boards-card').filter({ hasText: 'Ship Boards UI' })
      await card.waitFor()
      await card.getByTestId('card-move-next-col-btn').click()

      const doingCol = columns.nth(1)
      const movedCard = doingCol.getByTestId('boards-card').filter({ hasText: 'Ship Boards UI' })
      await movedCard.waitFor()

      // 3b. Define board labels in the Board Label Manager (strict CSP palette tokens, zero inline styles)
      await botsPage.getByTestId('boards-labels-btn').click()
      const labelMgr = botsPage.getByTestId('board-labels-dialog')
      await labelMgr.waitFor()

      await labelMgr.getByTestId('board-label-create-name').fill('Frontend')
      await labelMgr.getByTestId('cards-color-blue').click()
      await labelMgr.getByTestId('board-label-create-submit').click()
      await labelMgr.getByTestId('board-label-row').filter({ hasText: 'Frontend' }).waitFor()

      await labelMgr.getByTestId('board-label-create-name').fill('Release')
      await labelMgr.getByTestId('cards-color-orange').click()
      await labelMgr.getByTestId('board-label-create-submit').click()
      await labelMgr.getByTestId('board-label-row').filter({ hasText: 'Release' }).waitFor()

      // Rename & recolor 'Frontend' -> 'UI' (purple)
      const frontendRow = labelMgr.getByTestId('board-label-row').filter({ hasText: 'Frontend' })
      const frontendLabelId = await frontendRow.getAttribute('data-label-id')
      expect(frontendLabelId).toMatch(/^lbl-/)
      const editingRow = labelMgr.locator(`[data-testid="board-label-row"][data-label-id="${frontendLabelId}"]`)
      await editingRow.getByTestId('board-label-edit-btn').click()
      await editingRow.getByTestId('board-label-edit-name').fill('UI')
      await editingRow.getByTestId('cards-color-purple').click()
      await editingRow.getByTestId('board-label-edit-save').click()
      await labelMgr.getByTestId('board-label-row').filter({ hasText: 'UI' }).waitFor()
      const uiLabelId = frontendLabelId

      await labelMgr.getByTestId('board-labels-close-btn').click()

      // 4. Open Card Detail dialog -> verify read-only Watchers roster -> Edit description & select board labels -> Add comment -> Check Activity history
      const movedCardId = await movedCard.getAttribute('data-card-id')
      expect(movedCardId).toMatch(/^crd-/)
      await movedCard.getByTestId('boards-card-open-btn').click()
      const dialog = botsPage.getByTestId('card-detail-dialog')
      await dialog.waitFor()
      await dialog.getByTestId('card-detail-watchers').filter({ hasText: 'No watchers' }).waitFor()
      expect(await dialog.getByTestId('card-detail-watchers').locator('button').count()).toBe(0)

      await dialog.getByTestId('card-detail-edit-btn').click()
      await dialog.getByTestId('card-edit-description-input').fill('**Markdown** spec verified.')

      // Open Board Label Manager FROM Card Edit -> must stack ABOVE card-detail-dialog and be interactive!
      await dialog.getByTestId('card-edit-manage-labels-btn').click()
      const nestedLabelMgr = botsPage.getByTestId('board-labels-dialog')
      await nestedLabelMgr.waitFor()
      await nestedLabelMgr.getByTestId('board-label-create-name').fill('TopLayer')
      await nestedLabelMgr.getByTestId('cards-color-green').click()
      await nestedLabelMgr.getByTestId('board-label-create-submit').click()
      await nestedLabelMgr.getByTestId('board-label-row').filter({ hasText: 'TopLayer' }).waitFor()

      // Escape must close ONLY the Label Manager first while keeping Card Detail open in edit mode
      await botsPage.keyboard.press('Escape')
      await expect.poll(async () => await botsPage.getByTestId('board-labels-dialog').count()).toBe(0)
      expect(await dialog.isVisible()).toBe(true)
      expect(await dialog.getByTestId('card-edit-save-btn').isVisible()).toBe(true)

      await dialog.getByTestId('card-label-option').filter({ hasText: 'UI' }).click()
      await dialog.getByTestId('card-label-option').filter({ hasText: 'Release' }).click()
      await dialog.getByTestId('card-label-option').filter({ hasText: 'TopLayer' }).click()
      await dialog.getByTestId('card-edit-save-btn').click()

      await dialog.getByTestId('card-detail-description').filter({ hasText: 'Markdown spec verified.' }).waitFor()
      expect(
        await dialog.getByTestId('card-detail-label-pill').filter({ hasText: 'UI' }).getAttribute('data-label-color'),
      ).toBe('purple')
      expect(
        await dialog.getByTestId('card-detail-label-pill').filter({ hasText: 'Release' }).getAttribute('data-label-color'),
      ).toBe('orange')
      expect(
        await dialog.getByTestId('card-detail-label-pill').filter({ hasText: 'TopLayer' }).getAttribute('data-label-color'),
      ).toBe('green')

      await dialog.getByTestId('card-comment-input').fill('All acceptance criteria checked.')
      await dialog.getByTestId('card-comment-submit').click()
      await dialog.getByTestId('card-comment-item').filter({ hasText: 'All acceptance criteria checked.' }).waitFor()

      // 4b. Card comment @mentions (#247): invalid mention rejected atomically with inline composer error;
      // valid human-owner @all + backticked code renders @all badge, mention chip, preserved inline code, zero inline styles
      await dialog.getByTestId('card-comment-input').fill('Ping @nonexistent-ghost')
      await dialog.getByTestId('card-comment-submit').click()
      await dialog.getByTestId('card-comment-error').filter({ hasText: /Unknown team member/i }).waitFor()
      expect(await dialog.getByTestId('card-comment-item').count()).toBe(1)

      await dialog.getByTestId('card-comment-input').fill('Heads up @all — keep `@nonexistent-ghost` literal.')
      await dialog.getByTestId('card-comment-submit').click()
      const mentionComment = dialog
        .getByTestId('card-comment-item')
        .filter({ hasText: 'Heads up @all' })
      await mentionComment.waitFor()
      await mentionComment.getByTestId('card-comment-broadcast-badge').filter({ hasText: '@all' }).waitFor()
      await mentionComment.getByTestId('card-comment-mention').filter({ hasText: '@cards-leader' }).waitFor()
      expect(await mentionComment.locator('code').filter({ hasText: '@nonexistent-ghost' }).count()).toBe(1)
      expect(await dialog.getByTestId('card-comment-error').count()).toBe(0)
      expect(await botsPage.locator('[data-testid="bot-boards-view"] [style]').count()).toBe(0)

      await dialog.getByTestId('card-tab-history').click()
      await expect
        .poll(async () => await dialog.getByTestId('card-history-item').count())
        .toBeGreaterThanOrEqual(5)

      // 5. Archive card -> toggle Show archived -> move column preserves archived section -> restore card
      await dialog.getByTestId('card-detail-archive-btn').click()
      await dialog.getByTestId('card-detail-restore-btn').waitFor()
      await dialog.getByTestId('card-detail-close-btn').click()

      await expect.poll(async () => await doingCol.getByTestId('boards-card').count()).toBe(0)
      await botsPage.getByTestId('boards-show-archived-toggle').check()
      await botsPage.getByTestId('boards-archived-section').waitFor()

      // Finding #4 regression: moving a column while Show archived is active keeps archived section visible
      await columns.nth(0).getByTestId('column-move-right-btn').click()
      await expect
        .poll(async () => await columns.nth(0).textContent())
        .toContain('Doing')
      await botsPage.getByTestId('boards-archived-section').waitFor()
      expect(await botsPage.getByTestId('archived-card-restore-btn').count()).toBe(1)
      // Restore column order back
      await columns.filter({ hasText: 'To do' }).getByTestId('column-move-left-btn').click()
      await expect
        .poll(async () => await columns.nth(0).textContent())
        .toContain('To do')

      await botsPage.getByTestId('archived-card-restore-btn').first().click()
      await doingCol.getByTestId('boards-card').filter({ hasText: 'Ship Boards UI' }).waitFor()

      // Filter by board label ID & verify card face pills + label deletion detachment
      await botsPage.getByTestId('boards-label-filter').selectOption(uiLabelId!)
      await expect.poll(async () => await doingCol.getByTestId('boards-card').count()).toBe(1)
      await botsPage.getByTestId('boards-label-filter').selectOption('')

      await botsPage.getByTestId('boards-labels-btn').click()
      const mgrDelete = botsPage.getByTestId('board-labels-dialog')
      await mgrDelete.waitFor()
      await mgrDelete.getByTestId('board-label-row').filter({ hasText: 'Release' }).getByTestId('board-label-delete-btn').click()
      await expect.poll(async () => await mgrDelete.getByTestId('board-label-row').count()).toBe(2)
      await mgrDelete.getByTestId('board-labels-close-btn').click()
      await expect
        .poll(async () => await movedCard.getByTestId('card-label-pill').count())
        .toBe(2)

      // Zero inline styles remain after all label manager / picker / pill interactions
      expect(await botsPage.locator('[data-testid="bot-boards-view"] [style]').count()).toBe(0)

      // Finding #5 regression: vertical Move Down under active filter targets next visible card across hidden sibling
      await todoCol.getByTestId('column-add-card-btn').click()
      await todoCol.getByTestId('column-new-card-input').fill('Match First')
      await todoCol.getByTestId('column-new-card-submit').click()
      await todoCol.getByTestId('boards-card').filter({ hasText: 'Match First' }).waitFor()

      await todoCol.getByTestId('column-add-card-btn').click()
      await todoCol.getByTestId('column-new-card-input').fill('Unrelated Middle')
      await todoCol.getByTestId('column-new-card-submit').click()
      await todoCol.getByTestId('boards-card').filter({ hasText: 'Unrelated Middle' }).waitFor()

      await todoCol.getByTestId('column-add-card-btn').click()
      await todoCol.getByTestId('column-new-card-input').fill('Match Second')
      await todoCol.getByTestId('column-new-card-submit').click()
      await todoCol.getByTestId('boards-card').filter({ hasText: 'Match Second' }).waitFor()

      await botsPage.getByTestId('boards-search-input').fill('Match')
      await expect.poll(async () => await todoCol.getByTestId('boards-card').count()).toBe(2)
      await todoCol.getByTestId('boards-card').nth(0).getByTestId('card-move-down-btn').click()
      await expect
        .poll(async () => await todoCol.getByTestId('boards-card').nth(0).textContent())
        .toContain('Match Second')
      await botsPage.getByTestId('boards-search-input').fill('')

      // 6. Card watchers E2E (#246): bot calls watch_team_card -> card face count badge + read-only roster -> unwatch_team_card clears roster
      await botsPage.getByTestId('boards-back-btn').click()
      await botsPage.getByTestId('bot-input').fill(`WATCH_CARD:${movedCardId}`)
      await botsPage.getByTestId('bot-input').press('Enter')
      await botsPage
        .getByTestId('bot-message-assistant')
        .filter({ hasText: 'Now watching card.' })
        .waitFor({ timeout: 20_000 })

      await botsPage.getByTestId('bot-boards-toggle').click()
      await botsPage.getByTestId('bot-boards-view').waitFor()
      const watchedFace = botsPage.getByTestId('boards-card').filter({ hasText: 'Ship Boards UI' })
      await watchedFace.getByTestId('card-watcher-count').filter({ hasText: '1' }).waitFor()
      await watchedFace.getByTestId('boards-card-open-btn').click()
      const watchDialog = botsPage.getByTestId('card-detail-dialog')
      await watchDialog.waitFor()
      await watchDialog.getByTestId('card-detail-watchers').filter({ hasText: 'Watchers (1)' }).waitFor()
      await watchDialog.getByTestId('card-detail-watcher-pill').filter({ hasText: '@cards-leader' }).waitFor()
      expect(await watchDialog.getByTestId('card-detail-watchers').locator('button').count()).toBe(0)
      await watchDialog.getByTestId('card-tab-history').click()
      await watchDialog.getByTestId('card-history-item').filter({ hasText: 'Started watching card' }).waitFor()
      expect(await botsPage.locator('[data-testid="bot-boards-view"] [style]').count()).toBe(0)
      await watchDialog.getByTestId('card-detail-close-btn').click()

      await botsPage.getByTestId('boards-back-btn').click()
      await botsPage.getByTestId('bot-input').fill(`UNWATCH_CARD:${movedCardId}`)
      await botsPage.getByTestId('bot-input').press('Enter')
      await botsPage
        .getByTestId('bot-message-assistant')
        .filter({ hasText: 'Stopped watching card.' })
        .waitFor({ timeout: 20_000 })

      await botsPage.getByTestId('bot-boards-toggle').click()
      await botsPage.getByTestId('bot-boards-view').waitFor()
      const unwatchedFace = botsPage.getByTestId('boards-card').filter({ hasText: 'Ship Boards UI' })
      await expect.poll(async () => await unwatchedFace.getByTestId('card-watcher-count').count()).toBe(0)
      expect(await botsPage.locator('[data-testid="bot-boards-view"] [style]').count()).toBe(0)

      // 7. Card due dates, recurring cadences, reminders, and completion/advance (#248)
      const fmtLocalInput = (ms: number) => {
        const d = new Date(ms)
        const pad = (n: number) => String(n).padStart(2, '0')
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
      }
      const futureDueMs = Date.now() + 48 * 60 * 60_000
      const overdueDueMs = Date.now() - 24 * 60 * 60_000

      await unwatchedFace.getByTestId('boards-card-open-btn').click()
      const schedDialog = botsPage.getByTestId('card-detail-dialog')
      await schedDialog.waitFor()
      await schedDialog.getByTestId('card-detail-edit-btn').click()

      await schedDialog.getByTestId('card-edit-due-input').fill(fmtLocalInput(futureDueMs))
      await schedDialog.getByTestId('card-edit-recurrence-frequency').selectOption('daily')
      await schedDialog.getByTestId('card-edit-reminder-preset').selectOption('10')
      await schedDialog.getByTestId('card-edit-reminder-add-preset-btn').click()
      await schedDialog.getByTestId('card-edit-reminder-custom-input').fill('45')
      await schedDialog.getByTestId('card-edit-reminder-add-custom-btn').click()
      await expect.poll(async () => await schedDialog.getByTestId('card-edit-reminder-chip').count()).toBe(2)
      await schedDialog.getByTestId('card-edit-save-btn').click()

      await schedDialog.getByTestId('card-detail-due-badge').waitFor()
      expect(await schedDialog.getByTestId('card-detail-due-badge').getAttribute('data-due-status')).toBe('future')
      await schedDialog.getByTestId('card-detail-recurrence').filter({ hasText: 'Daily' }).waitFor()
      await schedDialog.getByTestId('card-detail-reminders').filter({ hasText: '10 minutes before' }).waitFor()
      await schedDialog.getByTestId('card-detail-reminders').filter({ hasText: '45 minutes before' }).waitFor()
      await schedDialog.getByTestId('card-detail-next-reminder').waitFor()

      const dueBeforeAdvance = await schedDialog.getByTestId('card-detail-due-badge').textContent()
      await schedDialog.getByTestId('card-due-complete-toggle').click()
      await expect
        .poll(async () => await schedDialog.getByTestId('card-detail-due-badge').textContent())
        .not.toBe(dueBeforeAdvance)
      expect(await schedDialog.getByTestId('card-detail-due-badge').getAttribute('data-due-status')).toBe('future')

      await schedDialog.getByTestId('card-tab-history').click()
      await schedDialog.getByTestId('card-history-item').filter({ hasText: /completed recurring due/i }).waitFor()

      // Switch to non-recurring overdue card -> mark complete -> verify overdue -> complete badge transitions
      await schedDialog.getByTestId('card-detail-edit-btn').click()
      await schedDialog.getByTestId('card-edit-recurrence-frequency').selectOption('')
      await schedDialog.getByTestId('card-edit-due-input').fill(fmtLocalInput(overdueDueMs))
      await schedDialog.getByTestId('card-edit-save-btn').click()
      await expect
        .poll(async () => await schedDialog.getByTestId('card-detail-due-badge').getAttribute('data-due-status'))
        .toBe('overdue')

      await schedDialog.getByTestId('card-due-complete-toggle').click()
      await expect
        .poll(async () => await schedDialog.getByTestId('card-detail-due-badge').getAttribute('data-due-status'))
        .toBe('complete')
      await schedDialog.getByTestId('card-detail-close-btn').click()

      const scheduledFace = botsPage.getByTestId('boards-card').filter({ hasText: 'Ship Boards UI' })
      expect(await scheduledFace.getByTestId('card-due-badge').getAttribute('data-due-status')).toBe('complete')
      expect(await botsPage.locator('[data-testid="bot-boards-view"] [style]').count()).toBe(0)
    },
  )
})
