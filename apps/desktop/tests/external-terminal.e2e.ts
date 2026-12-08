import { promises as fs } from 'node:fs'
import os from 'node:os'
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

interface CandidateTerminal {
  id: string
  name: string
  command: string
  macApp: string
}

const CANDIDATE_TERMINALS: CandidateTerminal[] = [
  { id: 'alacritty', name: 'Alacritty', command: 'alacritty', macApp: 'Alacritty' },
  { id: 'wezterm', name: 'WezTerm', command: 'wezterm', macApp: 'WezTerm' },
  { id: 'rio', name: 'Rio', command: 'rio', macApp: 'Rio' },
  { id: 'tabby', name: 'Tabby', command: 'tabby', macApp: 'Tabby' },
  { id: 'kitty', name: 'Kitty', command: 'kitty', macApp: 'kitty' },
]

async function isExecutableOnHost(command: string): Promise<boolean> {
  const dirs = [
    ...(process.env.PATH ?? '').split(path.delimiter),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ].filter(Boolean)
  for (const dir of dirs) {
    try {
      const target = path.join(dir, command)
      const stat = await fs.stat(target)
      if (!stat.isFile()) continue
      await fs.access(target, fs.constants.X_OK)
      return true
    } catch {
      // Not here.
    }
  }
  return false
}

async function pickUnusedTerminal(): Promise<CandidateTerminal> {
  for (const candidate of CANDIDATE_TERMINALS) {
    if (process.platform === 'darwin') {
      const appInApps = await fs.access(`/Applications/${candidate.macApp}.app`).then(() => true, () => false)
      const appInHome = await fs.access(path.join(os.homedir(), 'Applications', `${candidate.macApp}.app`)).then(() => true, () => false)
      if (appInApps || appInHome) continue
    }
    if (await isExecutableOnHost(candidate.command)) continue
    return candidate
  }
  throw new Error('Could not find an uninstalled candidate terminal emulator on this machine for the test')
}

async function installStandInTerminal(fixture: Fixture, command: string): Promise<{ bin: string; script: string; log: string }> {
  const bin = fixture.path('bin')
  const log = fixture.path('terminal-launch.log')
  await fs.mkdir(bin, { recursive: true })
  const script = path.join(bin, command)
  // Logs `$PWD|<args>` and runs any launcher script passed via `--run <script>` so custom agent tests execute end-to-end.
  await fs.writeFile(
    script,
    [
      '#!/bin/sh',
      `printf '%s|%s\\n' "$PWD" "$*" >> '${log}'`,
      'while [ $# -gt 0 ]; do',
      '  if [ "$1" = "--run" ] && [ -n "${2:-}" ]; then',
      '    sh "$2"',
      '    exit $?',
      '  fi',
      '  shift',
      'done',
      '',
    ].join('\n'),
  )
  await fs.chmod(script, 0o755)
  return { bin, script, log }
}

async function openPreferencesTools(page: LaunchedApp['page']): Promise<void> {
  const prefTab = page.getByRole('tab', { name: 'Preferences' })
  if (await prefTab.count()) await prefTab.click()
  else await page.getByRole('tablist', { name: 'Open repositories' }).getByRole('button', { name: 'Preferences', exact: true }).click()
  await page.getByTestId('preferences').waitFor()
  await page.locator('.og-pref__nav').getByRole('button', { name: 'Terminal and editor', exact: true }).click()
}

describe('configurable external terminal emulators', () => {
  test('selects an external terminal in Preferences and opens it via Toolbar and command palette', async () => {
    const terminal = await pickUnusedTerminal()
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# Demo\n')
      f.commit('Initial commit')
    })
    const home = fixture.path('home')
    await fs.mkdir(home, { recursive: true })
    const { bin, log } = await installStandInTerminal(fixture, terminal.command)
    const mod = process.platform === 'darwin' ? 'Meta' : 'Control'

    app = await launchApp({ openPath: fixture.dir, path: bin, home })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    // Configure external terminal in Preferences › Terminal and editor.
    await openPreferencesTools(page)
    await page.getByRole('switch', { name: 'Use the built-in terminal' }).click()
    await page.getByLabel('Terminal', { exact: true }).selectOption(terminal.id)

    await page.locator('[data-tab-id^="repo:"]').first().click()
    await page.getByRole('toolbar', { name: 'Repository actions' }).getByRole('button', { name: 'Terminal', exact: true }).click()

    const realRepo = await fs.realpath(fixture.dir)
    await waitFor(
      () => fs.readFile(log, 'utf8').catch(() => ''),
      (text) => text.includes(`${realRepo}|`) && text.includes(realRepo),
      'configured terminal to open in repository',
    )
    expect(await page.getByTestId('terminal-panel').count()).toBe(0)

    // Also verify FuzzyFinder lists `Open in <Terminal>`.
    await fs.writeFile(log, '')
    await page.keyboard.press(`${mod}+p`)
    const input = page.locator('.og-fuzzy__input')
    await input.waitFor()
    await input.fill(terminal.name)
    const option = page.getByRole('dialog', { name: 'Fuzzy finder' }).getByRole('option', { name: new RegExp(`Open in ${terminal.name}`) })
    await option.waitFor()
    await option.click()

    await waitFor(
      () => fs.readFile(log, 'utf8').catch(() => ''),
      (text) => text.includes(`${realRepo}|`),
      'command palette to open repository in terminal',
    )
  })

  test('supports a custom external terminal for repository terminals while CLI agents always run in the built-in terminal', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# Demo\n')
      f.commit('Initial commit')
    })
    const home = fixture.path('home')
    await fs.mkdir(home, { recursive: true })
    const { bin, script, log } = await installStandInTerminal(fixture, 'my-custom-term')

    const fakeAgent = fixture.path('fake-agent')
    await fs.writeFile(fakeAgent, ['#!/bin/sh', 'echo "ran in $PWD" > agent-ran.txt', 'echo done > agent-done.txt', ''].join('\n'))
    await fs.chmod(fakeAgent, 0o755)

    app = await launchApp({ openPath: fixture.dir, path: bin, home })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    // Configure Custom terminal in Preferences › Terminal and editor, and switch default terminal to external.
    await openPreferencesTools(page)
    await page.getByRole('switch', { name: 'Use the built-in terminal' }).click()
    await page.getByLabel('Terminal', { exact: true }).selectOption('custom')
    const cmdInput = page.getByTestId('custom-terminal-command')
    await cmdInput.fill(script)
    await cmdInput.press('Enter')
    const argsInput = page.getByTestId('custom-terminal-args')
    await argsInput.fill('--dir {cwd}')
    await argsInput.press('Enter')
    const cmdArgsInput = page.getByTestId('custom-terminal-command-args')
    await cmdArgsInput.fill('--dir {cwd} --run {command}')
    await cmdArgsInput.press('Enter')

    // Verify settings persisted before checking Preferences › Agents and returning to repo.
    await expect
      .poll(async () => {
        const res = await page.evaluate(() => window.opengit.invoke<{ customTerminal: { command: string; args: string; commandArgs: string } }>('app.getSettings', []))
        return res.ok ? res.value.customTerminal : null
      })
      .toEqual({ command: script, args: '--dir {cwd}', commandArgs: '--dir {cwd} --run {command}' })

    // Preferences › Agents should no longer expose an Agent terminal picker.
    await page.locator('.og-pref__nav').getByRole('button', { name: 'Agents', exact: true }).click()
    await page.getByTestId('preferences-agents').waitFor()
    expect(await page.getByTestId('agent-terminal-select').count()).toBe(0)
    expect(await page.getByLabel('Agent terminal', { exact: true }).count()).toBe(0)

    await page.locator('[data-tab-id^="repo:"]').first().click()

    // Regular Toolbar Terminal opens the configured custom external terminal.
    await page.getByRole('toolbar', { name: 'Repository actions' }).getByRole('button', { name: 'Terminal', exact: true }).click()
    const realRepo = await fs.realpath(fixture.dir)
    await waitFor(
      () => fs.readFile(log, 'utf8').catch(() => ''),
      (text) => text.includes(`${realRepo}|--dir ${realRepo}`),
      'custom terminal to open in repository',
    )
    expect(await page.getByTestId('terminal-panel').count()).toBe(0)

    // Clear log before starting a CLI agent session.
    await fs.writeFile(log, '')

    // Start an AI agent session: no Terminal picker should be present, and the agent runs in the built-in terminal.
    await page.getByRole('radio', { name: 'Agents' }).click()
    await page.getByTestId('agents-view').waitFor()
    await page.getByTestId('start-agent-session').click()
    const dialog = page.getByRole('dialog')
    expect(await dialog.getByLabel('Terminal', { exact: true }).count()).toBe(0)
    await dialog.getByLabel('Coding agent', { exact: true }).selectOption('custom')
    await dialog.getByLabel('Command', { exact: true }).fill(fakeAgent)
    const hint = await dialog.getByTestId('session-branch-hint').innerText()
    const match = /\(e\.g\. ([a-z]+-[a-z]+)\)/.exec(hint)
    expect(match, `expected Docker-style branch hint, got: ${hint}`).not.toBeNull()
    const branch = match![1]
    await dialog.getByRole('button', { name: 'Start an Agent Session' }).click()

    const realRoot = await fs.realpath(fixture.root)
    const worktree = path.join(realRoot, 'repo.worktrees', branch)
    await waitFor(
      () => fs.access(path.join(worktree, 'agent-done.txt')).then(() => true, () => false),
      (done) => done,
      'built-in terminal to run the agent inside the new worktree',
    )

    expect(await fs.readFile(path.join(worktree, 'agent-ran.txt'), 'utf8')).toBe(`ran in ${worktree}\n`)
    await page.getByTestId('terminal-panel').waitFor()
    expect(await fs.readFile(log, 'utf8')).toBe('')
  })
})
