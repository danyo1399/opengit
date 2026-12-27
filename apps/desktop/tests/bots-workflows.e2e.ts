import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { cleanupFixtures, createFixture } from './fixture'
import { AI_KEY, configureAi, launchApp, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  await app?.close()
  app = null
  while (cleanups.length > 0) {
    await cleanups.pop()!().catch(() => undefined)
  }
  await cleanupFixtures()
})

async function openWorkflowsView(launched: LaunchedApp): Promise<void> {
  await launched.electron.evaluate(({ BrowserWindow, Menu }) => {
    const viewMenu = Menu.getApplicationMenu()!.getMenuItemById('view')!
    const item = viewMenu.submenu!.items.find((entry) => entry.label === 'Workflows')!
    const win = BrowserWindow.getAllWindows()[0]
    item.click(undefined as never, win, win.webContents)
  })
  await launched.page.getByTestId('workflows-view').waitFor()
}

async function createBot(page: LaunchedApp['page'], name: string, about: string): Promise<void> {
  const pane = page.getByTestId('bots-pane')
  if ((await pane.count()) === 0) {
    await page.getByTestId('toolbar-bots').click()
    await pane.waitFor()
  }
  if ((await page.getByTestId('bot-back').count()) > 0) {
    await page.getByTestId('bot-back').click()
  }
  await page.getByTestId('bots-new').click()
  const dialog = page.getByRole('dialog', { name: 'New bot' })
  await dialog.waitFor()
  await dialog.getByLabel('Name').fill(name)
  await dialog.getByLabel('About').fill(about)
  await dialog.getByRole('button', { name: 'Create bot' }).click()
  await page.getByTestId('bot-chat-title').getByText(name).waitFor()
}

type AiReply = string | { type: 'tool_call'; id: string; name: string; args: Record<string, unknown> }

function sendSseReply(res: import('node:http').ServerResponse, model: string, reply: AiReply): void {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
  const send = (chunk: unknown) => res.write(`data: ${JSON.stringify(chunk)}\n\n`)
  if (typeof reply === 'string') {
    send({
      id: 'chatcmpl-1',
      object: 'chat.completion.chunk',
      created: 1,
      model,
      choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: null }],
    })
    send({
      id: 'chatcmpl-1',
      object: 'chat.completion.chunk',
      created: 1,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    })
  } else {
    send({
      id: 'chatcmpl-1',
      object: 'chat.completion.chunk',
      created: 1,
      model,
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
    })
    send({
      id: 'chatcmpl-1',
      object: 'chat.completion.chunk',
      created: 1,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
    })
  }
  res.write('data: [DONE]\n\n')
  res.end()
}

async function startStandInToolAi(
  handler: (req: { messages: Array<{ role: string; text: string }>; toolNames: string[] }) => AiReply,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as {
        model?: string
        messages?: Array<{ role?: string; content?: unknown }>
        tools?: Array<{ function?: { name?: string } }>
      }
      const messages = (body.messages ?? []).map((m) => ({
        role: m.role ?? '',
        text: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''),
      }))
      const toolNames = (body.tools ?? []).map((t) => t.function?.name ?? '').filter(Boolean)
      const reply = handler({ messages, toolNames })
      sendSseReply(res, body.model ?? 'stand-in', reply)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}

describe('Bot-owned workflows Desktop E2E (issue #148)', () => {
  test(
    'manages bot-owned workflows in the Bots pane (validation, create/edit/test/askUser/actions/toggle/delete), filters in global Workflows view, and preserves disabled workflows on bot deletion',
    async () => {
      const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bot-workflows-e2e-'))
      cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))
      const fixture = await createFixture(async (f) => {
        await f.write('README.md', '# bot-owned workflows demo\n')
        f.commit('Initial commit', '2026-11-01T10:00:00Z')
      })

      app = await launchApp({ openPath: fixture.dir, userDataDir })
      const { page } = app
      await page.getByTestId('repo-view').waitFor()

      // 1. Create a bot and open its Workflows sub-view
      await createBot(page, 'Release Bot', 'Automates release checklists.')
      await page.getByTestId('bot-workflows-toggle').click()
      await page.getByTestId('bot-workflows-view').waitFor()
      await page.getByTestId('bot-workflows-empty').waitFor()

      // 2. New workflow -> verify inline validation errors even when saving from Permissions tab
      await page.getByTestId('bot-workflow-new').click()
      await page.getByTestId('bot-workflow-editor').waitFor()
      expect(await page.getByTestId('bot-workflow-owner-bar').innerText()).toContain('Release Bot')
      expect(await page.getByTestId('bot-workflow-owner-bar').innerText()).toContain('locked')

      await page.getByTestId('bot-workflow-tab-permissions').click()
      await page.getByTestId('workflow-save-perms-btn').click()
      await page.getByTestId('bot-workflow-name-error').waitFor()
      await page.getByTestId('bot-workflow-desc-error').waitFor()

      // 3. Fill valid name, description, and code with ctx.step + ctx.askUser
      await page.getByTestId('bot-workflow-name-input').fill('Release Gate')
      await page.getByTestId('bot-workflow-desc-input').fill('Confirms release readiness before shipping')
      await page.getByTestId('bot-workflow-code-input').fill(`
const prep = await ctx.step('prepare-release', () => ({ version: input.version || '0.0.0' }));
const decision = await ctx.askUser('Ship release?', { choices: ['ship', 'hold'] });
return { version: prep.version, decision };
`.trim())
      await page.getByTestId('bot-workflow-save').click()

      // 4. Add a workflow-scoped issue.context-menu action
      await page.getByTestId('bot-workflow-tab-actions').waitFor()
      await page.getByTestId('bot-workflow-tab-actions').click()
      await page.getByTestId('workflow-action-name-input').fill('Check Release Gate')
      await page.getByTestId('workflow-action-create-btn').click()
      await page.getByTestId('workflow-actions-list').getByText('Check Release Gate').waitFor()

      // 5. Test / Run workflow with JSON input, answer askUser inline, verify step timeline & output
      await page.getByTestId('bot-workflow-tab-runs').click()
      await page.getByTestId('workflow-manual-input').fill('{"version":"2.5.0"}')
      await page.getByTestId('workflow-manual-run-btn').click()

      const runRow = page.getByTestId('workflow-run-row').first()
      await runRow.waitFor()
      await expect.poll(() => runRow.getAttribute('data-run-status')).toBe('waiting')
      await runRow.getByTestId('workflow-run-status').click()
      await page.getByTestId('workflow-ask-user-panel').waitFor()
      await page.getByTestId('workflow-ask-choice-ship').click()

      await expect.poll(() => runRow.getAttribute('data-run-status')).toBe('succeeded')
      expect(await page.getByTestId('workflow-run-output').innerText()).toContain('"version": "2.5.0"')
      expect(await page.getByTestId('workflow-run-output').innerText()).toContain('"decision": "ship"')
      expect(await page.getByTestId('workflow-step-row').count()).toBeGreaterThanOrEqual(2)

      // 6. Back to bot workflows list: verify row metadata, toggle enabled/disabled
      await page.getByTestId('bot-workflow-detail-back').click()
      const wfRow = page.locator('[data-testid="bot-workflow-row"][data-workflow-name="Release Gate"]')
      await wfRow.waitFor()
      expect(await wfRow.getByTestId('bot-workflow-description').innerText()).toContain('Confirms release readiness')
      expect(await wfRow.getByTestId('bot-workflow-owner').innerText()).toContain('Release Bot')
      expect(await wfRow.getByTestId('bot-workflow-last-run').innerText()).toContain('Succeeded')

      // Toggle off and back on
      const toggle = wfRow.getByTestId('bot-workflow-toggle')
      expect(await toggle.getAttribute('aria-checked')).toBe('true')
      await toggle.click()
      await expect.poll(() => toggle.getAttribute('aria-checked')).toBe('false')
      await toggle.click()
      await expect.poll(() => toggle.getAttribute('aria-checked')).toBe('true')

      // 7. Create a second throwaway workflow and delete it with confirmation
      await page.getByTestId('bot-workflow-new').click()
      await page.getByTestId('bot-workflow-name-input').fill('Temp Draft')
      await page.getByTestId('bot-workflow-desc-input').fill('Temporary workflow to test deletion')
      await page.getByTestId('bot-workflow-code-input').fill('return { temp: true };')
      await page.getByTestId('bot-workflow-save').click()
      await page.getByTestId('bot-workflow-detail-back').click()

      const tempRow = page.locator('[data-testid="bot-workflow-row"][data-workflow-name="Temp Draft"]')
      await tempRow.waitFor()
      await tempRow.getByTestId('bot-workflow-delete').click()
      const confirmDialog = page.getByRole('dialog')
      await confirmDialog.waitFor()
      await confirmDialog.getByRole('button', { name: 'Delete', exact: true }).click()
      await expect.poll(() => tempRow.count()).toBe(0)

      // 8. Global Workflows view: verify owner filter & locked run-as selector
      await openWorkflowsView(app)
      const ownerFilter = page.getByTestId('workflows-owner-filter')
      await ownerFilter.waitFor()
      const releaseItem = page.locator('[data-workflow-name="Release Gate"]')
      await releaseItem.waitFor()
      expect(await releaseItem.innerText()).toContain('Owner: Release Bot')

      await ownerFilter.selectOption('system')
      await expect.poll(() => releaseItem.count()).toBe(0)
      await ownerFilter.selectOption('all')
      await releaseItem.waitFor()

      await releaseItem.click()
      await expect.poll(() => page.getByTestId('workflow-run-as-bot').isDisabled()).toBe(true)

      // 9. Switch back to repo tab to delete Release Bot, then return to global Workflows view to verify Release Gate is preserved as unowned & disabled
      await page.locator('[role="tab"] .og-tab__label', { hasText: /^repo$/ }).first().click()
      await page.getByTestId('repo-view').waitFor()
      await page.getByTestId('bot-delete').click()
      const deleteBotDialog = page.getByRole('dialog')
      await deleteBotDialog.waitFor()
      await deleteBotDialog.getByRole('button', { name: 'Delete bot', exact: true }).click()

      await openWorkflowsView(app)
      await expect.poll(async () => {
        const text = await releaseItem.innerText()
        return text.includes('Workspace') && text.includes('disabled')
      }).toBe(true)
      const globalToggle = releaseItem.locator('input[type="checkbox"]')
      expect(await globalToggle.isChecked()).toBe(false)
    },
    60_000,
  )

  test(
    'bot tools create, discover, update, test with bounded wait, inspect runs, and delete owned workflows while keeping drafts disabled',
    async () => {
      const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bot-wf-tools-e2e-'))
      cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

      let step = 0
      let keptWorkflowId = ''
      let tempWorkflowId = ''
      let testedRunId = ''
      const seenTools = new Set<string>()

      const aiServer = await startStandInToolAi(({ messages, toolNames }) => {
        for (const name of toolNames) seenTools.add(name)
        const toolResults = messages.filter((m) => m.role === 'tool')
        const lastToolText = toolResults[toolResults.length - 1]?.text ?? ''

        if (step === 0) {
          step = 1
          return {
            type: 'tool_call',
            id: 'call-1',
            name: 'create_workflow',
            args: {
              name: 'Bot Checker',
              description: 'Checks release payload deterministically',
              code: 'const v = await ctx.step("calc", () => ({ sum: (input.a || 0) + (input.b || 0) })); return v;',
              permissions: ['opengit-read:*'],
            },
          }
        }
        if (step === 1) {
          step = 2
          const m = /id:\s*([0-9a-f-]+)/i.exec(lastToolText)
          keptWorkflowId = m?.[1] ?? ''
          return {
            type: 'tool_call',
            id: 'call-2',
            name: 'create_workflow',
            args: {
              name: 'Disposable Draft',
              description: 'Will be deleted by bot tool',
              code: 'return { bye: true };',
            },
          }
        }
        if (step === 2) {
          step = 3
          const m = /id:\s*([0-9a-f-]+)/i.exec(lastToolText)
          tempWorkflowId = m?.[1] ?? ''
          return {
            type: 'tool_call',
            id: 'call-3',
            name: 'delete_workflow',
            args: { id: tempWorkflowId },
          }
        }
        if (step === 3) {
          step = 4
          return {
            type: 'tool_call',
            id: 'call-4',
            name: 'list_workflows',
            args: { mineOnly: true, query: 'release payload' },
          }
        }
        if (step === 4) {
          step = 5
          return {
            type: 'tool_call',
            id: 'call-5',
            name: 'run_workflow',
            args: { workflowId: keptWorkflowId, input: { a: 19, b: 23 }, wait: true, timeoutMs: 10_000 },
          }
        }
        if (step === 5) {
          step = 6
          const m = /Workflow run ([0-9a-f-]+)/i.exec(lastToolText)
          testedRunId = m?.[1] ?? ''
          return {
            type: 'tool_call',
            id: 'call-6',
            name: 'get_workflow_run',
            args: { runId: testedRunId },
          }
        }
        if (step === 6) {
          step = 7
          return {
            type: 'tool_call',
            id: 'call-7',
            name: 'list_durable_workflow_runs',
            args: { workflowId: keptWorkflowId },
          }
        }
        return `Verified Bot Checker (${keptWorkflowId}) run ${testedRunId} succeeded with sum 42.`
      })
      cleanups.push(() => aiServer.close())

      const fixture = await createFixture(async (f) => {
        await f.write('README.md', '# bot tools demo\n')
        f.commit('Initial commit', '2026-11-01T10:00:00Z')
      })

      app = await launchApp({ openPath: fixture.dir, userDataDir })
      const { page } = app
      await page.getByTestId('repo-view').waitFor()
      await configureAi(page, aiServer.url, 'stand-in', 'openai', AI_KEY)

      await createBot(page, 'Builder Bot', 'Authors and tests its own workflows.')
      const composer = page.getByTestId('bot-input')
      await composer.fill('Create, test, and inspect a checker workflow')
      await composer.press('Enter')

      await page
        .getByTestId('bot-message-assistant')
        .filter({ hasText: 'succeeded with sum 42' })
        .waitFor({ timeout: 25_000 })

      expect(seenTools.has('list_workflows')).toBe(true)
      expect(seenTools.has('create_workflow')).toBe(true)
      expect(seenTools.has('delete_workflow')).toBe(true)
      expect(seenTools.has('run_workflow')).toBe(true)
      expect(seenTools.has('list_durable_workflow_runs')).toBe(true)
      expect(seenTools.has('get_workflow_run')).toBe(true)
      expect(seenTools.has('wait_for_workflow_run')).toBe(true)
      // Verify GitHub Actions list_workflow_runs was NOT overwritten!
      expect(seenTools.has('list_workflow_runs')).toBe(true)

      // Open bot's Workflows sub-view: Bot Checker is present as Draft with Succeeded last run; Disposable Draft is gone
      await page.getByTestId('bot-workflows-toggle').click()
      await page.getByTestId('bot-workflows-view').waitFor()
      const checkerRow = page.locator('[data-testid="bot-workflow-row"][data-workflow-name="Bot Checker"]')
      await checkerRow.waitFor()
      expect(await page.locator('[data-testid="bot-workflow-row"][data-workflow-name="Disposable Draft"]').count()).toBe(0)
      expect(await checkerRow.getByTestId('bot-workflow-state').innerText()).toBe('Draft')
      expect(await checkerRow.getByTestId('bot-workflow-description').innerText()).toContain(
        'Checks release payload deterministically',
      )
      expect(await checkerRow.getByTestId('bot-workflow-last-run').innerText()).toContain('Succeeded')
    },
    60_000,
  )
})
