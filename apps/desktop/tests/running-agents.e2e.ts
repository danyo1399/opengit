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
let asked = false
while (!fs.existsSync(path.join(process.cwd(), 'finish-agent'))) {
  if (!asked && fs.existsSync(path.join(process.cwd(), 'ask-approval'))) {
    asked = true
    tell('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'echo ok' } })
  }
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

    // Switch the left panel back to List before leaving so navigating to the CLI agent must reveal Agents.
    await page.getByRole('radio', { name: 'List' }).click()
    await page.getByTestId('agents-view').waitFor({ state: 'detached' })

    // 4. Switch to Launchpad -> indicator remains visible with count 2.
    await page.getByRole('tab', { name: 'Launchpad' }).click()
    await page.getByTestId('repo-view').waitFor({ state: 'detached' })
    expect(await indicator.isVisible()).toBe(true)
    expect(await count.innerText()).toBe('2')

    // 5. Open popover -> lists both running agents with repository names, harness icons, and global summary.
    await indicator.click()
    await popover.waitFor()
    await popover.getByTestId('running-agents-active').waitFor()
    expect(await popover.getByTestId('running-agent-item').count()).toBe(2)
    const terminalItem = popover.locator('[data-testid="running-agent-item"][data-kind="agent-terminal"]')
    const chatItem = popover.locator('[data-testid="running-agent-item"][data-kind="agent-chat"]')
    const terminalIcon = terminalItem.getByTestId('agent-harness-icon')
    expect(await terminalIcon.getAttribute('data-agent-id')).toBe('claude')
    expect(await terminalIcon.getAttribute('aria-label')).toBe('Claude Code')
    expect(await terminalIcon.getAttribute('data-tip')).toBe('Claude Code')
    expect(await terminalItem.locator('.og-running-agent__title').innerText()).not.toContain('Claude Code · ')
    expect(await chatItem.getByTestId('agent-harness-icon').count()).toBe(0)
    await terminalIcon.hover()
    await expect.poll(() => page.locator('.og-tooltip').innerText().catch(() => '')).toContain('Claude Code')
    await page.mouse.move(0, 0)
    const popoverText = await popover.innerText()
    expect(popoverText).toContain(repoAName)
    expect(popoverText).toContain(repoBName)
    expect(popoverText).toContain('Across 2 repositories')
    await screenshot('running-agents-popover')

    // 6. Click the repo A terminal agent item -> navigates directly to repo A, opens its terminal panel,
    // and switches the left panel to the Agents list.
    await terminalItem.click()
    await popover.waitFor({ state: 'detached' })
    await page.getByTestId('repo-view').waitFor()
    await expect.poll(() => page.getByTestId('toolbar-repository').innerText()).toContain(repoAName)
    await page.getByTestId('agents-view').waitFor()
    expect(await page.getByRole('radio', { name: 'Agents' }).getAttribute('aria-checked')).toBe('true')
    await expect.poll(() => page.getByTestId('terminal-panel').isVisible()).toBe(true)

    // 7. Put repo A's terminal agent into waiting-for-approval -> split pill (1 running | 1 attention), steady amber.
    await fs.writeFile(path.join(repoADir, 'ask-approval'), '')
    await expect.poll(() => page.getByTestId('agent-session').getAttribute('data-activity'), { timeout: 15_000 }).toBe('waiting')
    await expect.poll(() => indicator.getAttribute('data-attention'), { timeout: 15_000 }).toBe('true')
    expect(await indicator.getAttribute('data-running')).toBe('true')
    expect(await indicator.getAttribute('data-count')).toBe('1')
    expect(await indicator.getAttribute('data-attention-count')).toBe('1')
    expect(await count.innerText()).toBe('1')
    expect(await page.getByTestId('running-agents-attention-count').innerText()).toBe('1')
    const waitingClasses = (await indicator.getAttribute('class')) ?? ''
    expect(waitingClasses).toContain('og-running-agents__btn--attention')
    expect(waitingClasses).not.toContain('og-running-agents__btn--attention-pulse')
    expect(await indicator.getAttribute('aria-label')).toBe('1 agent needs attention, 1 working')

    await indicator.click()
    await popover.waitFor()
    const attentionSection = popover.getByTestId('running-agents-attention-section')
    const runningSection = popover.getByTestId('running-agents-running-section')
    await attentionSection.waitFor()
    await runningSection.waitFor()
    expect(await attentionSection.innerText()).toContain('Needs attention')
    expect(await attentionSection.innerText()).toContain('Waiting for approval')
    expect(await popover.getByTestId('running-agents-attention').innerText()).toBe('1 needs attention')
    expect(await popover.getByTestId('running-agents-safe').count()).toBe(0)
    await page.keyboard.press('Escape')
    await popover.waitFor({ state: 'detached' })

    // 8. Signal repo A's terminal agent to finish (leaving untracked files behind) -> running stays 1, attention stays 1 with stopped reason.
    await fs.writeFile(path.join(repoADir, 'finish-agent'), '')
    await expect.poll(() => page.getByTestId('agent-session').getAttribute('data-activity'), { timeout: 15_000 }).toBe('done')
    await expect.poll(() => indicator.getAttribute('data-count'), { timeout: 15_000 }).toBe('1')
    await expect.poll(() => indicator.getAttribute('data-attention-count'), { timeout: 15_000 }).toBe('1')
    expect(await indicator.getAttribute('data-running')).toBe('true')
    expect(await indicator.getAttribute('data-attention')).toBe('true')

    // 9. Release Agent Chat reply -> running drops to 0, indicator shows amber badge '1' (no split segment), and popover decouples Safe to quit from Needs attention.
    releaseReply()
    await expect.poll(() => indicator.getAttribute('data-running'), { timeout: 15_000 }).toBe('false')
    expect(await indicator.getAttribute('data-count')).toBe('0')
    expect(await indicator.getAttribute('data-attention')).toBe('true')
    expect(await indicator.getAttribute('data-attention-count')).toBe('1')
    expect(await count.innerText()).toBe('1')
    expect(await page.getByTestId('running-agents-attention-count').count()).toBe(0)
    expect(await indicator.getAttribute('aria-label')).toBe('1 agent needs attention — safe to quit')

    await indicator.click()
    await popover.waitFor()
    await popover.getByTestId('running-agents-safe').waitFor()
    await popover.getByTestId('running-agents-attention').waitFor()
    expect(await popover.getByTestId('running-agents-attention-section').innerText()).toContain('Stopped with unmerged work')
    await page.keyboard.press('Escape')
    await popover.waitFor({ state: 'detached' })

    // Clicking a needs-attention CLI agent row while the left panel is on List and collapsed expands it into Agents.
    await page.getByRole('radio', { name: 'List' }).click()
    await page.getByTestId('agents-view').waitFor({ state: 'detached' })
    await page.getByTestId('collapse-left').click()
    await page.getByTestId('left-rail').waitFor()
    await page.getByTestId('terminal-hide').click()
    await expect.poll(() => page.getByTestId('terminal-panel').isVisible()).toBe(false)

    await indicator.click()
    await popover.waitFor()
    await popover.locator('[data-testid="running-agent-item"][data-section="attention"][data-kind="agent-terminal"]').click()
    await popover.waitFor({ state: 'detached' })
    await page.getByTestId('left-rail').waitFor({ state: 'detached' })
    await page.getByTestId('agents-view').waitFor()
    expect(await page.getByRole('radio', { name: 'Agents' }).getAttribute('aria-checked')).toBe('true')
    await expect.poll(() => page.getByTestId('terminal-panel').isVisible()).toBe(true)

    // 10. Remove the untracked files -> attention clears and indicator returns to neutral 0.
    await fs.rm(path.join(repoADir, 'ask-approval'))
    await fs.rm(path.join(repoADir, 'finish-agent'))
    await expect.poll(() => indicator.getAttribute('data-attention'), { timeout: 15_000 }).toBe('false')
    expect(await count.innerText()).toBe('0')
    expect(await indicator.getAttribute('aria-label')).toBe('No agents running — safe to quit')

    await indicator.click()
    await popover.waitFor()
    await popover.getByTestId('running-agents-safe').waitFor()
    await popover.getByText('No agents running').waitFor()
  })

  test('withholds safe-to-quit when a waiting-for-approval agent is the only active agent', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# wait repo\n')
      f.commit('Initial', '2026-11-01T10:00:00Z')
      await fs.mkdir(f.path('bin'), { recursive: true })
      await fs.writeFile(path.join(f.path('bin'), 'claude'), STAND_IN_CLAUDE)
      await fs.chmod(path.join(f.path('bin'), 'claude'), 0o755)
      await fs.mkdir(f.path('home'), { recursive: true })
    })

    app = await launchApp({
      openPath: fixture.dir,
      path: fixture.path('bin'),
      home: fixture.path('home'),
    })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    await page.getByRole('radio', { name: 'Agents' }).click()
    await page.getByTestId('agents-view').waitFor()
    await page.getByTestId('agent-card').first().getByRole('button', { name: 'Worktree actions' }).click()
    await page.getByRole('menuitem', { name: 'Start Agent Session' }).hover()
    await page.getByRole('menuitem', { name: 'Claude Code' }).click()

    await expect.poll(() => page.getByTestId('agent-session').getAttribute('data-activity'), { timeout: 20_000 }).toBe('working')
    await fs.writeFile(path.join(fixture.dir, 'ask-approval'), '')
    await expect.poll(() => page.getByTestId('agent-session').getAttribute('data-activity'), { timeout: 15_000 }).toBe('waiting')

    const indicator = page.getByTestId('running-agents-indicator')
    const count = page.getByTestId('running-agents-count')
    await expect.poll(() => indicator.getAttribute('data-attention'), { timeout: 15_000 }).toBe('true')
    expect(await indicator.getAttribute('data-running')).toBe('false')
    expect(await count.innerText()).toBe('1')
    expect(await indicator.getAttribute('aria-label')).toBe('1 agent needs attention')

    await indicator.click()
    const popover = page.getByTestId('running-agents-popover')
    await popover.waitFor()
    await popover.getByTestId('running-agents-attention').waitFor()
    expect(await popover.getByTestId('running-agents-safe').count()).toBe(0)
    expect(await popover.getByTestId('running-agents-attention-section').innerText()).toContain('Waiting for approval')
  })

  test('warns when removing a worktree with running agent chat and session, and stops and removes them on delete', async () => {
    let releaseReply!: () => void
    const replyHold = new Promise<void>((resolve) => {
      releaseReply = resolve
    })
    const model = await standInAgentModel({ replyHold })
    cleanups.push(model.close)

    const fixture = await createFixture(
      async (f) => {
        await f.write('README.md', '# main repo\n')
        f.commit('Initial', '2026-11-01T10:00:00Z')
        await fs.mkdir(f.path('bin'), { recursive: true })
        await fs.writeFile(path.join(f.path('bin'), 'claude'), STAND_IN_CLAUDE)
        await fs.chmod(path.join(f.path('bin'), 'claude'), 0o755)
        await fs.mkdir(f.path('home'), { recursive: true })
      },
    )

    const wtPath = fixture.path('repo.worktrees/feat-chat-wt')
    fixture.git(['worktree', 'add', '-b', 'feat-chat-wt', wtPath])
    const realWtPath = await fs.realpath(wtPath)

    app = await launchApp({
      openPath: fixture.dir,
      path: fixture.path('bin'),
      home: fixture.path('home'),
    })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()
    await configureAi(page, model.url, 'stand-in', 'openai', 'stand-in-key')

    const indicator = page.getByTestId('running-agents-indicator')
    const count = page.getByTestId('running-agents-count')

    // 1. Open the linked worktree and start a terminal agent session there.
    await page.getByRole('radio', { name: 'Agents' }).click()
    await page.getByTestId('agents-view').waitFor()
    const wtCard = page.locator(`[data-testid="agent-card"][data-checkout="${realWtPath}"]`)
    await wtCard.waitFor()
    await wtCard.getByRole('button', { name: 'Worktree actions' }).click()
    await page.getByRole('menuitem', { name: 'Open worktree' }).click()
    await expect.poll(() => page.locator(`[data-tab-id="repo:${realWtPath}"]`).getAttribute('aria-selected'), { timeout: 15_000 }).toBe('true')

    await wtCard.getByRole('button', { name: 'Worktree actions' }).click()
    await page.getByRole('menuitem', { name: 'Start Agent Session' }).hover()
    await page.getByRole('menuitem', { name: 'Claude Code' }).click()

    await expect.poll(() => wtCard.getByTestId('agent-session').getAttribute('data-activity'), { timeout: 20_000 }).toBe('working')
    await expect.poll(() => count.innerText()).toBe('1')

    // 2. Also start a built-in Agent Chat run in the same worktree -> count becomes 2.
    await page.getByTestId('toolbar-chat').click()
    await page.getByTestId('agent-chat').waitFor()
    await expect.poll(() => page.getByTestId('chat-model').inputValue()).toBe('standin/stand-in')
    await page.getByRole('radio', { name: 'Full access' }).click()
    await page.getByTestId('chat-input').fill('Work inside linked worktree')
    await page.getByTestId('chat-input').press('Enter')

    await waitFor(() => model.requests.length, (n) => n >= 2, 'chat model request in worktree')
    await expect.poll(() => count.innerText(), { timeout: 15_000 }).toBe('2')

    // 3. Trigger Remove this worktree -> warning mentions both the running AI agent chat and session; Cancel leaves both running.
    await wtCard.getByRole('button', { name: 'Worktree actions' }).click()
    await page.getByRole('menuitem', { name: 'Remove this worktree' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.waitFor()
    const warning = dialog.getByTestId('worktree-running-agents-warning')
    await warning.waitFor()
    const warningText = await warning.innerText()
    expect(warningText).toContain('1 AI agent chat and 1 AI agent session are currently running in this worktree and will be stopped and removed.')

    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await dialog.waitFor({ state: 'detached' })
    expect(await count.innerText()).toBe('2')

    // 4. Confirm removal -> worktree is deleted, running agents count drops to 0, and releasing reply does not resurrect an orphan.
    await wtCard.getByRole('button', { name: 'Worktree actions' }).click()
    await page.getByRole('menuitem', { name: 'Remove this worktree' }).click()
    await dialog.waitFor()
    await dialog.getByTestId('worktree-running-agents-warning').waitFor()
    await dialog.getByRole('button', { name: 'Remove worktree', exact: true }).click()
    await dialog.waitFor({ state: 'detached' })

    await waitFor(
      async () =>
        fs
          .stat(realWtPath)
          .then(() => true)
          .catch(() => false),
      (exists) => !exists,
      'worktree directory to be removed',
    )

    await expect.poll(() => count.innerText(), { timeout: 15_000 }).toBe('0')
    expect(await indicator.getAttribute('data-running')).toBe('false')

    releaseReply()
    await new Promise((resolve) => setTimeout(resolve, 250))
    expect(await count.innerText()).toBe('0')
    expect(await indicator.getAttribute('data-running')).toBe('false')

    await indicator.click()
    const popover = page.getByTestId('running-agents-popover')
    await popover.waitFor()
    await popover.getByTestId('running-agents-safe').waitFor()
    await popover.getByText('No agents running').waitFor()
  })
})
