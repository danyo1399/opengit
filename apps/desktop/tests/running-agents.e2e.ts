import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures } from './fixture'
import { configureAi, launchApp, standInAgentModel, waitFor, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  await app?.close()
  app = null
  for (const cleanup of cleanups.splice(0)) await cleanup()
  await cleanupFixtures()
})

const STAND_IN_CLAUDE = `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const args = process.argv.slice(2)
const at = args.indexOf('--settings')
if (at < 0) process.exit(2)
const settings = JSON.parse(fs.readFileSync(args[at + 1], 'utf8'))
const base = { session_id: 'session-global-1', cwd: process.cwd(), transcript_path: '/nowhere.jsonl', permission_mode: 'default' }
const tell = (event, fields) => {
  const hook = settings.hooks[event]?.[0]?.hooks?.[0]
  if (!hook) return
  spawnSync(hook.command, hook.args ?? [], { input: JSON.stringify({ ...base, hook_event_name: event, ...fields }), encoding: 'utf8' })
}
tell('SessionStart', { source: 'startup' })
spawnSync('sleep', ['0.15'])
tell('UserPromptSubmit', { prompt: 'Write feature in repo A' })
while (!fs.existsSync(path.join(process.cwd(), 'finish-agent'))) {
  spawnSync('sleep', ['0.05'])
}
tell('Stop', { last_assistant_message: 'Finished repo A task.' })
`

describe('global running agents indicator', () => {
  test('shows running agents across repositories and views, navigates to them, and confirms safe shutdown when idle', async () => {
    let releaseReply!: () => void
    const replyHold = new Promise<void>((resolve) => {
      releaseReply = resolve
    })
    const model = await standInAgentModel({ replyHold })
    cleanups.push(model.close)

    const fixture = await createFixture(
      async (f) => {
        const initRepo = async (name: string) => {
          const dir = f.path(name)
          await fs.mkdir(dir, { recursive: true })
          f.gitIn(dir, ['init', '-q', '-b', 'main'])
          await fs.writeFile(path.join(dir, 'README.md'), `# ${name}\n`)
          f.gitIn(dir, ['add', '-A'])
          f.gitIn(dir, ['commit', '-q', '-m', `Initial ${name}`])
          return dir
        }
        await initRepo('alpha-repo')
        await initRepo('beta-repo')
        await fs.mkdir(f.path('bin'), { recursive: true })
        await fs.writeFile(path.join(f.path('bin'), 'claude'), STAND_IN_CLAUDE)
        await fs.chmod(path.join(f.path('bin'), 'claude'), 0o755)
        await fs.mkdir(f.path('home'), { recursive: true })
      },
      { init: false },
    )

    const repoADir = fixture.path('alpha-repo')
    const repoBDir = fixture.path('beta-repo')
    const repoAName = 'alpha-repo'
    const repoBName = 'beta-repo'

    app = await launchApp({
      openPath: [repoADir, repoBDir].join(path.delimiter),
      path: fixture.path('bin'),
      home: fixture.path('home'),
    })
    const { page, screenshot } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    const indicator = page.getByTestId('running-agents-indicator')
    const count = page.getByTestId('running-agents-count')

    // 1. Initially 0 running agents, popover shows Safe to quit.
    await expect.poll(() => indicator.getAttribute('data-running')).toBe('false')
    expect(await count.innerText()).toBe('0')

    await indicator.click()
    const popover = page.getByTestId('running-agents-popover')
    await popover.waitFor()
    await popover.getByTestId('running-agents-safe').waitFor()
    await popover.getByText('No agents running').waitFor()
    await page.keyboard.press('Escape')
    await popover.waitFor({ state: 'detached' })

    await configureAi(page, model.url, 'stand-in', 'openai', 'stand-in-key')

    // 2. Start a terminal agent in repo A -> count becomes 1.
    await page.getByRole('tab', { name: repoAName }).click()
    await page.getByRole('radio', { name: 'Agents' }).click()
    await page.getByTestId('agents-view').waitFor()
    await page.getByTestId('agent-card').first().getByRole('button', { name: 'Worktree actions' }).click()
    await page.getByRole('menuitem', { name: 'Start Agent Session' }).hover()
    await page.getByRole('menuitem', { name: 'Claude Code' }).click()

    await expect.poll(() => page.getByTestId('agent-session').getAttribute('data-activity'), { timeout: 20_000 }).toBe('working')
    await expect.poll(() => indicator.getAttribute('data-running')).toBe('true')
    await expect.poll(() => count.innerText()).toBe('1')

    // 3. Switch to repo B and start a built-in Agent Chat prompt -> count becomes 2 across both repositories.
    await page.getByRole('tab', { name: repoBName }).click()
    await page.getByTestId('toolbar-chat').click()
    await page.getByTestId('agent-chat').waitFor()
    await expect.poll(() => page.getByTestId('chat-model').inputValue()).toBe('standin/stand-in')

    await page.getByRole('radio', { name: 'Full access' }).click()
    await page.getByTestId('chat-input').fill('What does echo print?')
    await page.getByTestId('chat-input').press('Enter')

    await waitFor(() => model.requests.length, (n) => n >= 2, 'second model request')
    await expect.poll(() => count.innerText(), { timeout: 15_000 }).toBe('2')

    // 4. Switch to Launchpad -> indicator remains visible with count 2.
    await page.getByRole('tab', { name: 'Launchpad' }).click()
    await page.getByTestId('repo-view').waitFor({ state: 'detached' })
    expect(await indicator.isVisible()).toBe(true)
    expect(await count.innerText()).toBe('2')

    // 5. Open popover -> lists both running agents with repository names and global summary.
    await indicator.click()
    await popover.waitFor()
    await popover.getByTestId('running-agents-active').waitFor()
    expect(await popover.getByTestId('running-agent-item').count()).toBe(2)
    const popoverText = await popover.innerText()
    expect(popoverText).toContain(repoAName)
    expect(popoverText).toContain(repoBName)
    expect(popoverText).toContain('Across 2 repositories')
    await screenshot('running-agents-popover')

    // 6. Click the repo A terminal agent item -> navigates directly to repo A and shows its terminal panel.
    await popover.locator('[data-testid="running-agent-item"][data-kind="agent-terminal"]').click()
    await popover.waitFor({ state: 'detached' })
    await page.getByTestId('repo-view').waitFor()
    await expect.poll(() => page.getByTestId('toolbar-repository').innerText()).toContain(repoAName)
    await expect.poll(() => page.getByTestId('terminal-panel').isVisible()).toBe(true)

    // 7. Signal repo A's terminal agent to finish -> count drops to 1 even though its terminal tab stays open.
    await fs.writeFile(path.join(repoADir, 'finish-agent'), '')
    await expect.poll(() => page.getByTestId('agent-session').getAttribute('data-activity'), { timeout: 15_000 }).toBe('done')
    await expect.poll(() => count.innerText(), { timeout: 15_000 }).toBe('1')
    expect(await indicator.getAttribute('data-running')).toBe('true')

    // 8. Release Agent Chat reply -> count drops to 0 and popover confirms it is safe to quit.
    releaseReply()
    await expect.poll(() => count.innerText(), { timeout: 15_000 }).toBe('0')
    await expect.poll(() => indicator.getAttribute('data-running')).toBe('false')

    await indicator.click()
    await popover.waitFor()
    await popover.getByTestId('running-agents-safe').waitFor()
  })
})
