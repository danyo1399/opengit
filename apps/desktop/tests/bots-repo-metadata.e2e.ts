import { promises as fs, realpathSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { cleanupFixtures, createFixture } from './fixture'
import { AI_KEY, configureAi, launchApp, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  await app?.close()
  app = null
  while (cleanups.length > 0) {
    await cleanups.pop()!().catch(() => undefined)
  }
  await cleanupFixtures()
})

interface AiMessage {
  role: string
  text: string
}

interface AiRequestInfo {
  messages: AiMessage[]
  lastUser: string
}

type AiReply =
  | string
  | { type: 'tool_call'; id: string; name: string; args: Record<string, unknown> }

function extractContentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === 'object' && 'text' in part ? String((part as { text: unknown }).text) : ''))
      .join('')
  }
  return ''
}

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

async function startMultiTurnAi(
  handler: (req: AiRequestInfo) => AiReply | Promise<AiReply>,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      void (async () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as {
          model?: string
          messages?: { role?: string; content?: unknown }[]
        }
        const messages: AiMessage[] = (body.messages ?? []).map((m) => ({
          role: m.role ?? '',
          text: extractContentText(m.content),
        }))
        const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.text ?? ''
        const reply = await handler({ messages, lastUser })
        sendSseReply(res, body.model ?? 'stand-in', reply)
      })().catch((error: unknown) => {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: error instanceof Error ? error.message : String(error) } }))
      })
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

async function createBot(page: LaunchedApp['page'], name: string, profile: string): Promise<void> {
  await page.getByTestId('toolbar-bots').click()
  await page.getByTestId('bots-pane').waitFor()
  await page.getByTestId('bots-new').click()
  const dialog = page.getByRole('dialog', { name: 'New bot' })
  await dialog.waitFor()
  await dialog.getByLabel('Name').fill(name)
  await dialog.getByLabel('Profile').fill(profile)
  await dialog.getByRole('button', { name: 'Create bot' }).click()
  await page.getByTestId('bot-chat-title').getByText(name).waitFor()
}

describe('Bots OpenGit repository metadata E2E', () => {
  test('persists UI branch/worktree pins and exposes effective default branch override, alias, settings, and sanitized remotes across restart without an open repo tab', async () => {
    const wtRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-meta-wt-'))
    cleanups.push(() => fs.rm(wtRoot, { recursive: true, force: true }))
    const wtAlphaRaw = path.join(wtRoot, 'wt-alpha')

    const fixture = await createFixture(async (f) => {
      const bareOrigin = f.path('origin.git')
      f.git(['init', '--bare', '-q', '-b', 'main', bareOrigin])
      f.git(['remote', 'add', 'origin', bareOrigin])
      f.git(['remote', 'add', 'upstream', 'https://alice:e2e_secret_token_999@github.com/octocat/demo.git'])

      await f.write('README.md', '# metadata demo\n')
      f.commit('Initial commit', '2026-11-01T09:00:00Z')
      f.git(['push', '-q', '-u', 'origin', 'main'])

      f.git(['checkout', '-q', '-b', 'develop'])
      await f.write('develop.txt', 'integration branch\n')
      f.commit('Develop commit', '2026-11-01T10:00:00Z')
      f.git(['push', '-q', '-u', 'origin', 'develop'])

      f.git(['checkout', '-q', '-b', 'feature/alpha'])
      await f.write('alpha.txt', 'alpha work\n')
      f.commit('Alpha commit', '2026-11-01T11:00:00Z')

      f.git(['checkout', '-q', 'main'])
      f.git(['remote', 'set-head', 'origin', 'main'])
      f.git(['fetch', '-q', 'origin'])
      f.git(['worktree', 'add', '-q', wtAlphaRaw, 'feature/alpha'])
    })

    const wtAlpha = realpathSync(wtAlphaRaw).replace(/\\/g, '/')
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-meta-data-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    const toolOutputs: Record<string, string> = {}
    let step = 0
    let seq = 0
    const queue: { name: string; args: Record<string, unknown> }[] = [
      { name: 'list_repositories', args: {} },
      { name: 'get_repository_info', args: { repoPath: fixture.dir } },
      { name: 'git_status', args: { repoPath: fixture.dir } },
      { name: 'git_list_branches', args: { repoPath: fixture.dir, includeRemote: true } },
    ]
    let lastCalled = ''

    const endpoint = await startMultiTurnAi((req) => {
      const last = req.messages.at(-1)
      if (last?.role === 'tool' && lastCalled) {
        toolOutputs[lastCalled] = last.text
      }
      if (step < queue.length) {
        const next = queue[step++]!
        lastCalled = next.name
        return { type: 'tool_call', id: `meta-${++seq}`, name: next.name, args: next.args }
      }
      return 'Metadata inspection completed.'
    })
    cleanups.push(() => endpoint.close())

    // Phase 1: Open repository in UI, pin branch + worktree, set default branch override,
    // configure alias/favorite/workspace/conflict-prevention/live-server roots, and create bot.
    app = await launchApp({ openPath: fixture.dir, userDataDir })
    let { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    // 1. Set OpenGit default branch override to `develop` via Left Panel context menu
    //    (different from refs/remotes/origin/HEAD which points to `main`).
    const localDevelopRow = page.locator('.og-side__section [data-branch="develop"]').first()
    await localDevelopRow.waitFor()
    await localDevelopRow.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Set as default branch', exact: true }).click()
    await localDevelopRow.getByTestId('default-branch-indicator').waitFor()
    expect(fixture.git(['symbolic-ref', 'refs/remotes/origin/HEAD']).trim()).toBe('refs/remotes/origin/main')

    // 2. Pin `develop` to the left in the commit graph via its ref pill context menu.
    const developPill = page.locator('[data-ref-kind="local"][data-ref-name="develop"]')
    await developPill.waitFor()
    await developPill.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Pin to Left', exact: true }).click()
    await expect.poll(() => developPill.getAttribute('data-ref-pinned')).toBe('true')

    // 3. Pin linked worktree `wt-alpha` in the Agents view.
    await page.getByRole('radio', { name: 'Agents' }).click()
    await page.getByTestId('agents-view').waitFor()
    const wtCard = page.locator(`[data-testid="agent-card"][data-checkout="${wtAlpha}"]`)
    await wtCard.waitFor()
    await wtCard.getByRole('button', { name: 'Worktree actions' }).click()
    await page.getByRole('menuitem', { name: 'Pin to top' }).click()
    await expect.poll(() => wtCard.getAttribute('data-pinned')).toBe('true')

    // 4. Configure alias, favorite, workspace, conflict-prevention settings, live-server roots,
    //    and disable reopenLastTabs so the repo is NOT opened on restart (headless bot verification).
    await page.evaluate(
      async ({ repoPath }) => {
        const inspectRes = await window.opengit.invoke<{ commonDir: string; name: string } | null>('repo.inspect', [repoPath])
        if (!inspectRes.ok || !inspectRes.value) throw new Error('repo.inspect failed')
        const commonDir = inspectRes.value.commonDir.replace(/\\/g, '/').replace(/\/+$/, '')

        const updateRes = await window.opengit.invoke('app.updateSettings', [
          {
            reopenLastTabs: false,
            repoAliases: { [commonDir]: 'Core Service' },
            conflictPrevention: { [commonDir]: { enabled: false, baseBranches: ['develop', '!wip/*'] } },
            liveServerRoots: { [commonDir]: ['docs'] },
          },
        ])
        if (!updateRes.ok) throw new Error(updateRes.error.message)

        const favRes = await window.opengit.invoke('app.setFavorite', [{ path: repoPath, name: inspectRes.value.name, lastOpened: Date.now() }, true])
        if (!favRes.ok) throw new Error(favRes.error.message)

        const wsRes = await window.opengit.invoke('app.saveWorkspace', [{ id: 'ws-plat', name: 'Platform', repoPaths: [repoPath] }])
        if (!wsRes.ok) throw new Error(wsRes.error.message)
      },
      { repoPath: fixture.dir },
    )

    // Verify main-store persistence wrote repo-pins.json to disk.
    await expect
      .poll(async () => {
        try {
          return await fs.readFile(path.join(userDataDir, 'repo-pins.json'), 'utf8')
        } catch {
          return ''
        }
      })
      .toContain('refs/heads/develop')
    const pinsDisk = JSON.parse(await fs.readFile(path.join(userDataDir, 'repo-pins.json'), 'utf8')) as {
      refs: Record<string, string[]>
      worktrees: Record<string, string[]>
    }
    expect(Object.values(pinsDisk.refs).flat()).toContain('refs/heads/develop')
    expect(Object.values(pinsDisk.worktrees).flat()).toContain(wtAlpha)

    await configureAi(page, endpoint.url, 'stand-in', 'openai', AI_KEY)
    await createBot(page, 'Metadata Bot', 'Inspect repository metadata.')

    // Phase 2: Restart app WITHOUT opening the repository tab (proving main-store persistence
    // and headless bot access without an open repository renderer).
    await app.close()
    app = null

    app = await launchApp({ userDataDir })
    page = app.page
    await page.getByTestId('welcome-view').waitFor()
    expect(await page.getByTestId('repo-view').count()).toBe(0)

    await page.getByTestId('welcome-bots').click()
    await page.getByTestId('bots-pane').waitFor()
    const botRow = page.getByTestId('bot-row').filter({ hasText: 'Metadata Bot' })
    if (await botRow.isVisible().catch(() => false)) {
      await botRow.click()
    }
    await page.getByTestId('bot-chat-title').getByText('Metadata Bot').waitFor()

    await page.getByTestId('bot-input').fill('Check repository metadata and default branch.')
    await page.getByTestId('bot-input').press('Enter')
    await page.getByTestId('bot-message-assistant').filter({ hasText: 'Metadata inspection completed.' }).waitFor()

    // Zero approval prompts and zero bot activity-log tool-mutation entries (ignoring AI exchange diagnostics).
    expect(await page.getByTestId('bot-approval').count()).toBe(0)
    const botToolActivity = await page.evaluate(async () => {
      const res = await window.opengit.invoke<Array<{ label?: string; aiExchangeId?: string }>>('app.activityLog', ['bot'])
      if (!res.ok) throw new Error(res.error.message)
      return res.value.filter((entry) => !entry.aiExchangeId)
    })
    expect(botToolActivity).toEqual([])

    // Verify model-visible text across all 4 tools:
    // 1. list_repositories
    expect(toolOutputs.list_repositories).toContain('Core Service')
    expect(toolOutputs.list_repositories).toContain('favorite')
    expect(toolOutputs.list_repositories).toContain('Platform')
    expect(toolOutputs.list_repositories).toContain('default: develop')
    expect(toolOutputs.list_repositories).toContain('pinned: develop')

    // 2. get_repository_info
    expect(toolOutputs.get_repository_info).toContain('Core Service')
    expect(toolOutputs.get_repository_info).toContain('Default branch: develop (source: override)')
    expect(toolOutputs.get_repository_info).toContain('Pinned refs: develop (refs/heads/develop)')
    expect(toolOutputs.get_repository_info).toContain(wtAlpha)
    expect(toolOutputs.get_repository_info).toContain('favorite')
    expect(toolOutputs.get_repository_info).toContain('Platform')
    expect(toolOutputs.get_repository_info).toContain('Conflict prevention: disabled (baseBranches: develop, !wip/*)')
    expect(toolOutputs.get_repository_info).toContain('Live server roots: docs')
    expect(toolOutputs.get_repository_info).toContain('https://github.com/octocat/demo.git')
    expect(toolOutputs.get_repository_info).not.toContain('e2e_secret_token_999')

    // 3. git_status
    expect(toolOutputs.git_status).toContain('Default branch: develop (source: override)')

    // 4. git_list_branches
    expect(toolOutputs.git_list_branches).toMatch(/develop \([0-9a-f]+\).*\[default\] \[pinned\]/)
    expect(toolOutputs.git_list_branches).not.toMatch(/\* main .*\[default\]/)
  })
})
