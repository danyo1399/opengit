import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures, type Fixture } from './fixture'
import { launchApp, waitFor, type LaunchedApp } from './harness'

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

    // The dialog offers the next free branch off the one checked out, and the agent chosen.
    dialog = await askForAgent(page, agent)
    expect(await dialog.getByLabel('Branch name', { exact: true }).inputValue()).toBe('main-1')
    expect(await dialog.getByLabel('Base branch', { exact: true }).inputValue()).toBe('main')
    await screenshot('agent-session')
    await dialog.getByRole('button', { name: 'Start an Agent Session' }).click()

    // The worktree goes beside the repository, on its branch; no tab opens for it.
    const worktree = await worktreeOf(fixture, 'main-1')
    await waitFor(() => exists(path.join(worktree, 'agent-done.txt')), (done) => done, 'the agent to finish')
    expect(fixture.git(['rev-parse', '--abbrev-ref', 'main-1']).trim()).toBe('main-1')
    expect(await page.locator('[data-tab-id^="repo:"]').count()).toBe(1)
    // The agent ran there, after the setup commands, in turn.
    expect(await fs.readFile(path.join(worktree, 'agent-ran.txt'), 'utf8')).toBe(`ran in ${worktree}\n`)
    expect(await fs.readFile(path.join(worktree, 'setup.txt'), 'utf8')).toBe(`set up in ${worktree}\nsecond\n`)
    // In this tab's terminal panel, named for the agent and its worktree.
    await expect.poll(() => page.getByTestId('terminal-tab').first().innerText()).toContain('fake-agent · main-1')

    // The work at hand is as it was.
    expect(await fixture.read('work.txt')).toBe('half done\n')
    expect(await fixture.exists('agent-ran.txt')).toBe(false)
    expect(await fixture.exists('setup.txt')).toBe(false)

    // The next session gets the next branch.
    dialog = await askForAgent(page, agent)
    expect(await dialog.getByLabel('Branch name', { exact: true }).inputValue()).toBe('main-2')
    await dialog.getByRole('button', { name: 'Cancel' }).click()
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
    await dialog.getByRole('button', { name: 'Start an Agent Session' }).click()
    const worktree = await worktreeOf(fixture, 'main-1')
    await waitFor(() => exists(path.join(worktree, 'agent-done.txt')), (done) => done, 'the agent to finish')
    const card = cardOf(page, worktree)
    await card.waitFor()
    // The card shows the branch, the folder, the files its agent left, and the agent at work; it is the one on show.
    await expect.poll(() => card.innerText()).toContain('main-1')
    await expect.poll(() => card.getByTestId('agent-card-changes').innerText(), { timeout: 15_000 }).toContain('2 changed')
    expect(await card.getByTestId('agent-session').innerText()).toContain('Running')
    expect(await card.getAttribute('aria-pressed')).toBe('true')
    expect(await page.getByTestId('agent-card-count').innerText()).toBe('2')
    await screenshot('agents-view')

    // A click on this checkout's card hides the agent's terminal; one on the worktree's shows it again.
    await page.getByTestId('agent-card').first().click()
    await expect.poll(() => card.getAttribute('aria-pressed')).toBe('false')
    await card.click()
    await expect.poll(() => card.getAttribute('aria-pressed')).toBe('true')
    expect(await page.getByTestId('terminal-tab').first().innerText()).toContain('fake-agent · main-1')

    // The filters narrow the cards to what is going on.
    const filterTo = async (name: string) => {
      await page.getByTestId('agents-filter').click()
      await page.getByRole('menuitem', { name }).click()
    }
    await filterTo('With an agent running')
    await expect.poll(() => page.getByTestId('agent-card').count()).toBe(1)
    await filterTo('This checkout')
    await expect.poll(() => page.getByTestId('agent-card').count()).toBe(1)
    expect(await page.getByTestId('agent-card').getAttribute('data-checkout')).not.toBe(worktree)
    await filterTo('All worktrees')
    await expect.poll(() => page.getByTestId('agent-card').count()).toBe(2)
    // And the search, by branch or folder.
    await page.getByTestId('agents-search').click()
    await page.getByLabel('Worktree name').fill('main-1')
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
    await waitFor(() => fixture.git(['branch', '--list', 'main-1']).trim(), (list) => list === '', 'the branch to be deleted')
    await expect.poll(() => page.getByTestId('agent-card').count()).toBe(1)
    await expect.poll(() => page.getByTestId('terminal-tab').count()).toBe(0)
  })

  test('needs a command for an agent of the user’s own, and a branch name that is a branch name', async () => {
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
    await dialog.getByLabel('Command', { exact: true }).fill('my-agent')
    await dialog.getByLabel('Branch name', { exact: true }).fill('main')
    await dialog.getByRole('button', { name: 'Start an Agent Session' }).click()
    await expect.poll(() => dialog.getByText(/already exists/).first().isVisible()).toBe(true)
    await dialog.getByLabel('Branch name', { exact: true }).fill('not a branch')
    await dialog.getByRole('button', { name: 'Start an Agent Session' }).click()
    await expect.poll(() => dialog.getByText(/branch name/i).first().isVisible()).toBe(true)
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

/** Open a worktree's checkout in a tab of its own, from its card's menu. */
async function openFromCard(page: Page, worktree: string): Promise<void> {
  await cardOf(page, worktree).getByRole('button', { name: 'Worktree actions' }).click()
  await page.getByRole('menuitem', { name: 'Open in a new tab' }).click()
  await expect.poll(() => tabOf(page, worktree).getAttribute('aria-selected')).toBe('true')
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
    await dialog.getByRole('button', { name: 'Start an Agent Session' }).click()
    const worktree = await worktreeOf(fixture, 'main-1')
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

    // Each moment as it comes: starting, on the task, at work with a tool, waiting for the user, then done with its turn.
    await expect.poll(activity, { timeout: 20_000 }).toBe('starting')
    // The row says which agent it is, beside what it is doing.
    expect(await row.innerText()).toContain('Claude Code')
    expect(await says()).toBe('Starting')
    await expect.poll(says).toBe('On: Add a greeting')
    expect(await activity()).toBe('working')
    await expect.poll(says).toBe('Edit greeting.ts')
    await expect.poll(says).toBe('Bash: Run the tests')
    await expect.poll(says).toBe('Needs your permission: Bash: Run the tests')
    expect(await activity()).toBe('waiting')
    // Waiting for the user, the card shows a bell and the Agents tab a dot.
    expect(await card.getByLabel('Waiting for you').count()).toBe(1)
    expect(await page.getByRole('radio', { name: 'Agents' }).getByTestId('segment-dot').count()).toBe(1)
    // The whole of what it is waiting for is in the tooltip.
    await expect.poll(() => row.getAttribute('data-tip')).toBe('Needs your permission: Bash: Run the tests')
    // Two hops after it asked: a moment without a hook, then the end of its turn. The wait is given the time that takes.
    await expect.poll(says, { timeout: 5_000 }).toBe('Done')
    expect(await row.getAttribute('data-tip')).toBe('The greeting is added.')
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
    await dialog.getByRole('button', { name: 'Start an Agent Session' }).click()
    const worktree = await worktreeOf(fixture, 'main-1')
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
    const agent = await writingAgent(fixture, { commit: true })
    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    // This time the agent commits as it goes.
    const dialog = await askForAgent(page, agent)
    await dialog.getByRole('button', { name: 'Start an Agent Session' }).click()
    const worktree = await worktreeOf(fixture, 'main-1')
    await waitFor(() => subjects(fixture, worktree, '-3'), (log) => log === 'Add a second file,Add a greeting,First', 'the agent to commit')
    const card = cardOf(page, worktree)
    await card.waitFor()
    // Committed, so only its marker is a change.
    await expect.poll(() => card.getByTestId('agent-card-changes').innerText(), { timeout: 15_000 }).toContain('1 changed')
    await openFromCard(page, worktree)

    // Tidied into one commit before it goes anywhere: the two at the tip, squashed from their menu.
    const branch = fixture.gitIn(worktree, ['branch', '--show-current']).trim()
    const row = (subject: string) => page.locator('[data-testid="graph-row"]', { hasText: subject })
    await row('Add a second file').waitFor()
    await row('Add a second file').click({ modifiers: ['Meta'] })
    await row('Add a greeting').click({ modifiers: ['Shift'] })
    await row('Add a greeting').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Squash 2 commits' }).click()
    await waitFor(() => subjects(fixture, worktree, '-2'), (log) => log.startsWith('Add a greeting'), 'the commits to be squashed')
    expect(fixture.gitIn(worktree, ['rev-list', '--count', 'HEAD']).trim()).toBe('2')
    expect((await fs.readFile(path.join(worktree, 'second.txt'), 'utf8')).includes('and a second file')).toBe(true)
    // The checkout is back on its branch.
    await waitFor(() => fixture.gitIn(worktree, ['branch', '--show-current']).trim(), (current) => current === branch, 'the checkout to be back on its branch')

    // And brought into the main branch from there: its list of branches, not the Agents view.
    await page.locator('[data-tab-id^="repo:"]').first().click()
    await page.getByRole('radio', { name: 'List' }).click()
    await page.locator(`[data-branch="${branch}"]`).click({ button: 'right' })
    await page.getByRole('menuitem', { name: new RegExp(`^Merge ${branch.replaceAll('.', '\\.')} into main`) }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Merge', exact: true }).click()
    // Main had not moved, so the work is brought in as it is: one commit on top of the first.
    await waitFor(() => subjects(fixture, fixture.dir, 'main'), (log) => log === 'Add a greeting,First', 'the work to be merged')
    expect((await fixture.read('README.md')).includes('hello from the agent')).toBe(true)
    expect(await fixture.read('greeting.txt')).toBe('a new file from the agent\n')
    expect(fixture.git(['rev-list', '--count', 'main']).trim()).toBe('2')
  })
})

/**
 * A stand-in for Claude Code started by hand, with only the hooks of its own settings file, as an agent plugin
 * leaves them: each moment runs each hook's command in a shell, told on its input what the moment was. It waits
 * for the user's permission until told to go on, so that the wait can be seen.
 */
const GLOBAL_CLAUDE = `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const file = path.join(process.env.CLAUDE_CONFIG_DIR, 'settings.json')
const settings = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}
const base = { session_id: 'session-2', cwd: process.cwd(), transcript_path: '/Users/someone/.claude/projects/repo/session-2.jsonl', permission_mode: 'default' }
const tell = (event, fields) => {
  for (const entry of settings.hooks?.[event] ?? []) for (const hook of entry.hooks ?? []) {
    const told = spawnSync('/bin/sh', ['-c', hook.command], { input: JSON.stringify({ ...base, hook_event_name: event, ...fields }), encoding: 'utf8' })
    if (told.status !== 0 || told.stdout !== '') { console.error('the hook for ' + event + ' failed or answered'); process.exit(4) }
  }
}
tell('SessionStart', { source: 'startup' })
tell('UserPromptSubmit', { prompt: 'Tidy the readme' })
tell('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'rm notes.txt', description: 'Remove the notes' } })
while (!fs.existsSync('go')) spawnSync('sleep', ['0.1'])
tell('Stop', { last_assistant_message: 'Tidied.' })
`

/**
 * A stand-in for Cursor's command line, as its hooks reference says it treats a user's hooks file: at each moment it
 * runs each hook's command, told on its input what the moment was, with the fields every note of Cursor's has. It
 * insists that a hook neither fails nor answers, and is on its task until told to go on.
 */
const CURSOR_AGENT = `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const file = path.join(process.env.HOME, '.cursor', 'hooks.json')
const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { hooks: {} }
const base = { conversation_id: 'c-1', generation_id: 'g-1', model: 'auto', cursor_version: '2026.10.22', workspace_roots: [process.cwd()], transcript_path: path.join(process.env.HOME, '.cursor', 'chats', 'c-1.jsonl') }
const tell = (event, fields) => {
  for (const hook of config.hooks?.[event] ?? []) {
    const told = spawnSync('/bin/sh', ['-c', hook.command], { input: JSON.stringify({ ...base, hook_event_name: event, ...fields }), encoding: 'utf8' })
    if (told.status !== 0 || told.stdout !== '') { console.error('the hook for ' + event + ' failed or answered'); process.exit(4) }
  }
}
tell('sessionStart', { session_id: 's-1', is_background_agent: false, composer_mode: 'agent' })
tell('beforeSubmitPrompt', { prompt: 'Tidy the readme', attachments: [] })
tell('postToolUse', { tool_name: 'Edit', tool_input: { file_path: path.join(process.cwd(), 'README.md') }, tool_output: '{}', cwd: process.cwd() })
while (!fs.existsSync('go')) spawnSync('sleep', ['0.1'])
tell('stop', { status: 'completed', loop_count: 0 })
`

describe('agent plugins', () => {
  test('installed from the Agents view, they make an agent started by hand in opengit’s terminal tell what it is doing', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First')
      await fs.mkdir(f.path('bin'), { recursive: true })
      await fs.writeFile(path.join(f.path('bin'), 'claude'), GLOBAL_CLAUDE)
      await fs.chmod(path.join(f.path('bin'), 'claude'), 0o755)
      await fs.mkdir(f.path('home'), { recursive: true })
      // The user's own settings, which the plugin must leave as they are.
      await fs.mkdir(f.path('claude-config'), { recursive: true })
      await fs.writeFile(path.join(f.path('claude-config'), 'settings.json'), JSON.stringify({ model: 'opus', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'true' }] }] } }))
    })
    const settingsFile = path.join(fixture.path('claude-config'), 'settings.json')
    app = await launchApp({
      openPath: fixture.dir,
      path: fixture.path('bin'),
      home: fixture.path('home'),
      env: { CLAUDE_CONFIG_DIR: fixture.path('claude-config'), CODEX_HOME: fixture.path('codex-home') },
    })
    const { page, screenshot } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()
    await showAgents(page)

    // The plug button lists the agents' plugins; Claude Code's is installed from there.
    await page.getByTestId('agent-plugins').click()
    const popover = page.getByTestId('agent-plugins-popover')
    const row = (id: string) => popover.locator(`[data-plugin="${id}"]`)
    await expect.poll(() => row('claude').innerText()).toContain('Not installed')
    expect(await row('opencode').getByRole('button', { name: 'Install' }).isDisabled()).toBe(true)
    await screenshot('agent-plugins')
    await row('claude').getByRole('button', { name: 'Install' }).click()
    await expect.poll(() => row('claude').getAttribute('data-installed')).toBe('true')
    await page.getByText('Claude Code plugin installed').waitFor()
    const installed = JSON.parse(await fs.readFile(settingsFile, 'utf8')) as { model: string; hooks: Record<string, unknown[]> }
    expect(installed.model).toBe('opus')
    expect(installed.hooks.Stop).toHaveLength(2)
    await popover.getByRole('button', { name: 'Close' }).click()

    // Claude Code started by hand in a plain terminal: its card says what it is doing, as a session's would.
    await page.getByRole('toolbar', { name: 'Repository actions' }).getByRole('button', { name: 'Terminal', exact: true }).click()
    await page.locator('[data-testid="terminal-view"]:not(.og-terminal__view--off)').click()
    await page.keyboard.type('claude')
    await page.keyboard.press('Enter')
    const card = page.getByTestId('agent-card').first()
    const status = card.getByTestId('agent-session')
    await expect.poll(() => status.innerText().catch(() => ''), { timeout: 20_000 }).toContain('Needs your permission: Bash: Remove the notes')
    expect(await card.getByLabel('Waiting for you').count()).toBe(1)
    await expect.poll(() => page.getByTestId('terminal-tab').first().innerText()).toContain('Claude Code')
    await fs.writeFile(path.join(fixture.dir, 'go'), '')
    await expect.poll(() => status.innerText()).toContain('Done')
    expect(await status.getAttribute('data-tip')).toBe('Tidied.')

    // Uninstalled from Preferences, the user's settings are as they were.
    await page.getByTestId('agent-plugins').click()
    await popover.getByRole('button', { name: 'Manage in Preferences' }).click()
    await page.getByTestId('preferences-agents').locator('[data-plugin="claude"]').getByRole('button', { name: 'Uninstall' }).click()
    await waitFor(() => fs.readFile(settingsFile, 'utf8').then((text) => JSON.parse(text) as unknown), (settings) => JSON.stringify(settings) === JSON.stringify({ model: 'opus', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'true' }] }] } }), 'the plugin to be taken out')
  })

  test('Cursor’s, installed from the popover, make its command line tell what it is doing', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First')
      await fs.mkdir(f.path('bin'), { recursive: true })
      await fs.writeFile(path.join(f.path('bin'), 'cursor-agent'), CURSOR_AGENT)
      await fs.chmod(path.join(f.path('bin'), 'cursor-agent'), 0o755)
      // Cursor keeps its hooks in the home folder; the user has one of their own there.
      await fs.mkdir(path.join(f.path('home'), '.cursor'), { recursive: true })
      await fs.writeFile(path.join(f.path('home'), '.cursor', 'hooks.json'), JSON.stringify({ version: 1, hooks: { stop: [{ command: 'true' }] } }))
    })
    const hooksFile = path.join(fixture.path('home'), '.cursor', 'hooks.json')
    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin'), home: fixture.path('home') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()
    await showAgents(page)

    await page.getByTestId('agent-plugins').click()
    const row = page.getByTestId('agent-plugins-popover').locator('[data-plugin="cursor"]')
    await expect.poll(() => row.innerText()).toContain('Not installed')
    await row.getByRole('button', { name: 'Install' }).click()
    await expect.poll(() => row.getAttribute('data-installed')).toBe('true')
    const installed = JSON.parse(await fs.readFile(hooksFile, 'utf8')) as { version: number; hooks: Record<string, unknown[]> }
    expect(installed.version).toBe(1)
    expect(installed.hooks.stop).toHaveLength(2)
    await page.keyboard.press('Escape')

    // Started by hand in a plain terminal, it is shown as Cursor, with what it is on and when it is done.
    await page.getByRole('toolbar', { name: 'Repository actions' }).getByRole('button', { name: 'Terminal', exact: true }).click()
    await page.locator('[data-testid="terminal-view"]:not(.og-terminal__view--off)').click()
    await page.keyboard.type('cursor-agent')
    await page.keyboard.press('Enter')
    const status = page.getByTestId('agent-card').first().getByTestId('agent-session')
    // On its task, at the last tool it used, while it waits to be told to go on.
    await expect.poll(() => status.innerText().catch(() => ''), { timeout: 20_000 }).toContain('Edit README.md')
    await expect.poll(() => page.getByTestId('terminal-tab').first().innerText()).toContain('Cursor')
    await fs.writeFile(path.join(fixture.dir, 'go'), '')
    await expect.poll(() => status.innerText()).toContain('Done')
  })
})

describe('starting an agent whose plugin is not installed', () => {
  test('offers to install it once, and starts the agent either way', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First')
      // Cursor's command line, standing in: it waits, as an agent waits for its task.
      await fs.mkdir(f.path('bin'), { recursive: true })
      await fs.writeFile(path.join(f.path('bin'), 'cursor-agent'), ['#!/bin/sh', 'echo cursor ready', 'sleep 60', ''].join('\n'))
      await fs.chmod(path.join(f.path('bin'), 'cursor-agent'), 0o755)
      await fs.mkdir(f.path('home'), { recursive: true })
    })
    const hooksFile = path.join(fixture.path('home'), '.cursor', 'hooks.json')
    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin'), home: fixture.path('home') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()
    await showAgents(page)
    const startCursor = async () => {
      await page.getByTestId('agent-card').first().getByRole('button', { name: 'Worktree actions' }).click()
      await page.getByRole('menuitem', { name: 'Start Agent Session' }).hover()
      await page.getByRole('menuitem', { name: 'Cursor' }).click()
    }

    await startCursor()
    const offer = page.getByRole('dialog', { name: 'Install the Cursor plugin?' })
    await offer.waitFor()
    await offer.getByRole('button', { name: 'Install and start' }).click()
    await page.getByText('Cursor plugin installed').waitFor()
    const hooks = JSON.parse(await fs.readFile(hooksFile, 'utf8')) as { version: number; hooks: Record<string, { command: string }[]> }
    expect(hooks.hooks.stop[0].command).toContain('OPENGIT_AGENT_HOOK')
    // The session starts, and its row says which agent it is.
    const rows = page.getByTestId('agent-card').first().getByTestId('agent-session')
    await expect.poll(() => rows.count()).toBe(1)
    expect(await rows.first().innerText()).toContain('Cursor')

    // Installed, it is not offered again: a second Cursor starts beside the first, each with a row of its own.
    await startCursor()
    await expect.poll(() => rows.count()).toBe(2)
    expect(await page.getByRole('dialog', { name: 'Install the Cursor plugin?' }).count()).toBe(0)
  })
})
