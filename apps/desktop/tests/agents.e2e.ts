import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures, type Fixture } from './fixture'
import { AI_KEY, configureAi, launchApp, standInAi, waitFor, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

type Page = LaunchedApp['page']

/**
 * A stand-in for a coding agent, outside the repository. It records where it
 * ran, and leaves a file behind like an agent leaves changes.
 */
async function fakeAgent(fixture: Fixture): Promise<string> {
  const file = fixture.path('fake-agent')
  await fs.writeFile(file, ['#!/bin/sh', 'echo "ran in $PWD" > agent-ran.txt', 'echo done > agent-done.txt', ''].join('\n'))
  await fs.chmod(file, 0o755)
  return file
}

/** Switch the left panel to the Agents view. */
async function showAgents(page: Page): Promise<void> {
  await page.getByRole('radio', { name: 'Agents' }).click()
  await page.getByTestId('agents-view').waitFor()
}

/** Open "Start an Agent Session" from the Agents view, set to start `command`. */
async function askForAgent(page: Page, command: string) {
  await showAgents(page)
  await page.getByTestId('start-agent-session').click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Coding agent', { exact: true }).selectOption('custom')
  await dialog.getByLabel('Command', { exact: true }).fill(command)
  return dialog
}

/** Where a session's worktree goes: `<repo>.worktrees/<branch>`, beside the repository. */
const worktreeOf = async (fixture: Fixture, branch: string): Promise<string> => path.join(await fs.realpath(fixture.root), 'repo.worktrees', branch)
const exists = (file: string): Promise<boolean> => fs.access(file).then(() => true, () => false)
const cardOf = (page: Page, worktree: string) => page.locator(`[data-testid="agent-card"][data-checkout="${worktree}"]`)
const worktreeCount = (fixture: Fixture): number => fixture.git(['worktree', 'list']).split('\n').filter(Boolean).length

async function previewedBranch(dialog: ReturnType<Page['getByRole']>): Promise<string> {
  const hint = await dialog.getByTestId('session-branch-hint').innerText()
  const match = /\(e\.g\. ([a-z]+-[a-z]+)\)/.exec(hint)
  expect(match, `expected Docker-style branch hint, got: ${hint}`).not.toBeNull()
  return match![1]
}

describe('agent sessions', () => {
  test('starts an agent in a worktree of its own, in this tab’s terminal, after the setup commands', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      // Work in progress that the agent must not touch.
      await f.write('work.txt', 'half done\n')
    })
    const agent = await fakeAgent(fixture)
    app = await launchApp({ openPath: fixture.dir })
    const { page, screenshot } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    // The setup commands are the repository's, set in Preferences, where the dialog's link goes.
    let dialog = await askForAgent(page, agent)
    await dialog.getByTestId('configure-setup-commands').click()
    const setup = page.getByTestId('agent-setup-commands')
    await setup.fill('echo "set up in $PWD" > setup.txt\necho second >> setup.txt')
    await page.getByRole('heading', { name: 'Agents' }).click()
    // Saved once the field is left.
    const saved = () =>
      page.evaluate(async () => {
        const result = await window.opengit.invoke<{ agents: { setupCommands: Record<string, string> } }>('app.getSettings', [])
        return result.ok ? Object.values(result.value.agents.setupCommands).join() : ''
      })
    await expect.poll(saved).toContain('set up in')
    await page.locator('[data-tab-id^="repo:"]').first().click()

    // The dialog offers main as the branch, checked to create a new worktree, and the agent chosen.
    dialog = await askForAgent(page, agent)
    expect(await dialog.getByLabel('Branch', { exact: true }).inputValue()).toBe('main')
    expect(await dialog.getByTestId('session-new-worktree').isChecked()).toBe(true)
    const branch = await previewedBranch(dialog)
    await screenshot('agent-session')
    await dialog.getByRole('button', { name: 'Start an Agent Session' }).click()

    // The worktree goes beside the repository, on its branch; no tab opens for it.
    const worktree = await worktreeOf(fixture, branch)
    await waitFor(() => exists(path.join(worktree, 'agent-done.txt')), (done) => done, 'the agent to finish')
    expect(fixture.git(['rev-parse', '--abbrev-ref', branch]).trim()).toBe(branch)
    expect(await page.locator('[data-tab-id^="repo:"]').count()).toBe(1)
    // The agent ran there, after the setup commands, in turn.
    expect(await fs.readFile(path.join(worktree, 'agent-ran.txt'), 'utf8')).toBe(`ran in ${worktree}\n`)
    expect(await fs.readFile(path.join(worktree, 'setup.txt'), 'utf8')).toBe(`set up in ${worktree}\nsecond\n`)
    // In this tab's terminal panel, named for the agent and its worktree.
    await expect.poll(() => page.getByTestId('terminal-tab').first().innerText()).toContain(`fake-agent · ${branch}`)

    // The work at hand is as it was.
    expect(await fixture.read('work.txt')).toBe('half done\n')
    expect(await fixture.exists('agent-ran.txt')).toBe(false)
    expect(await fixture.exists('setup.txt')).toBe(false)

    // The next blank session gets a fresh Docker-style branch.
    dialog = await askForAgent(page, agent)
    const nextBranch = await previewedBranch(dialog)
    expect(nextBranch).not.toBe(branch)
    await dialog.getByRole('button', { name: 'Cancel' }).click()
  })

  test('branches off main by default, whichever branch is checked out', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      f.git(['checkout', '-b', 'feature'])
      await f.write('feature.txt', 'feature\n')
      f.commit('Feature', '2026-11-02T10:00:00Z')
    })
    const agent = await fakeAgent(fixture)
    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    const dialog = await askForAgent(page, agent)
    expect(await dialog.getByLabel('Branch', { exact: true }).inputValue()).toBe('main')
    expect(await dialog.getByTestId('session-new-worktree').isChecked()).toBe(true)
    const branch = await previewedBranch(dialog)
    await dialog.getByRole('button', { name: 'Start an Agent Session' }).click()

    const worktree = await worktreeOf(fixture, branch)
    await waitFor(() => exists(path.join(worktree, 'agent-done.txt')), (done) => done, 'the agent to finish')
    expect(fixture.git(['rev-parse', branch]).trim()).toBe(fixture.git(['rev-parse', 'main']).trim())
    expect(await exists(path.join(worktree, 'feature.txt'))).toBe(false)
  })

  test('shows every worktree as a card, with its agent, and manages it from there', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First')
    })
    const agent = await fakeAgent(fixture)
    app = await launchApp({ openPath: fixture.dir })
    const { page, screenshot } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()
    await showAgents(page)

    // Just this checkout so far.
    await expect.poll(() => page.getByTestId('agent-card').count()).toBe(1)
    expect(await page.getByTestId('agent-card-count').innerText()).toBe('1')
    expect(await page.getByTestId('agent-card').first().getAttribute('aria-pressed')).toBe('true')

    const dialog = await askForAgent(page, agent)
    const branch = await previewedBranch(dialog)
    await dialog.getByRole('button', { name: 'Start an Agent Session' }).click()
    const worktree = await worktreeOf(fixture, branch)
    await waitFor(() => exists(path.join(worktree, 'agent-done.txt')), (done) => done, 'the agent to finish')
    const card = cardOf(page, worktree)
    await card.waitFor()
    // The card shows the branch, the folder, the files its agent left, and the agent at work; it is the one on show.
    await expect.poll(() => card.innerText()).toContain(branch)
    await expect.poll(() => card.getByTestId('agent-card-changes').innerText(), { timeout: 15_000 }).toContain('2 changed')
    expect(await card.getByTestId('agent-session').innerText()).toContain('Running')
    expect(await card.getAttribute('aria-pressed')).toBe('true')
    expect(await page.getByTestId('agent-card-count').innerText()).toBe('2')
    await screenshot('agents-view')

    // A click on this checkout's card hides the agent's terminal; one on the worktree's opens that worktree and shows its terminal.
    await page.getByTestId('agent-card').first().click()
    await expect.poll(() => card.getAttribute('aria-pressed')).toBe('false')
    await card.click()
    await expect.poll(() => page.getByTestId('toolbar-worktree').getAttribute('aria-label')).toBe('worktree: main-1')
    await expect.poll(() => card.getAttribute('aria-pressed')).toBe('true')
    await expect.poll(() => page.getByTestId('terminal-tab').first().innerText()).toContain(`fake-agent · ${branch}`)

    // The filters narrow the cards to what is going on.
    const filterTo = async (name: string) => {
      await page.getByTestId('agents-filter').click()
      await page.getByRole('menuitem', { name }).click()
    }
    await filterTo('With an agent running')
    await expect.poll(() => page.getByTestId('agent-card').count()).toBe(1)
    await filterTo('This checkout')
    await expect.poll(() => page.getByTestId('agent-card').count()).toBe(1)
    expect(await page.getByTestId('agent-card').getAttribute('data-checkout')).toBe(worktree)
    await filterTo('All worktrees')
    await expect.poll(() => page.getByTestId('agent-card').count()).toBe(2)
    // And the search, by branch or folder.
    await page.getByTestId('agents-search').click()
    await page.getByLabel('Worktree name').fill(branch)
    await expect.poll(() => page.getByTestId('agent-card').count()).toBe(1)
    await page.getByTestId('agents-search').click()
    await expect.poll(() => page.getByTestId('agent-card').count()).toBe(2)

    // Locked and unlocked from its menu.
    await card.getByRole('button', { name: 'Worktree actions' }).click()
    await page.getByRole('menuitem', { name: 'Lock this worktree' }).click()
    await waitFor(() => fixture.git(['worktree', 'list', '--porcelain']), (list) => /\nlocked/.test(list), 'the worktree to be locked')
    await card.getByLabel('Locked').waitFor()
    await card.getByRole('button', { name: 'Worktree actions' }).click()
    await page.getByRole('menuitem', { name: 'Unlock this worktree' }).click()
    await waitFor(() => fixture.git(['worktree', 'list', '--porcelain']), (list) => !/\nlocked/.test(list), 'the worktree to be unlocked')

    // Removed with its branch: the agent's shell there ends with it.
    await card.getByRole('button', { name: 'Worktree actions' }).click()
    await page.getByRole('menuitem', { name: 'Remove worktree and delete branch' }).click()
    const remove = page.getByRole('dialog')
    await remove.getByLabel('Remove it even if it has uncommitted or unpushed changes').check()
    await remove.getByRole('button', { name: 'Remove worktree' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Delete branch' }).click()
    await waitFor(() => worktreeCount(fixture), (count) => count === 1, 'the worktree to be removed')
    await waitFor(() => fixture.git(['branch', '--list', branch]).trim(), (list) => list === '', 'the branch to be deleted')
    await expect.poll(() => page.getByTestId('agent-card').count()).toBe(1)
    await expect.poll(() => page.getByTestId('terminal-tab').count()).toBe(0)
  })

  test('needs a command for an agent of the user’s own', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First')
    })
    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    const dialog = await askForAgent(page, '')
    await dialog.getByRole('button', { name: 'Start an Agent Session' }).click()
    await expect.poll(() => dialog.getByText('Enter the command that starts the agent.').first().isVisible()).toBe(true)
    // Nothing has started.
    expect(worktreeCount(fixture)).toBe(1)
    await dialog.getByRole('button', { name: 'Cancel' }).click()
  })
})

/** An agent that changes a file of the project and adds one; with `commit`, it commits them in two commits. */
async function writingAgent(fixture: Fixture, options: { commit?: boolean } = {}): Promise<string> {
  const file = fixture.path(options.commit ? 'committing-agent' : 'writing-agent')
  await fs.writeFile(
    file,
    [
      '#!/bin/sh',
      "printf '\nhello from the agent\n' >> README.md",
      "printf 'a new file from the agent\n' > greeting.txt",
      ...(options.commit ? ['git add -A; git commit -q -m "Add a greeting"; printf "and a second file\\n" > second.txt; git add second.txt; git commit -q -m "Add a second file"'] : []),
      'echo done > agent-done.txt',
      '',
    ].join('\n'),
  )
  await fs.chmod(file, 0o755)
  return file
}

/** Wait until the agent says it is done in `worktree`. */
async function finishedWorktree(worktree: string): Promise<void> {
  await waitFor(() => exists(path.join(worktree, 'agent-done.txt')), (done) => done, 'the agent to finish')
}

const tabOf = (page: Page, worktree: string) => page.locator(`[data-tab-id="repo:${worktree}"]`)
/** The subjects of `ref`'s commits, newest first, joined; empty while `dir` is not a repository yet. */
const subjects = (fixture: Fixture, dir: string, ref: string): string => {
  try {
    return fixture.gitIn(dir, ['log', '--format=%s', ref]).split('\n').filter(Boolean).join()
  } catch {
    return ''
  }
}

/** Switch the repository tab to a worktree's checkout from its card's menu. */
async function openFromCard(page: Page, worktree: string): Promise<void> {
  await cardOf(page, worktree).getByRole('button', { name: 'Worktree actions' }).click()
  await page.getByRole('menuitem', { name: 'Open worktree' }).click()
  await expect.poll(() => tabOf(page, worktree).getAttribute('aria-selected')).toBe('true')
  expect(await page.locator('[data-tab-id^="repo:"]').count()).toBe(1)
}

/**
 * A stand-in for Claude Code, as its hooks reference says it behaves towards settings given with `--settings`:
 * at each moment of a session it runs the hook set for that moment, told on its input what the moment was, and
 * nothing where none is set. It insists that such a hook neither fails nor answers, as one that only takes notes
 * must not, and records how it was started. It takes its time between moments, as a session does, so that each
 * can be seen.
 */
const STAND_IN_CLAUDE = `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const args = process.argv.slice(2)
fs.appendFileSync(path.join(__dirname, '..', 'claude.log'), args.join(' ') + '\\n')
const at = args.indexOf('--settings')
if (at < 0) { console.error('started without settings'); process.exit(2) }
const settings = JSON.parse(fs.readFileSync(args[at + 1], 'utf8'))
const base = { session_id: 'session-1', cwd: process.cwd(), transcript_path: '/nowhere.jsonl', permission_mode: 'default' }
const moments = [
  ['SessionStart', { source: 'startup' }],
  // The prompt the user types in the terminal, as a session started without a task is given one.
  ['UserPromptSubmit', { prompt: args[at + 2] ?? 'Add a greeting' }],
  ['PreToolUse', { tool_name: 'Edit', tool_input: { file_path: path.join(process.cwd(), 'src', 'greeting.ts') } }],
  ['PreToolUse', { tool_name: 'Bash', tool_input: { command: 'pnpm test 2>&1', description: 'Run the tests' } }],
  ['PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'pnpm test', description: 'Run the tests' } }],
  ['PostToolUse', { tool_name: 'Bash', tool_input: { command: 'pnpm test' } }],
  ['Stop', { last_assistant_message: 'The greeting is added.\\n\\nNothing else was touched.' }],
  ['SessionEnd', { reason: 'other' }],
]
for (const [event, fields] of moments) {
  const hook = settings.hooks[event]?.[0]?.hooks?.[0]
  // As Claude Code does where no hook is set for a moment: nothing runs, and the session goes on.
  if (!hook) { console.log(event + ' without a hook'); spawnSync('sleep', ['0.6']); continue }
  const told = spawnSync(hook.command, hook.args ?? [], { input: JSON.stringify({ ...base, hook_event_name: event, ...fields }), encoding: 'utf8' })
  if (told.status !== 0 || told.stdout !== '' || told.stderr !== '') { console.error('the hook for ' + event + ' failed or answered: ' + told.status + ' ' + told.stdout + told.stderr); process.exit(4) }
  console.log(event + ' told')
  spawnSync('sleep', ['0.6'])
}
`

describe('what the Agents view says of a session', () => {
  /** Start a session of Claude Code's stand-in in the checkout as it is, from its card's menu. */
  async function startClaude(page: Page): Promise<void> {
    await showAgents(page)
    await page.getByTestId('agent-card').first().getByRole('button', { name: 'Worktree actions' }).click()
    await page.getByRole('menuitem', { name: 'Start Agent Session' }).hover()
    await page.getByRole('menuitem', { name: 'Claude Code' }).click()
  }

  test('a session that ends while its checkout is in the background is not left as running', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      // An agent that is done once told to: the test decides when, with the checkout elsewhere. It ends its shell
      // as it goes, as a session ends when the shell it ran in is closed.
      await fs.writeFile(f.path('agent'), ['#!/bin/sh', 'while [ ! -f go ]; do sleep 0.05; done', 'echo finished', ''].join('\n'))
      await fs.chmod(f.path('agent'), 0o755)
    })
    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    // A session in a worktree of its own, with its terminal panel hidden while the work at hand goes on.
    const dialog = await askForAgent(page, `${fixture.path('agent')}; exit`)
    const branch = await previewedBranch(dialog)
    await dialog.getByRole('button', { name: 'Start an Agent Session' }).click()
    const worktree = await worktreeOf(fixture, branch)
    await waitFor(() => fs.readdir(worktree).catch(() => [] as string[]), (names) => names.includes('.git'), 'the checkout to be there')
    await page.getByTestId('agent-card').first().click()

    // The agent finishes, and its shell with it.
    await fs.writeFile(path.join(worktree, 'go'), '')
    const session = (): Promise<string> => cardOf(page, worktree).getByTestId('agent-session').innerText().catch(() => '')
    // Told at once that it has ended, and not left as running.
    await waitFor(session, (text) => /Ended/.test(text), 'the session to be shown as ended', 20_000)
    expect(await cardOf(page, worktree).getByTestId('agent-session').getAttribute('data-running')).toBe('false')
  })

  test('an agent that can tell what it is doing is given what makes it, and what it tells is shown as it works', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      await fs.mkdir(f.path('bin'), { recursive: true })
      await fs.writeFile(path.join(f.path('bin'), 'claude'), STAND_IN_CLAUDE)
      await fs.chmod(path.join(f.path('bin'), 'claude'), 0o755)
      // An empty home for the app: its shells read no profile, so `claude` is the stand-in and never the real one,
      // whichever is installed on the machine the test runs on.
      await fs.mkdir(f.path('home'), { recursive: true })
    })
    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin'), home: fixture.path('home') })
    const { page, userDataDir } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    await startClaude(page)
    const card = page.getByTestId('agent-card').first()
    const row = card.getByTestId('agent-session')
    const activity = (): Promise<string | null> => row.getAttribute('data-activity')
    const says = (): Promise<string> => row.getByTestId('agent-session-state').innerText()

    // Each moment as it comes: ready for a task, on the task, at work with a tool, waiting for the user, then done with its turn.
    await expect.poll(activity, { timeout: 20_000 }).toBe('ready')
    // The row says which agent it is, with what it is doing on its own line below.
    expect(await row.innerText()).toContain('Claude Code')
    expect(await says()).toBe('Ready')
    const agentBox = await row.locator('.og-wtcard__agent').boundingBox()
    const stateBox = await row.getByTestId('agent-session-state').boundingBox()
    expect(agentBox).not.toBeNull()
    expect(stateBox).not.toBeNull()
    expect(stateBox!.y).toBeGreaterThanOrEqual(agentBox!.y + agentBox!.height - 1)
    await expect.poll(says).toBe('On: Add a greeting')
    expect(await activity()).toBe('working')
    await expect.poll(() => row.getByTestId('agent-session-name').innerText()).toBe('Add a greeting')
    await expect.poll(says).toBe('Edit greeting.ts')
    await expect.poll(says).toBe('Bash: Run the tests')
    await expect.poll(says).toBe('Needs your permission: Bash: Run the tests')
    expect(await activity()).toBe('waiting')
    // Waiting for the user, the card shows a bell and the Agents tab a dot.
    expect(await card.getByLabel('Waiting for you').count()).toBe(1)
    expect(await page.getByRole('radio', { name: 'Agents' }).getByTestId('segment-dot').count()).toBe(1)
    // The whole of what it is waiting for is in the tooltip.
    await expect.poll(() => row.getAttribute('data-tip')).toBe('Add a greeting (Claude Code): Needs your permission: Bash: Run the tests')
    // Two hops after it asked: a moment without a hook, then the end of its turn. The wait is given the time that takes.
    await expect.poll(says, { timeout: 5_000 }).toBe('Done')
    expect(await row.getAttribute('data-tip')).toBe('Add a greeting (Claude Code): The greeting is added.')
    expect(await page.getByTestId('segment-dot').count()).toBe(0)

    // The session over, it says so, though its shell is still there to be typed in.
    await expect.poll(says, { timeout: 5_000 }).toBe('Ended')
    expect(await activity()).toBe('ended')
    expect(await row.getAttribute('data-running')).toBe('true')

    // The stand-in, and nothing else: it was started, as Claude Code takes settings beside the task, with a file of the app's.
    const started = (await fs.readFile(fixture.path('claude.log'), 'utf8')).trim()
    expect(started).toMatch(/^--settings \S+$/)
    const settings = JSON.parse(await fs.readFile(started.split(' ')[1], 'utf8')) as { hooks: Record<string, { hooks: { type: string; command: string; args: string[] }[] }[]> }
    expect(Object.keys(settings.hooks)).toEqual(['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'Notification', 'Stop', 'StopFailure', 'SessionEnd'])
    expect(settings.hooks.Stop[0].hooks[0]).toMatchObject({ type: 'command', command: '/bin/sh' })
    // The last note is where the app reads it, saying what the last moment was.
    const notes = path.join(userDataDir, 'agent-status')
    const [note] = (await fs.readdir(notes)).filter((name) => name.endsWith('.json') && !name.endsWith('.settings.json'))
    expect(JSON.parse(await fs.readFile(path.join(notes, note), 'utf8'))).toMatchObject({ hook_event_name: 'SessionEnd', reason: 'other' })

    // And once the shell is gone, the notes of the session are gone too.
    await page.evaluate((id: string) => window.opengit.invoke('terminal.close', [id]), note.slice(0, -'.json'.length))
    await waitFor(() => fs.readdir(notes), (left) => !left.some((name) => name.startsWith(note.slice(0, -'.json'.length))), 'the notes of the session to go')
  })
})

describe('the work an agent leaves behind', () => {
  test('its changes are looked over where it made them, thrown away and brought back, and kept with a commit', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    const agent = await writingAgent(fixture)
    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    // The agent runs in a worktree of its own and leaves changes behind, uncommitted.
    const dialog = await askForAgent(page, agent)
    const branch = await previewedBranch(dialog)
    await dialog.getByRole('button', { name: 'Start an Agent Session' }).click()
    const worktree = await worktreeOf(fixture, branch)
    await finishedWorktree(worktree)
    const card = cardOf(page, worktree)
    await card.waitFor()
    // The file it changed, the one it added, and the marker it leaves when done.
    await expect.poll(() => card.getByTestId('agent-card-changes').innerText(), { timeout: 15_000 }).toContain('3 changed')
    // The work at hand is as it was.
    expect(await fixture.read('README.md')).toBe('# demo\n')
    expect(await fs.readdir(fixture.dir)).not.toContain('greeting.txt')

    // Its card's menu opens the checkout; the graph's row for uncommitted changes lists what it did, and the project's file shows how.
    await openFromCard(page, worktree)
    await page.getByTestId('graph-wip').click()
    await page.locator('[data-testid="unstaged-files"] [data-file="README.md"]').click()
    const diff = page.getByTestId('diff-view')
    await diff.waitFor()
    await expect.poll(() => diff.innerText()).toContain('hello from the agent')

    // Thrown away from the commit panel, and brought back with undo.
    await page.getByTestId('close-view').click()
    await page.getByRole('button', { name: 'Discard all changes' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Discard all' }).click()
    await waitFor(() => fs.readFile(path.join(worktree, 'README.md'), 'utf8'), (text) => text === '# demo\n', 'the change to be thrown away')
    await page.getByRole('button', { name: 'Undo', exact: true }).first().click()
    await page.getByRole('dialog').getByRole('button', { name: 'Undo', exact: true }).click()
    await waitFor(() => fs.readFile(path.join(worktree, 'README.md'), 'utf8'), (text) => text.includes('hello from the agent'), 'the change to come back')
    // Kept, with a commit made in the app.
    await page.getByTestId('stage-all').click()
    await page.getByRole('textbox', { name: 'Commit summary' }).fill('Keep the greeting')
    await page.getByTestId('commit-button').click()
    await waitFor(() => subjects(fixture, worktree, '-1'), (subject) => subject === 'Keep the greeting', 'the commit to be made')
    expect((await fs.readFile(path.join(worktree, 'README.md'), 'utf8')).includes('hello from the agent')).toBe(true)
  })

  test('the commits it made are squashed into one from its checkout, and the work is brought into the main branch', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
