/**
 * End-to-end tests for #224: consistent >=120px outer border-box minimum height
 * for Bot About, Instructions, and all non-exempt multiline form/editor textareas
 * across the Desktop app (dedicated Bots window + main repository views).
 */
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { cleanupFixtures, createFixture } from './fixture'
import { ensureSectionOpen, launchApp, openBotsWindow, type LaunchedApp } from './harness'
import type { Locator, Page } from 'playwright-core'

let app: LaunchedApp | null = null
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  await app?.close()
  app = null
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup().catch(() => undefined)
  }
  await cleanupFixtures()
})

interface TextareaMetrics {
  minHeight: number
  height: number
  offsetHeight: number
  scrollHeight: number
  clientHeight: number
  resize: string
  top: number
  bottom: number
  left: number
  right: number
}

async function waitForAnimationsSettled(locator: Locator): Promise<void> {
  await locator.evaluate(async (el) => {
    const anims = el.getAnimations({ subtree: true })
    await Promise.allSettled(anims.map((a) => a.finished))
  })
}

async function measureTextarea(locator: Locator): Promise<TextareaMetrics> {
  await locator.waitFor({ state: 'visible' })
  return locator.evaluate((el) => {
    const ta = el as HTMLTextAreaElement
    const style = getComputedStyle(ta)
    const rect = ta.getBoundingClientRect()
    return {
      minHeight: parseFloat(style.minHeight),
      // Round to 0.01px so IEEE-754 float32 zoom division (e.g. 119.999992px at 110% zoom) equals 120.
      height: Math.round(rect.height * 100) / 100,
      offsetHeight: ta.offsetHeight,
      scrollHeight: ta.scrollHeight,
      clientHeight: ta.clientHeight,
      resize: style.resize,
      top: rect.top,
      bottom: rect.bottom,
      left: rect.left,
      right: rect.right,
    }
  })
}

async function assertDialogBotTextareas(dialog: Locator, viewport: { width: number; height: number }) {
  await waitForAnimationsSettled(dialog)
  const about = dialog.getByLabel('About')
  const instructions = dialog.getByLabel(/^Instructions/)

  const aboutM = await measureTextarea(about)
  const instrM = await measureTextarea(instructions)

  expect(aboutM.minHeight).toBeGreaterThanOrEqual(120)
  expect(aboutM.height).toBeGreaterThanOrEqual(120)
  expect(aboutM.offsetHeight).toBeGreaterThanOrEqual(120)
  expect(instrM.minHeight).toBeGreaterThanOrEqual(120)
  expect(instrM.height).toBeGreaterThanOrEqual(120)
  expect(instrM.offsetHeight).toBeGreaterThanOrEqual(120)
  expect(aboutM.resize).toBe('vertical')
  expect(instrM.resize).toBe('vertical')

  // No vertical overlap between About field and Instructions field, and footer stays reachable inside viewport.
  const layout = await dialog.evaluate((dlg) => {
    const body = dlg.querySelector('.og-dialog__body') as HTMLElement
    const footer = dlg.querySelector('.og-dialog__footer') as HTMLElement
    const fields = Array.from(body.querySelectorAll(':scope > .og-field--textarea')) as HTMLElement[]
    const fieldRects = fields.map((f) => {
      const r = f.getBoundingClientRect()
      const label = f.querySelector('.og-field__label')?.getBoundingClientRect()
      const ta = f.querySelector('textarea')!.getBoundingClientRect()
      return {
        top: r.top,
        bottom: r.bottom,
        labelBottom: label ? label.bottom : r.top,
        taTop: ta.top,
        taBottom: ta.bottom,
      }
    })
    const footerRect = footer.getBoundingClientRect()
    return {
      fieldRects,
      footerTop: footerRect.top,
      footerBottom: footerRect.bottom,
      bodyScrollHeight: body.scrollHeight,
      bodyClientHeight: body.clientHeight,
      dialogRight: dlg.getBoundingClientRect().right,
    }
  })

  expect(layout.fieldRects).toHaveLength(2)
  for (const field of layout.fieldRects) {
    expect(field.labelBottom).toBeLessThanOrEqual(field.taTop + 1)
    expect(field.taBottom).toBeLessThanOrEqual(field.bottom + 1)
  }
  expect(layout.fieldRects[0].bottom).toBeLessThanOrEqual(layout.fieldRects[1].top + 1)
  expect(layout.footerBottom).toBeLessThanOrEqual(viewport.height + 2)
  expect(layout.dialogRight).toBeLessThanOrEqual(viewport.width + 2)
  return { aboutM, instrM, layout }
}

/** Stand-in `gh` script for IssueView and PullRequestView comment box verification. */
async function createGhStandIn(fixture: Awaited<ReturnType<typeof createFixture>>) {
  const binDir = fixture.path('bin')
  await fs.mkdir(binDir, { recursive: true })
  const ghPath = path.join(binDir, 'gh')
  const script = `#!/bin/sh
cmd="$1"
sub="$2"
if [ "$cmd" = "auth" ] && [ "$sub" = "status" ]; then
  echo '{"hosts":{"github.com":[{"state":"success","active":true,"host":"github.com","login":"octocat"}]}}'
  exit 0
fi
if [ "$cmd" = "api" ] && [ "$sub" = "user" ]; then
  echo "octocat"
  exit 0
fi
if [ "$cmd" = "issue" ] && [ "$sub" = "list" ]; then
  echo '[{"number":42,"title":"Textarea height issue","state":"OPEN","stateReason":"","url":"https://github.com/octocat/demo/issues/42","createdAt":"2026-11-01T10:00:00Z","updatedAt":"2026-11-03T10:00:00Z","author":{"login":"octocat"},"labels":[],"assignees":[{"login":"octocat"}]}]'
  exit 0
fi
if [ "$cmd" = "issue" ] && [ "$sub" = "view" ]; then
  echo '{"number":42,"title":"Textarea height issue","body":"Details here.","state":"OPEN","stateReason":"","url":"https://github.com/octocat/demo/issues/42","createdAt":"2026-11-01T10:00:00Z","updatedAt":"2026-11-03T10:00:00Z","author":{"login":"octocat"},"labels":[],"assignees":[{"login":"octocat"}],"comments":[]}'
  exit 0
fi
if [ "$cmd" = "api" ] && [ "$sub" = "graphql" ]; then
  echo '{"data":{"repository":{"mergeCommitAllowed":true,"squashMergeAllowed":true,"rebaseMergeAllowed":false,"pullRequest":{"number":7,"title":"Test PR","body":"PR description.","state":"OPEN","isDraft":false,"url":"https://github.com/octocat/demo/pull/7","headRefName":"feature/demo","headRefOid":"1111111111111111111111111111111111111111","baseRefName":"main","createdAt":"2026-11-01T10:00:00Z","updatedAt":"2026-11-03T10:00:00Z","author":{"login":"octocat","avatarUrl":""},"reviewDecision":"APPROVED","mergeable":"MERGEABLE","additions":1,"deletions":0,"changedFiles":1,"comments":{"nodes":[]},"reviews":{"nodes":[]},"reviewRequests":{"nodes":[]},"assignees":{"nodes":[]},"labels":{"nodes":[]},"commits":{"nodes":[]}}}}}'
  exit 0
fi
if [ "$cmd" = "pr" ] && [ "$sub" = "list" ]; then
  echo '[{"number":7,"title":"Test PR","state":"OPEN","isDraft":false,"url":"https://github.com/octocat/demo/pull/7","headRefName":"feature/demo","headRefOid":"1111111111111111111111111111111111111111","headRepository":{"name":"demo"},"headRepositoryOwner":{"login":"octocat"},"isCrossRepository":false,"baseRefName":"main","createdAt":"2026-11-01T10:00:00Z","updatedAt":"2026-11-03T10:00:00Z","author":{"login":"octocat"},"reviewDecision":"APPROVED","mergeable":"MERGEABLE","statusCheckRollup":[],"additions":1,"deletions":0,"changedFiles":1}]'
  exit 0
fi
if [ "$cmd" = "pr" ] && [ "$sub" = "view" ]; then
  echo '{"number":7,"title":"Test PR","body":"PR description.","state":"OPEN","isDraft":false,"url":"https://github.com/octocat/demo/pull/7","headRefName":"feature/demo","headRefOid":"1111111111111111111111111111111111111111","headRepository":{"name":"demo"},"headRepositoryOwner":{"login":"octocat"},"isCrossRepository":false,"baseRefName":"main","createdAt":"2026-11-01T10:00:00Z","updatedAt":"2026-11-03T10:00:00Z","author":{"login":"octocat"},"reviewDecision":"APPROVED","mergeable":"MERGEABLE","statusCheckRollup":[],"additions":1,"deletions":0,"changedFiles":1,"comments":[],"reviews":[],"files":[]}'
  exit 0
fi
echo '[]'
exit 0
`
  await fs.writeFile(ghPath, script, { mode: 0o755 })
  return binDir
}

async function openPreferencesAi(page: Page) {
  const prefTab = page.getByRole('tab', { name: 'Preferences' })
  if (await prefTab.count()) await prefTab.click()
  else await page.getByRole('tablist', { name: 'Open repositories' }).getByRole('button', { name: 'Preferences', exact: true }).click()
  await page.getByTestId('preferences').waitFor()
  await page.locator('.og-pref__nav').getByRole('button', { name: 'AI', exact: true }).click()
}

async function openWorkflowsView(launched: LaunchedApp): Promise<void> {
  await launched.electron.evaluate(({ BrowserWindow, Menu }) => {
    const viewMenu = Menu.getApplicationMenu()!.getMenuItemById('view')!
    const item = viewMenu.submenu!.items.find((entry) => entry.label === 'Workflows')!
    const win = BrowserWindow.getAllWindows()[0]
    item.click(undefined as never, win, win.webContents)
  })
  await launched.page.getByTestId('workflows-view').waitFor()
}

describe('Multiline textarea >=120px minimum height (Desktop)', () => {
  test(
    'enforces >=120px on Bot Create, Edit, and Edit team member dialogs across normal, narrow 360px, and short constrained Bots windows',
    { timeout: 90_000 },
    async () => {
      const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-textarea-bots-e2e-'))
      cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

      app = await launchApp({ userDataDir })
      const { page, electron } = app
      await page.getByTestId('welcome-view').waitFor()

      // Seed two bots (one long About/Instructions, one short) and a team member (sub-bot).
      const longAbout = Array.from({ length: 18 }, (_, i) => `About line ${i + 1}: domain expertise & notes.`).join('\n')
      const longInstructions = Array.from({ length: 14 }, (_, i) => `${i + 1}. Follow rule #${i + 1} carefully.`).join('\n')

      const seeded = (await page.evaluate(
        async ({ longAbout: a, longInstructions: instr }) => {
          const botLong = (await window.opengit.invoke('bots.create', [
            { name: 'Long Bot', about: a, instructions: instr },
          ])) as { ok: boolean; value: { id: string } }
          const botShort = (await window.opengit.invoke('bots.create', [
            { name: 'Short Bot', about: 'Brief.', instructions: 'Be brief.' },
          ])) as { ok: boolean; value: { id: string } }
          const sub = (await window.opengit.invoke('bots.create', [
            {
              name: 'Sub Helper',
              about: 'Sub-bot short about.',
              instructions: 'Sub-bot short instructions.',
              parentBotId: botLong.value.id,
            },
          ])) as { ok: boolean; value: { id: string } }
          return {
            longId: botLong.value.id,
            shortId: botShort.value.id,
            subId: sub.value.id,
          }
        },
        { longAbout, longInstructions },
      )) as { longId: string; shortId: string; subId: string }

      const botsPage = await openBotsWindow(app)
      const botsBw = await electron.browserWindow(botsPage)
      await botsPage.getByTestId('bots-list').waitFor()

      // Helper to resize the dedicated Bots window and return its actual CSS viewport dimensions.
      const resizeBots = async (width: number, height: number) => {
        await botsBw.evaluate((w, b) => w.setContentSize(b.width, b.height), { width, height })
        await expect.poll(() => botsBw.evaluate((w) => w.getContentSize())).toEqual([width, height])
        return botsPage.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }))
      }

      // 1. Create bot dialog at normal, constrained short, and narrow 360px sizes.
      const normalVp = await resizeBots(920, 720)
      await botsPage.getByTestId('bots-new').click()
      const createDialog = botsPage.getByRole('dialog')
      await createDialog.getByRole('heading', { name: 'New bot' }).waitFor()
      await assertDialogBotTextareas(createDialog, normalVp)

      // Short height constraint: About & Instructions must NEVER collapse below 120px; dialog body scrolls.
      const shortVp = await resizeBots(920, 480)
      const shortCreate = await assertDialogBotTextareas(createDialog, shortVp)
      expect(shortCreate.layout.bodyScrollHeight).toBeGreaterThan(shortCreate.layout.bodyClientHeight)

      // Narrow 360px Bots window: About & Instructions remain >=120px, zero horizontal clip.
      const narrowVp = await resizeBots(360, 520)
      await assertDialogBotTextareas(createDialog, narrowVp)

      // Validation error beneath Instructions must not shrink/clip under vertical constraint.
      await createDialog.getByLabel('Name').fill('Validation Bot')
      await createDialog.getByLabel(/^Instructions/).fill('x'.repeat(33 * 1024))
      await createDialog.getByRole('button', { name: 'Create bot' }).click()
      const errorText = createDialog.locator('.og-field--textarea .og-error-text')
      await errorText.waitFor({ state: 'visible' })
      const errorMetrics = await errorText.evaluate((el) => {
        const style = getComputedStyle(el)
        const rect = el.getBoundingClientRect()
        return { flexShrink: style.flexShrink, height: rect.height }
      })
      expect(errorMetrics.flexShrink).toBe('0')
      expect(errorMetrics.height).toBeGreaterThan(10)
      await assertDialogBotTextareas(createDialog, narrowVp)

      // Manual vertical resize: taller works, shrinking below 120px is clamped, and subsequent typing stays >=120px.
      await resizeBots(920, 760)
      const createAbout = createDialog.getByLabel('About')
      await createAbout.fill('Short note.')
      const beforeManual = await measureTextarea(createAbout)
      expect(beforeManual.height).toBeGreaterThanOrEqual(120)
      await createAbout.evaluate((el) => {
        ;(el as HTMLTextAreaElement).style.height = '240px'
      })
      expect((await measureTextarea(createAbout)).height).toBeGreaterThanOrEqual(238)
      await createAbout.evaluate((el) => {
        ;(el as HTMLTextAreaElement).style.height = '40px'
      })
      expect((await measureTextarea(createAbout)).height).toBeGreaterThanOrEqual(120)
      await createAbout.fill('Still short.')
      expect((await measureTextarea(createAbout)).height).toBeGreaterThanOrEqual(120)

      await createDialog.getByRole('button', { name: 'Cancel' }).click()
      await createDialog.waitFor({ state: 'detached' })

      // 2. Edit bot dialog: Long Bot (long values) -> switch to Short Bot (short values) under constrained height.
      const editVp = await resizeBots(920, 520)
      await botsPage.locator(`[data-testid="bot-row"][data-bot-id="${seeded.longId}"]`).click()
      await botsPage.getByTestId('bot-input').waitFor()
      // Verify exempt chat composer remains compact (~56px min-height).
      const chatComposerMin = await botsPage
        .locator('textarea.og-chat__input')
        .evaluate((el) => parseFloat(getComputedStyle(el).minHeight))
      expect(chatComposerMin).toBe(56)

      await botsPage.getByTestId('bot-edit').click()
      const editLongDialog = botsPage.getByRole('dialog')
      await editLongDialog.getByRole('heading', { name: 'Edit bot' }).waitFor()
      await assertDialogBotTextareas(editLongDialog, editVp)
      await editLongDialog.getByRole('button', { name: 'Cancel' }).click()
      await editLongDialog.waitFor({ state: 'detached' })

      // Switch to Short Bot and verify clean recomputation >=120px with no stale sub-floor height.
      await botsPage.locator(`[data-testid="bot-row"][data-bot-id="${seeded.shortId}"]`).click()
      await botsPage.getByTestId('bot-edit').click()
      const editShortDialog = botsPage.getByRole('dialog')
      await editShortDialog.getByRole('heading', { name: 'Edit bot' }).waitFor()
      await assertDialogBotTextareas(editShortDialog, editVp)
      await editShortDialog.getByRole('button', { name: 'Cancel' }).click()
      await editShortDialog.waitFor({ state: 'detached' })

      // 3. Edit team member (sub-bot) dialog at constrained & narrow 360px window.
      await botsPage.locator(`[data-testid="bot-row"][data-bot-id="${seeded.longId}"]`).click()
      await botsPage.getByTestId('bot-members-toggle').click()
      await botsPage.getByTestId('bot-members-view').waitFor()
      await botsPage
        .locator(`[data-testid="bot-team-participant"][data-bot-id="${seeded.subId}"]`)
        .getByTestId('team-member-open')
        .click()
      await botsPage.getByTestId('bot-edit').click()
      const editSubDialog = botsPage.getByRole('dialog')
      await editSubDialog.getByRole('heading', { name: 'Edit team member' }).waitFor()
      await assertDialogBotTextareas(editSubDialog, editVp)

      const narrowSubVp = await resizeBots(360, 500)
      await assertDialogBotTextareas(editSubDialog, narrowSubVp)
      await editSubDialog.getByRole('button', { name: 'Cancel' }).click()
      await editSubDialog.waitFor({ state: 'detached' })
    },
  )

  test(
    'enforces >=120px on commit/stash, interactive rebase, issue/PR comment, workflow JSON, and AI prompt override textareas',
    { timeout: 90_000 },
    async () => {
      const fixture = await createFixture(async (f) => {
        await f.write('a.txt', '1\n')
        f.commit('Base commit', '2026-11-01T10:00:00Z')
        await f.write('b.txt', '2\n')
        f.commit('Second commit', '2026-11-02T10:00:00Z')
        await f.write('c.txt', '3\n')
        f.commit('Third commit', '2026-11-03T10:00:00Z')
        f.git(['remote', 'add', 'origin', 'https://github.com/octocat/demo.git'])
        // Leave an unstaged change so RightPanel WIP commit/stash form is active.
        await f.write('c.txt', '3\nchanged\n')
      })
      const binDir = await createGhStandIn(fixture)
      const baseSha = fixture.git(['rev-parse', 'HEAD~2']).trim()
      const thirdSha = fixture.git(['rev-parse', 'HEAD']).trim()

      app = await launchApp({ openPath: fixture.dir, path: binDir })
      const { page } = app
      await page.getByTestId('repo-view').waitFor()

      // 1. Commit description (.og-wip__description) & Stash message (.og-wip__stash-input)
      await page.keyboard.press('ControlOrMeta+k')
      await page.getByTestId('commit-panel').waitFor()
      const commitDesc = page.getByTestId('commit-description')
      const commitMetrics = await measureTextarea(commitDesc)
      expect(commitMetrics.minHeight).toBeGreaterThanOrEqual(120)
      expect(commitMetrics.height).toBeGreaterThanOrEqual(120)
      expect(await page.getByTestId('commit-button').isVisible()).toBe(true)

      await page.getByTestId('stash-tab').click()
      const stashInput = page.getByTestId('stash-message')
      const stashMetrics = await measureTextarea(stashInput)
      expect(stashMetrics.minHeight).toBeGreaterThanOrEqual(120)
      expect(stashMetrics.height).toBeGreaterThanOrEqual(120)
      expect(await page.getByTestId('stash-changes').isVisible()).toBe(true)

      // 2. Interactive rebase message (.og-rebase__message)
      await page.locator(`[data-testid="graph-row"][data-sha="${baseSha}"]`).click({ button: 'right' })
      await page.getByRole('menuitem', { name: /Rebase main onto this commit/ }).click()
      await page.getByLabel(`Action for ${thirdSha.slice(0, 7)}`).selectOption('reword')
      const rebaseMsg = page.getByLabel(`Message for ${thirdSha.slice(0, 7)}`)
      const rebaseMetrics = await measureTextarea(rebaseMsg)
      expect(rebaseMetrics.minHeight).toBeGreaterThanOrEqual(120)
      expect(rebaseMetrics.height).toBeGreaterThanOrEqual(120)
      await page.getByRole('button', { name: 'Cancel' }).click()

      // 3. Issue & PR comment boxes (.og-issue__comment-box)
      await ensureSectionOpen(page, 'issues')
      await page.getByText('Textarea height issue').click()
      const issueComment = page.getByLabel('Write a comment')
      const issueCommentMetrics = await measureTextarea(issueComment)
      expect(issueCommentMetrics.minHeight).toBeGreaterThanOrEqual(120)
      expect(issueCommentMetrics.height).toBeGreaterThanOrEqual(120)

      await ensureSectionOpen(page, 'pull-requests')
      await page.getByTestId('pull-request-7').click()
      const prComment = page.getByLabel('Write a comment or review')
      const prCommentMetrics = await measureTextarea(prComment)
      expect(prCommentMetrics.minHeight).toBeGreaterThanOrEqual(120)
      expect(prCommentMetrics.height).toBeGreaterThanOrEqual(120)

      // 4. Workflow JSON manual input (.og-workflows__json)
      await page.evaluate(() =>
        window.opengit.invoke('workflows.create', [
          {
            name: 'Textarea Check Workflow',
            description: 'Verify workflow JSON input floor.',
            code: 'return { ok: true }',
            enabled: true,
          },
        ]),
      )
      await openWorkflowsView(app)
      await page.locator('[data-workflow-name="Textarea Check Workflow"]').click()
      await page.getByTestId('workflow-tab-runs').click()
      const workflowJson = page.getByTestId('workflow-manual-input')
      const workflowJsonMetrics = await measureTextarea(workflowJson)
      expect(workflowJsonMetrics.minHeight).toBeGreaterThanOrEqual(120)
      expect(workflowJsonMetrics.height).toBeGreaterThanOrEqual(120)

      // 5. Preferences › AI › Custom instructions (.og-ai-prompt-block__textarea)
      await openPreferencesAi(page)
      const aiPrompt = page.locator('textarea.og-ai-prompt-block__textarea').first()
      await aiPrompt.scrollIntoViewIfNeeded()
      const aiPromptMetrics = await measureTextarea(aiPrompt)
      expect(aiPromptMetrics.minHeight).toBeGreaterThanOrEqual(120)
      expect(aiPromptMetrics.height).toBeGreaterThanOrEqual(120)
    },
  )
})
