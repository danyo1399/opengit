import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { cleanupFixtures, createFixture, type Fixture } from './fixture'
import { AI_KEY, configureAi, ensureSectionOpen, launchApp, openBotsWindow, waitFor, type LaunchedApp } from './harness'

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

const ago = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString()

async function openWorkflowsView(launched: LaunchedApp): Promise<void> {
  await launched.electron.evaluate(({ BrowserWindow, Menu }) => {
    const viewMenu = Menu.getApplicationMenu()!.getMenuItemById('view')!
    const item = viewMenu.submenu!.items.find((entry) => entry.label === 'Workflows')!
    const win = BrowserWindow.getAllWindows()[0]
    item.click(undefined as never, win, win.webContents)
  })
  await launched.page.getByTestId('workflows-view').waitFor()
}

async function setupGitHubCommentFixture(): Promise<Fixture> {
  return createFixture(async (f) => {
    await f.write('README.md', '# demo\n')
    const first = f.commit('First', '2026-11-01T10:00:00Z')
    f.git(['remote', 'add', 'origin', 'https://github.com/octocat/demo.git'])
    f.git(['update-ref', 'refs/remotes/origin/main', first])
    f.git(['branch', '--set-upstream-to=origin/main', 'main'])

    await fs.mkdir(f.path('bin'), { recursive: true })
    await fs.writeFile(
      f.path('issues.json'),
      JSON.stringify([
        {
          number: 12,
          title: 'Workflow action test issue',
          state: 'OPEN',
          stateReason: '',
          author: { login: 'linus' },
          url: 'https://github.com/octocat/demo/issues/12',
          createdAt: ago(200),
          updatedAt: ago(10),
          labels: [{ name: 'triage' }],
          assignees: [],
        },
      ]),
    )
    await fs.writeFile(
      f.path('issue-12.json'),
      JSON.stringify({
        number: 12,
        title: 'Workflow action test issue',
        state: 'OPEN',
        stateReason: '',
        author: { login: 'linus' },
        url: 'https://github.com/octocat/demo/issues/12',
        createdAt: ago(200),
        updatedAt: ago(10),
        labels: [{ name: 'triage' }],
        assignees: [],
        body: 'Original body for workflow test.',
        comments: [],
      }),
    )

    const ghScript = `#!/bin/sh
D='${f.root}'
case "$1 $2" in
  'api user') echo ada ;;
  'auth status') echo '{"hosts":{"github.com":[{"state":"success","active":true,"host":"github.com","login":"ada"}]}}' ;;
  'pr list') echo '[]' ;;
  'run list') echo '[]' ;;
  'issue list') cat "$D/issues.json" ;;
  'issue view') cat "$D/issue-$3.json" ;;
  'issue comment')
    printf "%s" "$7" > "$D/last-comment.txt"
    cat "$D/issue-$3.json"
    ;;
  *) echo '[]' ;;
esac
`
    await fs.writeFile(path.join(f.path('bin'), 'gh'), ghScript, { mode: 0o755 })
  })
}

type AiReply = string | { type: 'tool_call'; id: string; name: string; args: Record<string, unknown> }

function sendSseReply(res: import('node:http').ServerResponse, model: string, reply: AiReply): void {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
  const send = (chunk: unknown) => res.write(`data: ${JSON.stringify(chunk)}\n\n`)
  if (typeof reply === 'string') {
    send({ id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: null }] })
    send({ id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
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
            tool_calls: [{ index: 0, id: reply.id, type: 'function', function: { name: reply.name, arguments: JSON.stringify(reply.args) } }],
          },
          finish_reason: null,
        },
      ],
    })
    send({ id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })
  }
  res.write('data: [DONE]\n\n')
  res.end()
}

async function startStandInToolAi(handler: (req: { messages: Array<{ role: string; text: string }>; toolNames: string[] }) => AiReply): Promise<{ url: string; close: () => Promise<void> }> {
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

describe('code-mode durable workflows and custom issue actions E2E', () => {
  test('creates a workflow + custom issue action in UI, runs it from an issue context menu, and executes view_issue and comment_on_issue', async () => {
    const fixture = await setupGitHubCommentFixture()
    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()

    // 1. Open Workflows view and create a workflow calling view_issue and comment_on_issue
    await openWorkflowsView(app)
    await page.getByTestId('workflow-new-btn').click()
    await page.getByTestId('workflow-name-input').fill('Acknowledge Issue')
    await page.getByTestId('workflow-code-input').fill(`
const viewed = await ctx.tools.view_issue({
  provider: input.provider,
  repoPath: input.repoPath,
  issue: input.issue.number,
});
const commentBody = 'Workflow acknowledged: ' + viewed.details.issue.title;
await ctx.tools.comment_on_issue({
  provider: input.provider,
  repoPath: input.repoPath,
  issue: input.issue.number,
  body: commentBody,
});
return { commented: commentBody };
`.trim())

    // Grant comment_on_issue permission alongside default opengit-read:*
    await page.getByTestId('workflow-tab-permissions').click()
    await page.getByTestId('workflow-custom-perm-input').fill('comment_on_issue')
    await page.getByTestId('workflow-custom-perm-add').click()
    await page.getByTestId('workflow-save-perms-btn').click()

    // Wait for workflow to be saved & bound to an issue.context-menu action
    await page.getByTestId('workflow-tab-actions').waitFor()
    await page.getByTestId('workflow-tab-actions').click()
    await page.getByTestId('workflow-action-name-input').fill('Acknowledge via workflow')
    await page.getByTestId('workflow-action-create-btn').click()
    await page.getByTestId('workflow-actions-list').getByText('Acknowledge via workflow').waitFor()

    // 2. Switch back to repo tab and invoke the custom action from the issue context menu
    await page.locator('[role="tab"] .og-tab__label', { hasText: /^repo$/ }).first().click()
    await page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(page, 'issues')

    const issueRow = page.getByTestId('issue-12')
    await issueRow.waitFor()
    await issueRow.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Acknowledge via workflow' }).click()

    // 3. Verify gh issue comment ran and inspect the step/tool timeline in Workflows view
    const commentFile = fixture.path('last-comment.txt')
    await waitFor(
      () => fs.readFile(commentFile, 'utf8').catch(() => ''),
      (text) => text.includes('Workflow acknowledged: Workflow action test issue'),
      'workflow comment_on_issue to write comment',
    )

    await openWorkflowsView(app)
    await page.locator('[data-workflow-name="Acknowledge Issue"]').click()
    await page.getByTestId('workflow-tab-runs').click()
    const runRow = page.getByTestId('workflow-run-row').first()
    await runRow.waitFor()
    await expect.poll(() => runRow.getAttribute('data-run-status')).toBe('succeeded')
    await runRow.getByTestId('workflow-run-status').click()

    const stepRows = page.getByTestId('workflow-step-row')
    await expect.poll(() => stepRows.count()).toBeGreaterThanOrEqual(2)
    const detailText = await page.getByTestId('workflow-run-detail').innerText()
    expect(detailText).toContain('view_issue')
    expect(detailText).toContain('comment_on_issue')
    expect(detailText).toContain('Workflow acknowledged: Workflow action test issue')
  })

  test('pauses a waiting workflow run, survives an app restart, resumes, and answers askUser to completion', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-workflows-restart-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    // Launch 1: create workflow with ctx.step + ctx.askUser, run it, pause it while waiting
    app = await launchApp({ userDataDir })
    let { page } = app
    await page.getByTestId('welcome-view').waitFor()
    await openWorkflowsView(app)

    await page.getByTestId('workflow-new-btn').click()
    await page.getByTestId('workflow-name-input').fill('Approval Flow')
    await page.getByTestId('workflow-code-input').fill(`
const startedAt = await ctx.step('capture-start', () => ({ at: ctx.now(), tag: input.tag }));
const answer = await ctx.askUser('Approve release?', { choices: ['approve', 'reject'] });
return { startedAt, answer };
`.trim())
    await page.getByTestId('workflow-save-btn').click()
    await page.getByTestId('workflow-tab-runs').waitFor()
    await page.getByTestId('workflow-tab-runs').click()

    await page.getByTestId('workflow-manual-input').fill('{"tag":"v1.2.3"}')
    await page.getByTestId('workflow-manual-run-btn').click()

    const runRow = page.getByTestId('workflow-run-row').first()
    await runRow.waitFor()
    await expect.poll(() => runRow.getAttribute('data-run-status')).toBe('waiting')

    // Pause while waiting
    await page.getByTestId('workflow-run-pause').first().click()
    await expect.poll(() => runRow.getAttribute('data-run-status')).toBe('paused')

    // Close and relaunch Electron on the same userDataDir
    await app.close()
    app = null

    app = await launchApp({ userDataDir })
    page = app.page
    await page.getByTestId('welcome-view').waitFor()
    await openWorkflowsView(app)

    await page.locator('[data-workflow-name="Approval Flow"]').click()
    await page.getByTestId('workflow-tab-runs').click()

    const restoredRow = page.getByTestId('workflow-run-row').first()
    await restoredRow.waitFor()
    expect(await restoredRow.getAttribute('data-run-status')).toBe('paused')

    // Resume after restart -> returns to waiting on askUser
    await page.getByTestId('workflow-run-resume').first().click()
    await expect.poll(() => restoredRow.getAttribute('data-run-status')).toBe('waiting')

    await restoredRow.getByTestId('workflow-run-status').click()
    await page.getByTestId('workflow-ask-user-panel').waitFor()
    await page.getByTestId('workflow-ask-choice-approve').click()

    await expect.poll(() => restoredRow.getAttribute('data-run-status')).toBe('succeeded')
    const output = await page.getByTestId('workflow-run-output').innerText()
    expect(output).toContain('"tag": "v1.2.3"')
    expect(output).toContain('"answer": "approve"')
  })

  test('bot workflow tools create, update, and run workflows while keeping bot-authored items disabled until user enables', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-workflows-bot-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    let turn = 0
    let createdWorkflowId = ''
    const seenToolNames = new Set<string>()

    const aiServer = await startStandInToolAi(({ messages, toolNames }) => {
      for (const name of toolNames) seenToolNames.add(name)
      const toolResults = messages.filter((m) => m.role === 'tool')
      if (turn === 0) {
        turn = 1
        return { type: 'tool_call', id: 'tc-1', name: 'list_workflows', args: {} }
      }
      if (turn === 1) {
        turn = 2
        return {
          type: 'tool_call',
          id: 'tc-2',
          name: 'create_workflow',
          args: {
            name: 'Bot Echo Draft',
            description: 'Authored by bot',
            code: 'return { echoed: input.msg || "hi" };',
            permissions: ['opengit-read:*'],
          },
        }
      }
      if (turn === 2) {
        turn = 3
        const lastToolText = toolResults[toolResults.length - 1]?.text ?? ''
        const idMatch = /id:\s*([0-9a-f-]+)/i.exec(lastToolText)
        createdWorkflowId = idMatch?.[1] ?? ''
        return {
          type: 'tool_call',
          id: 'tc-3',
          name: 'update_workflow',
          args: {
            id: createdWorkflowId,
            code: 'return { echoed: "v2:" + (input.msg || "hi") };',
          },
        }
      }
      if (turn === 3) {
        turn = 4
        return {
          type: 'tool_call',
          id: 'tc-4',
          name: 'run_workflow',
          args: {
            workflowId: createdWorkflowId,
            input: { msg: 'hello' },
          },
        }
      }
      return 'Created, updated, and ran Bot Echo Draft.'
    })
    cleanups.push(() => aiServer.close())

    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# bot workflow demo\n')
      f.commit('Initial commit', '2026-11-01T10:00:00Z')
    })

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, aiServer.url, 'stand-in', 'openai', AI_KEY)

    // Create a bot and send a message triggering list_workflows -> create_workflow -> update_workflow -> run_workflow
    const botsPage = await openBotsWindow(app, { trigger: 'tab-bar' })
    await botsPage.getByTestId('bots-new').click()
    const dialog = botsPage.getByRole('dialog', { name: 'New bot' })
    await dialog.waitFor()
    await dialog.getByLabel('Name').fill('Workflow Author Bot')
    await dialog.getByLabel('About').fill('Author durable workflows.')
    await dialog.getByRole('button', { name: 'Create bot' }).click()
    await botsPage.getByTestId('bot-chat-title').getByText('Workflow Author Bot').waitFor()

    const composer = botsPage.getByTestId('bot-input')
    await composer.waitFor()
    await composer.fill('Create and run a draft echo workflow')
    await composer.press('Enter')

    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Created, updated, and ran Bot Echo Draft.' }).waitFor({ timeout: 25_000 })
    expect(seenToolNames.has('list_workflows')).toBe(true)
    expect(seenToolNames.has('create_workflow')).toBe(true)
    expect(seenToolNames.has('update_workflow')).toBe(true)
    expect(seenToolNames.has('run_workflow')).toBe(true)

    // Open Workflows view: bot-authored workflow is present, at rev 2, starts DISABLED, and its bot-triggered run succeeded!
    await openWorkflowsView(app)
    const botWfItem = page.locator('[data-workflow-name="Bot Echo Draft"]')
    await botWfItem.waitFor()
    const itemText = await botWfItem.innerText()
    expect(itemText).toContain('bot')
    expect(itemText).toContain('rev 2')
    expect(itemText).toContain('disabled')

    const checkbox = botWfItem.locator('input[type="checkbox"]')
    expect(await checkbox.isChecked()).toBe(false)

    // Inspect the bot-triggered run output
    await botWfItem.click()
    await page.getByTestId('workflow-tab-runs').click()
    const runRow = page.getByTestId('workflow-run-row').first()
    await runRow.waitFor()
    await expect.poll(() => runRow.getAttribute('data-run-status')).toBe('succeeded')
    await runRow.getByTestId('workflow-run-status').click()
    expect(await page.getByTestId('workflow-run-output').innerText()).toContain('"echoed": "v2:hello"')

    // User enables the draft workflow
    await checkbox.click()
    await expect.poll(() => checkbox.isChecked()).toBe(true)
  })
})
