import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser } from 'playwright-core'
import { afterEach, describe, expect, test } from 'vitest'
import {
  DEFAULT_NOTIFICATION_CATEGORY_SETTINGS,
  normalizeNotificationCategorySettings,
  type NotificationCategorySettings,
} from '../src/shared/notifications'
import { createBotsApi } from '../src/main/bots'
import { BotToolRegistry, defaultBotProfileIdentity } from '../src/main/botToolRegistry'
import { createEventBus } from '../src/main/events'
import { createPiBackend } from '../src/main/piBackend'
import { createRemoteWebServer } from '../src/main/remoteWebServer'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const webDistDir = path.resolve(__dirname, '../out/remote-web')

const cleanups: Array<() => Promise<void>> = []
let browser: Browser | null = null

afterEach(async () => {
  await browser?.close()
  browser = null
  for (const fn of cleanups.splice(0).reverse()) {
    await fn().catch(() => undefined)
  }
})

describe('Remote Web Team Cards / Boards E2E (issue #240)', () => {
  test(
    'supports team-leader-only Boards sub-view (omitted on sub-bots), CRUD, accessible moves, card detail/comments/history, live SSE sync, and strict CSP (zero inline styles)',
    { timeout: 90_000 },
    async () => {
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-rw-cards-e2e-'))
      cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))

      const eventBus = createEventBus()
      const backend = createPiBackend({
        agentDir: () => path.join(dataDir, 'agent-runtime'),
        initialSettings: {
          providers: [],
          defaultModel: null,
          chatModel: null,
          chatDisabledModels: [],
        },
      })
      const sharedCatalog = new BotToolRegistry()
      const botsMgr = createBotsApi({
        backend,
        dataDir: () => dataDir,
        toolCatalog: sharedCatalog,
        eventBus,
      })
      cleanups.push(() => botsMgr.shutdown())

      const leader = await botsMgr.api.create({
        name: 'RW Team Leader',
        about: 'Coordinates team boards.',
      })

      // Seed a direct sub-bot directly in DB to verify Boards sub-view is omitted for sub-bots
      const db = botsMgr.getDb()!
      const now = Date.now()
      db.insertBot({
        id: 'sub-worker-rw',
        name: 'RW Worker',
        parentBotId: leader.id,
        createdAt: now,
        updatedAt: now,
        about: 'Sub-bot worker',
        model: null,
        reasoningEffort: 'medium',
        settings: { showThinkingAndTools: false },
        piSessionFile: null,
        greeted: false,
        lastMessage: '',
        lastMessageAt: null,
        unread: 0,
      })

      let storedNotifCategories: NotificationCategorySettings = {
        ...DEFAULT_NOTIFICATION_CATEGORY_SETTINGS,
      }
      const rw = createRemoteWebServer({
        dataDir: () => dataDir,
        bots: botsMgr.api,
        eventBus,
        webDistDir,
        initialSettings: { enabled: true, port: 0 },
        allowEphemeralPort: true,
        getTheme: () => 'dark',
        getProfileName: () => 'Remote Cards Test',
        getNotificationCategories: () => storedNotifCategories,
        updateNotificationCategories: async (patch) => {
          storedNotifCategories = normalizeNotificationCategorySettings(patch, storedNotifCategories)
          return storedNotifCategories
        },
      })
      cleanups.push(() => rw.close())
      const { apiKey } = await rw.api.generateApiKey()
      const status = await rw.start()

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

      await page.goto(status.url!, { waitUntil: 'networkidle' })
      await page.getByTestId('remote-login-key').fill(apiKey)
      await page.getByTestId('remote-login-submit').click()
      await page.getByTestId('remote-app-shell').waitFor({ timeout: 15_000 })

      // 1. Open leader bot -> Boards toggle is visible
      await page.locator('[data-testid="bot-row"]', { hasText: 'RW Team Leader' }).locator('.rw-bot-row__btn').click()
      await page.getByTestId('bot-boards-toggle').waitFor()
      await page.getByTestId('bot-boards-toggle').click()
      await page.getByTestId('bot-boards-view').waitFor()

      // 2. Create a board via UI dialog with semantic palette color token
      await page.getByTestId('boards-empty-create-btn').click()
      await page.getByTestId('board-name-input').fill('Mobile Sprint')
      await page.getByTestId('board-description-input').fill('Responsive Remote Web board')
      await page.getByTestId('cards-color-indigo').click()
      await page.getByTestId('board-dialog-submit').click()

      await page.getByTestId('boards-active-banner').filter({ hasText: 'Mobile Sprint' }).waitFor()
      expect(await page.getByTestId('boards-active-banner').getAttribute('data-board-color')).toBe('indigo')

      // Verify zero inline styles inside Boards view (strict CSP)
      expect(await page.locator('[data-testid="bot-boards-view"] [style]').count()).toBe(0)

      // 3. Add a card and move it using accessible Move button (iOS Safari / mobile friendly)
      const columns = page.getByTestId('boards-column')
      await expect.poll(async () => await columns.count()).toBe(3)
      const todoCol = columns.nth(0)
      await todoCol.getByTestId('column-add-card-btn').click()
      await todoCol.getByTestId('column-new-card-input').fill('Verify SSE live sync')
      await todoCol.getByTestId('column-new-card-submit').click()

      const card = todoCol.getByTestId('boards-card').filter({ hasText: 'Verify SSE live sync' })
      await card.waitFor()
      await card.getByTestId('card-move-next-col-btn').click()

      const doingCol = columns.nth(1)
      await doingCol.getByTestId('boards-card').filter({ hasText: 'Verify SSE live sync' }).waitFor()

      // 4. Live SSE sync: create board labels & card from backend API (simulating a bot tool mutation) and verify live UI refresh!
      const boardsList = await botsMgr.api.listTeamBoards(leader.id)
      const boardDetail = await botsMgr.api.getTeamBoard(leader.id, boardsList.boards[0].id)
      const sseLabel = await botsMgr.api.createTeamLabel(leader.id, boardDetail.board.id, {
        name: 'sse',
        color: 'teal',
      })
      const ephemeralLabel = await botsMgr.api.createTeamLabel(leader.id, boardDetail.board.id, {
        name: 'ephemeral',
        color: 'red',
      })
      await botsMgr.api.createTeamCard(leader.id, {
        boardId: boardDetail.board.id,
        columnId: boardDetail.columns[2].id,
        title: 'Live SSE Bot Card',
        labelIds: [sseLabel.id, ephemeralLabel.id],
      })

      const doneCol = columns.nth(2)
      const sseCard = doneCol.getByTestId('boards-card').filter({ hasText: 'Live SSE Bot Card' })
      await sseCard.waitFor({ timeout: 10_000 })
      expect(
        await sseCard.getByTestId('card-label-pill').filter({ hasText: 'sse' }).getAttribute('data-label-color'),
      ).toBe('teal')

      // 5. Open card detail -> add comment -> view Activity timeline
      await sseCard.getByTestId('boards-card-open-btn').click()
      const dialog = page.getByTestId('card-detail-dialog')
      await dialog.waitFor()
      await dialog.getByTestId('card-comment-input').fill('Verified from Remote Web!')
      await dialog.getByTestId('card-comment-submit').click()
      await dialog.getByTestId('card-comment-item').filter({ hasText: 'Verified from Remote Web!' }).waitFor()

      await dialog.getByTestId('card-tab-history').click()
      await expect.poll(async () => await dialog.getByTestId('card-history-item').count()).toBeGreaterThanOrEqual(2)

      // 5b. Finding #2 + #245 live-delete draft reconciliation: live SSE refresh while editing must prune deleted board label ID
      // while preserving unsaved title draft and triggering version conflict on save!
      const latestCards = await botsMgr.api.listTeamCards(leader.id, { boardId: boardDetail.board.id })
      const sseCardRecord = latestCards.cards.find((c) => c.title === 'Live SSE Bot Card')!
      await dialog.getByTestId('card-detail-edit-btn').click()
      await dialog.getByTestId('card-edit-title-input').fill('Unsaved Local Edit Draft')
      expect(await dialog.getByTestId(`card-label-checkbox-${ephemeralLabel.id}`).isChecked()).toBe(true)

      // Live delete of `ephemeralLabel` via backend triggers SSE `label.deleted`
      await botsMgr.api.deleteTeamLabel(leader.id, ephemeralLabel.id, {
        expectedVersion: ephemeralLabel.version,
      })

      await dialog.getByTestId('card-edit-remote-changed-banner').waitFor({ timeout: 10_000 })
      // Unsaved title draft preserved AND deleted label pruned from picker!
      expect(await dialog.getByTestId('card-edit-title-input').inputValue()).toBe('Unsaved Local Edit Draft')
      await expect
        .poll(async () => await dialog.getByTestId(`card-label-checkbox-${ephemeralLabel.id}`).count())
        .toBe(0)
      expect(await dialog.getByTestId(`card-label-checkbox-${sseLabel.id}`).isChecked()).toBe(true)

      // Saving must fail with version conflict instead of silently overwriting
      await dialog.getByTestId('card-edit-save-btn').click()
      await page.getByTestId('boards-error-banner').filter({ hasText: /version conflict/i }).waitFor()
      await dialog.getByTestId('card-detail-close-btn').click()

      // 5c. Finding #4 regression: moving a column while Show archived is active preserves archived cards
      await botsMgr.api.setTeamCardArchived(leader.id, sseCardRecord.id, { archived: true })
      await page.getByTestId('boards-show-archived-toggle').check()
      await page.getByTestId('boards-archived-section').waitFor()
      await columns.nth(0).getByTestId('column-move-right-btn').click()
      await page.getByTestId('boards-archived-section').waitFor()
      expect(await page.getByTestId('archived-card-restore-btn').count()).toBe(1)

      // 5d. Round-2 + #245 REST regression: label CRUD (409 conflict, DELETE body/query expectedVersion),
      // labelId query filter, labelIds verbatim passthrough, null-array rejection, and explicit [] clearing
      const restCall = async (
        method: string,
        urlPath: string,
        payload?: Record<string, unknown>,
      ) =>
        await page.evaluate(
          async ({ m, p, body }) => {
            const headers: Record<string, string> = { 'x-opengit-remote': '1' }
            if (body !== undefined) headers['content-type'] = 'application/json'
            const res = await fetch(p, {
              method: m,
              credentials: 'same-origin',
              headers,
              ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
            })
            return {
              status: res.status,
              json: (await res.json()) as Record<string, unknown>,
            }
          },
          { m: method, p: urlPath, body: payload },
        )

      // REST label CRUD: create -> 409 duplicate -> PATCH rename/recolor -> DELETE with query expectedVersion
      const createLblRes = await restCall(
        'POST',
        `/api/bots/${leader.id}/boards/${boardDetail.board.id}/labels`,
        { name: 'RestTag', color: 'amber' },
      )
      expect(createLblRes.status).toBe(201)
      const restLblId = String(createLblRes.json.id)

      const dupLblRes = await restCall(
        'POST',
        `/api/bots/${leader.id}/boards/${boardDetail.board.id}/labels`,
        { name: 'resttag', color: 'red' },
      )
      expect(dupLblRes.status).toBe(409)

      const patchLblRes = await restCall('PATCH', `/api/bots/${leader.id}/labels/${restLblId}`, {
        name: 'RestTagUpdated',
        color: 'green',
        expectedVersion: 1,
      })
      expect(patchLblRes.status).toBe(200)
      expect(patchLblRes.json.version).toBe(2)

      // Stale expectedVersion via query param returns 409; stale via JSON body returns 409; current via query param succeeds!
      const staleDeleteQueryRes = await restCall(
        'DELETE',
        `/api/bots/${leader.id}/labels/${restLblId}?expectedVersion=1`,
      )
      expect(staleDeleteQueryRes.status).toBe(409)

      const staleDeleteBodyRes = await restCall(
        'DELETE',
        `/api/bots/${leader.id}/labels/${restLblId}`,
        { expectedVersion: 1 },
      )
      expect(staleDeleteBodyRes.status).toBe(409)

      const okDeleteRes = await restCall(
        'DELETE',
        `/api/bots/${leader.id}/labels/${restLblId}?expectedVersion=2`,
      )
      expect(okDeleteRes.status).toBe(200)

      // GET /api/bots/:botId/cards?labelId=... works and rejects labelId+label together
      const listByIdRes = await restCall(
        'GET',
        `/api/bots/${leader.id}/cards?archived=all&labelId=${encodeURIComponent(sseLabel.id)}`,
      )
      expect(listByIdRes.status).toBe(200)
      expect((listByIdRes.json.cards as Array<{ id: string }>).map((c) => c.id)).toEqual([
        sseCardRecord.id,
      ])

      const listBothRes = await restCall(
        'GET',
        `/api/bots/${leader.id}/cards?labelId=${encodeURIComponent(sseLabel.id)}&label=sse`,
      )
      expect(listBothRes.status).toBe(400)

      const createNullLabelsRes = await restCall('POST', `/api/bots/${leader.id}/cards`, {
        boardId: boardDetail.board.id,
        columnId: boardDetail.columns[0].id,
        title: 'REST Null Labels',
        labels: null,
      })
      expect(createNullLabelsRes.status).toBe(400)
      expect(String(createNullLabelsRes.json.error ?? '')).toMatch(/labels must be an array/i)

      const createNullLabelIdsRes = await restCall('POST', `/api/bots/${leader.id}/cards`, {
        boardId: boardDetail.board.id,
        columnId: boardDetail.columns[0].id,
        title: 'REST Null LabelIds',
        labelIds: null,
      })
      expect(createNullLabelIdsRes.status).toBe(400)
      expect(String(createNullLabelIdsRes.json.error ?? '')).toMatch(/labelIds must be an array/i)

      const createNullAssigneesRes = await restCall('POST', `/api/bots/${leader.id}/cards`, {
        boardId: boardDetail.board.id,
        columnId: boardDetail.columns[0].id,
        title: 'REST Null Assignees',
        assigneeBotIds: null,
      })
      expect(createNullAssigneesRes.status).toBe(400)
      expect(String(createNullAssigneesRes.json.error ?? '')).toMatch(/assigneeBotIds must be an array/i)

      const patchNullLabelsRes = await restCall(
        'PATCH',
        `/api/bots/${leader.id}/cards/${sseCardRecord.id}`,
        { labels: null },
      )
      expect(patchNullLabelsRes.status).toBe(400)
      expect(String(patchNullLabelsRes.json.error ?? '')).toMatch(/labels must be an array/i)

      const patchNullLabelIdsRes = await restCall(
        'PATCH',
        `/api/bots/${leader.id}/cards/${sseCardRecord.id}`,
        { labelIds: null },
      )
      expect(patchNullLabelIdsRes.status).toBe(400)
      expect(String(patchNullLabelIdsRes.json.error ?? '')).toMatch(/labelIds must be an array/i)

      const patchNullAssigneesRes = await restCall(
        'PATCH',
        `/api/bots/${leader.id}/cards/${sseCardRecord.id}`,
        { assigneeBotIds: null },
      )
      expect(patchNullAssigneesRes.status).toBe(400)
      expect(String(patchNullAssigneesRes.json.error ?? '')).toMatch(/assigneeBotIds must be an array/i)

      const patchNullAddAssigneesRes = await restCall(
        'PATCH',
        `/api/bots/${leader.id}/cards/${sseCardRecord.id}`,
        { addAssigneeBotIds: null },
      )
      expect(patchNullAddAssigneesRes.status).toBe(400)
      expect(String(patchNullAddAssigneesRes.json.error ?? '')).toMatch(/addAssigneeBotIds must be an array/i)

      const patchNullRemoveAssigneesRes = await restCall(
        'PATCH',
        `/api/bots/${leader.id}/cards/${sseCardRecord.id}`,
        { removeAssigneeBotIds: null },
      )
      expect(patchNullRemoveAssigneesRes.status).toBe(400)
      expect(String(patchNullRemoveAssigneesRes.json.error ?? '')).toMatch(/removeAssigneeBotIds must be an array/i)

      const intactViaRest = await botsMgr.api.getTeamCard(leader.id, sseCardRecord.id)
      expect(intactViaRest.labels).toEqual([{ id: sseLabel.id, name: 'sse', color: 'teal' }])

      const clearViaRestRes = await restCall(
        'PATCH',
        `/api/bots/${leader.id}/cards/${sseCardRecord.id}`,
        { labelIds: [], assigneeBotIds: [], expectedVersion: intactViaRest.version },
      )
      expect(clearViaRestRes.status).toBe(200)
      expect(clearViaRestRes.json.labels).toEqual([])
      expect(clearViaRestRes.json.assignees).toEqual([])

      // 5e. Open Board Label Manager FROM Card Edit -> stacks ABOVE card-detail-dialog with fixed backdrop,
      // inline error banner, create/edit/delete, Escape closes only Label Manager first, and boards-label-filter works!
      // Note: earlier in 5c we moved To do right of Doing, so Doing is columns.nth(0) and holds 'Verify SSE live sync'.
      const syncCard = page.getByTestId('boards-card').filter({ hasText: 'Verify SSE live sync' })
      await syncCard.waitFor()
      await syncCard.getByTestId('boards-card-open-btn').click()
      const rwCardDialog = page.getByTestId('card-detail-dialog')
      await rwCardDialog.waitFor()
      await rwCardDialog.getByTestId('card-detail-edit-btn').click()
      await rwCardDialog.getByTestId('card-edit-manage-labels-btn').click()

      const rwLabelMgr = page.getByTestId('board-labels-dialog')
      await rwLabelMgr.waitFor()
      const backdropPosition = await rwLabelMgr.evaluate((el) => getComputedStyle(el).position)
      expect(backdropPosition).toBe('fixed')

      // Create label on top of Card Detail
      await rwLabelMgr.getByTestId('board-label-create-name').fill('MobileTag')
      await rwLabelMgr.getByTestId('cards-color-pink').click()
      await rwLabelMgr.getByTestId('board-label-create-submit').click()
      const mobileTagRow = rwLabelMgr.getByTestId('board-label-row').filter({ hasText: 'MobileTag' })
      await mobileTagRow.waitFor()
      const mobileLabelId = await mobileTagRow.getAttribute('data-label-id')
      expect(mobileLabelId).toMatch(/^lbl-/)

      // Trigger duplicate label name -> inline error alert renders visibly inside the Label Manager sheet
      await rwLabelMgr.getByTestId('board-label-create-name').fill('mobiletag')
      await rwLabelMgr.getByTestId('board-label-create-submit').click()
      const inlineError = rwLabelMgr.getByTestId('board-labels-error-banner')
      await inlineError.waitFor()
      expect(await inlineError.isVisible()).toBe(true)

      // Edit (rename & recolor) MobileTag -> MobileUI (indigo)
      const editMobileRow = rwLabelMgr.locator(
        `[data-testid="board-label-row"][data-label-id="${mobileLabelId}"]`,
      )
      await editMobileRow.getByTestId('board-label-edit-btn').click()
      await editMobileRow.getByTestId('board-label-edit-name').fill('MobileUI')
      await editMobileRow.getByTestId('cards-color-indigo').click()
      await editMobileRow.getByTestId('board-label-edit-save').click()
      await rwLabelMgr.getByTestId('board-label-row').filter({ hasText: 'MobileUI' }).waitFor()
      expect(
        await rwLabelMgr
          .locator(`[data-testid="board-label-row"][data-label-id="${mobileLabelId}"]`)
          .getAttribute('data-label-color'),
      ).toBe('indigo')

      // Create and delete a temporary label inside the Label Manager
      await rwLabelMgr.getByTestId('board-label-create-name').fill('TempDeleteMe')
      await rwLabelMgr.getByTestId('board-label-create-submit').click()
      const tempRow = rwLabelMgr.getByTestId('board-label-row').filter({ hasText: 'TempDeleteMe' })
      await tempRow.waitFor()
      await tempRow.getByTestId('board-label-delete-btn').click()
      await expect
        .poll(async () => await rwLabelMgr.getByTestId('board-label-row').filter({ hasText: 'TempDeleteMe' }).count())
        .toBe(0)

      // Escape closes ONLY the Label Manager first while keeping Card Detail open in edit mode!
      await page.keyboard.press('Escape')
      await expect.poll(async () => await page.getByTestId('board-labels-dialog').count()).toBe(0)
      expect(await rwCardDialog.isVisible()).toBe(true)
      expect(await rwCardDialog.getByTestId('card-edit-save-btn').isVisible()).toBe(true)

      // Assign MobileUI label to the card, save, close dialog, and exercise boards-label-filter
      await rwCardDialog.getByTestId('card-label-option').filter({ hasText: 'MobileUI' }).click()
      await rwCardDialog.getByTestId('card-edit-save-btn').click()
      await rwCardDialog
        .getByTestId('card-detail-label-pill')
        .filter({ hasText: 'MobileUI' })
        .waitFor()
      await rwCardDialog.getByTestId('card-detail-close-btn').click()

      // Create a second unlabeled card so filter actually discriminates
      await botsMgr.api.createTeamCard(leader.id, {
        boardId: boardDetail.board.id,
        columnId: boardDetail.columns[0].id,
        title: 'Unlabeled Filter Control Card',
      })
      await page.getByTestId('boards-card').filter({ hasText: 'Unlabeled Filter Control Card' }).waitFor()

      await page.getByTestId('boards-label-filter').selectOption(mobileLabelId!)
      await expect
        .poll(async () => await page.getByTestId('boards-card').count())
        .toBe(1)
      expect(await page.getByTestId('boards-card').first().textContent()).toContain('Verify SSE live sync')
      await page.getByTestId('boards-label-filter').selectOption('')
      await expect
        .poll(async () => await page.getByTestId('boards-card').count())
        .toBeGreaterThanOrEqual(2)

      // 5f. Card watchers live SSE sync & read-only roster (#246)
      const syncCardId = await page
        .getByTestId('boards-card')
        .filter({ hasText: 'Verify SSE live sync' })
        .getAttribute('data-card-id')
      expect(syncCardId).toMatch(/^crd-/)

      await page
        .getByTestId('boards-card')
        .filter({ hasText: 'Verify SSE live sync' })
        .getByTestId('boards-card-open-btn')
        .click()
      const rwWatchDialog = page.getByTestId('card-detail-dialog')
      await rwWatchDialog.waitFor()
      await rwWatchDialog.getByTestId('card-detail-watchers').filter({ hasText: 'No watchers' }).waitFor()
      expect(await rwWatchDialog.getByTestId('card-detail-watchers').locator('button').count()).toBe(0)

      // Invoke real watch_team_card tool registered in sharedCatalog for sub-bot -> SSE updates open Card Detail & card face live!
      const watchToolEntry = sharedCatalog.get('watch_team_card')
      expect(watchToolEntry?.kind).toBe('custom')
      if (watchToolEntry?.kind === 'custom') {
        const res = await watchToolEntry.tool.handler(
          {
            actor: { kind: 'bot', botId: 'sub-worker-rw' },
            botId: 'sub-worker-rw',
            profileIdentity: defaultBotProfileIdentity(),
            emit: () => {},
          },
          { cardId: syncCardId! },
        )
        expect(res.isError).toBeUndefined()
      }

      await rwWatchDialog.getByTestId('card-detail-watchers').filter({ hasText: 'Watchers (1)' }).waitFor()
      await rwWatchDialog.getByTestId('card-detail-watcher-pill').filter({ hasText: '@rw-worker' }).waitFor()

      // Verify REST GET /api/bots/:botId/cards/:cardId exposes watchers & isWatching: false for owner
      const watchRestRes = await restCall('GET', `/api/bots/${leader.id}/cards/${syncCardId}`)
      expect(watchRestRes.status).toBe(200)
      expect(watchRestRes.json.isWatching).toBe(false)
      expect(watchRestRes.json.watchers).toEqual([
        expect.objectContaining({ botId: 'sub-worker-rw', mention: '@rw-worker', deleted: false }),
      ])

      await rwWatchDialog.getByTestId('card-detail-close-btn').click()
      await page
        .getByTestId('boards-card')
        .filter({ hasText: 'Verify SSE live sync' })
        .getByTestId('card-watcher-count')
        .filter({ hasText: '1' })
        .waitFor()

      // Unwatch via real unwatch_team_card tool -> SSE clears card face watcher count live!
      const unwatchToolEntry = sharedCatalog.get('unwatch_team_card')
      expect(unwatchToolEntry?.kind).toBe('custom')
      if (unwatchToolEntry?.kind === 'custom') {
        const res = await unwatchToolEntry.tool.handler(
          {
            actor: { kind: 'bot', botId: 'sub-worker-rw' },
            botId: 'sub-worker-rw',
            profileIdentity: defaultBotProfileIdentity(),
            emit: () => {},
          },
          { cardId: syncCardId! },
        )
        expect(res.isError).toBeUndefined()
      }
      await expect
        .poll(
          async () =>
            await page
              .getByTestId('boards-card')
              .filter({ hasText: 'Verify SSE live sync' })
              .getByTestId('card-watcher-count')
              .count(),
        )
        .toBe(0)

      // 5g. Card comment @mentions (#247): REST validation, inline composer error, @<slug> & @all chips,
      // rename-safe projection preserving inline code, live SSE sync, deleted-member fallback, and strict CSP
      const badMentionRest = await restCall(
        'POST',
        `/api/bots/${leader.id}/cards/${syncCardId}/comments`,
        { body: 'Ping @unknown-ghost' },
      )
      expect(badMentionRest.status).toBe(400)

      const canonicalIdRest = await restCall(
        'POST',
        `/api/bots/${leader.id}/cards/${syncCardId}/comments`,
        { body: 'Ping @sub-worker-rw' },
      )
      expect(canonicalIdRest.status).toBe(400)
      expect(String(canonicalIdRest.json.error ?? '')).toContain('@rw-worker')

      await page
        .getByTestId('boards-card')
        .filter({ hasText: 'Verify SSE live sync' })
        .getByTestId('boards-card-open-btn')
        .click()
      const rwMentionDialog = page.getByTestId('card-detail-dialog')
      await rwMentionDialog.waitFor()

      // Inline composer validation error on invalid mention preserves draft and appends zero comments
      await rwMentionDialog.getByTestId('card-comment-input').fill('Check @ghost-user')
      await rwMentionDialog.getByTestId('card-comment-submit').click()
      await rwMentionDialog
        .getByTestId('card-comment-error')
        .filter({ hasText: /Unknown team member/i })
        .waitFor()
      expect(await rwMentionDialog.getByTestId('card-comment-input').inputValue()).toBe(
        'Check @ghost-user',
      )

      // Post valid @rw-worker mention with inline code span preserved
      await rwMentionDialog
        .getByTestId('card-comment-input')
        .fill('Please check @rw-worker and keep `@rw-worker` literal.')
      await rwMentionDialog.getByTestId('card-comment-submit').click()
      const rwMentionComment = rwMentionDialog
        .getByTestId('card-comment-item')
        .filter({ hasText: 'Please check' })
      await rwMentionComment.waitFor()
      await rwMentionComment
        .getByTestId('card-comment-mention')
        .filter({ hasText: '@rw-worker' })
        .waitFor()
      expect(
        await rwMentionComment.locator('code').filter({ hasText: '@rw-worker' }).count(),
      ).toBe(1)

      // Live rename RW Worker -> RW Specialist via backend updates chip & projected text while keeping code span untouched!
      await botsMgr.api.update('sub-worker-rw', { name: 'RW Specialist' })
      await rwMentionComment
        .getByTestId('card-comment-mention')
        .filter({ hasText: '@rw-specialist' })
        .waitFor({ timeout: 10_000 })
      await rwMentionComment
        .locator('.rw-cards-comment__body')
        .filter({ hasText: '@rw-specialist' })
        .waitFor()
      expect(
        await rwMentionComment.locator('code').filter({ hasText: '@rw-worker' }).count(),
      ).toBe(1)

      // Live SSE sync for @all broadcast comment from backend
      await botsMgr.api.addTeamCardComment(leader.id, syncCardId!, {
        body: 'Broadcast @all review ready.',
      })
      const broadcastComment = rwMentionDialog
        .getByTestId('card-comment-item')
        .filter({ hasText: 'Broadcast @all' })
      await broadcastComment.waitFor({ timeout: 10_000 })
      await broadcastComment
        .getByTestId('card-comment-broadcast-badge')
        .filter({ hasText: '@all' })
        .waitFor()
      await broadcastComment
        .getByTestId('card-comment-mention')
        .filter({ hasText: '@rw-specialist' })
        .waitFor()

      // Restore original name for sub-bot navigation check below
      await botsMgr.api.update('sub-worker-rw', { name: 'RW Worker' })
      await rwMentionDialog.getByTestId('card-detail-close-btn').click()

      // 5h. Card due dates, recurring cadences, reminders, completion/advance, live SSE sync, and Remote Web push preference (#248)
      const invalidRemindersRest = await restCall(
        'PATCH',
        `/api/bots/${leader.id}/cards/${syncCardId}`,
        { reminders: [10] },
      )
      expect(invalidRemindersRest.status).toBe(400)

      const fmtLocalInput = (ms: number) => {
        const d = new Date(ms)
        const pad = (n: number) => String(n).padStart(2, '0')
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
      }
      const rwFutureDueMs = Date.now() + 48 * 60 * 60_000
      const rwOverdueDueMs = Date.now() - 24 * 60 * 60_000

      await page
        .getByTestId('boards-card')
        .filter({ hasText: 'Verify SSE live sync' })
        .getByTestId('boards-card-open-btn')
        .click()
      const rwSchedDialog = page.getByTestId('card-detail-dialog')
      await rwSchedDialog.waitFor()
      await rwSchedDialog.getByTestId('card-detail-edit-btn').click()

      await rwSchedDialog.getByTestId('card-edit-due-input').fill(fmtLocalInput(rwFutureDueMs))
      await rwSchedDialog.getByTestId('card-edit-recurrence-frequency').selectOption('weekly')
      await rwSchedDialog.getByTestId('card-edit-reminder-preset').selectOption('60')
      await rwSchedDialog.getByTestId('card-edit-reminder-add-preset-btn').click()
      await rwSchedDialog.getByTestId('card-edit-reminder-custom-input').fill('5')
      await rwSchedDialog.getByTestId('card-edit-reminder-add-custom-btn').click()
      await expect.poll(async () => await rwSchedDialog.getByTestId('card-edit-reminder-chip').count()).toBe(2)
      await rwSchedDialog.getByTestId('card-edit-save-btn').click()

      await rwSchedDialog.getByTestId('card-detail-due-badge').waitFor()
      expect(await rwSchedDialog.getByTestId('card-detail-due-badge').getAttribute('data-due-status')).toBe('future')
      await rwSchedDialog.getByTestId('card-detail-recurrence').filter({ hasText: 'Weekly' }).waitFor()
      await rwSchedDialog.getByTestId('card-detail-reminders').filter({ hasText: '5 minutes before' }).waitFor()
      await rwSchedDialog.getByTestId('card-detail-reminders').filter({ hasText: '1 hour before' }).waitFor()
      await rwSchedDialog.getByTestId('card-detail-next-reminder').waitFor()

      // Complete & advance recurring card
      const rwDueBefore = await rwSchedDialog.getByTestId('card-detail-due-badge').textContent()
      await rwSchedDialog.getByTestId('card-due-complete-toggle').click()
      await expect
        .poll(async () => await rwSchedDialog.getByTestId('card-detail-due-badge').textContent())
        .not.toBe(rwDueBefore)
      expect(await rwSchedDialog.getByTestId('card-detail-due-badge').getAttribute('data-due-status')).toBe('future')

      await rwSchedDialog.getByTestId('card-tab-history').click()
      await rwSchedDialog.getByTestId('card-history-item').filter({ hasText: /completed recurring due/i }).waitFor()

      // Live SSE sync: backend clears recurrence & sets overdue dueAt -> badge transitions to overdue live!
      await botsMgr.api.updateTeamCard(leader.id, syncCardId!, {
        recurrence: null,
        dueAt: rwOverdueDueMs,
      })
      await expect
        .poll(async () => await rwSchedDialog.getByTestId('card-detail-due-badge').getAttribute('data-due-status'))
        .toBe('overdue')

      // Mark complete -> badge transitions to complete on dialog and card face
      await rwSchedDialog.getByTestId('card-due-complete-toggle').click()
      await expect
        .poll(async () => await rwSchedDialog.getByTestId('card-detail-due-badge').getAttribute('data-due-status'))
        .toBe('complete')
      await rwSchedDialog.getByTestId('card-detail-close-btn').click()

      expect(
        await page
          .getByTestId('boards-card')
          .filter({ hasText: 'Verify SSE live sync' })
          .getByTestId('card-due-badge')
          .getAttribute('data-due-status'),
      ).toBe('complete')

      expect(await page.locator('[data-testid="bot-boards-view"] [style]').count()).toBe(0)

      // Open PushNotificationSheet from Remote Web and toggle profile-wide cardReminders preference
      await page.getByTestId('boards-back-btn').click()
      await page.getByTestId('bot-menu').click()
      await page.getByTestId('bot-menu-push').click()
      const pushSheet = page.getByTestId('remote-push-sheet')
      await pushSheet.waitFor()
      const cardRemToggle = pushSheet.getByTestId('remote-push-card-reminders-toggle')
      await cardRemToggle.waitFor()
      expect(await cardRemToggle.isChecked()).toBe(true)
      await cardRemToggle.uncheck()
      await expect.poll(() => storedNotifCategories.cardReminders).toBe(false)
      await cardRemToggle.check()
      await expect.poll(() => storedNotifCategories.cardReminders).toBe(true)
      expect(await pushSheet.locator('[style]').count()).toBe(0)
      await pushSheet.getByTestId('remote-push-close').click()

      // 6. Verify Boards sub-view is omitted for sub-bots (navigate directly to sub-bot)
      await page.goto(`${status.url!}/b/sub-worker-rw`, { waitUntil: 'domcontentloaded' })
      await page.getByTestId('bot-chat-title').filter({ hasText: 'RW Worker' }).waitFor()
      expect(await page.getByTestId('bot-boards-toggle').count()).toBe(0)

      expect(cspViolations).toEqual([])
      expect(pageErrors).toEqual([])
    },
  )
})
