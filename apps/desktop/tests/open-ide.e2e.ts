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

interface CandidateEditor {
  id: string
  name: string
  command: string
  macApp: string
}

const CANDIDATE_EDITORS: CandidateEditor[] = [
  { id: 'windsurf', name: 'Windsurf', command: 'windsurf', macApp: 'Windsurf' },
  { id: 'vscodium', name: 'VSCodium', command: 'codium', macApp: 'VSCodium' },
  { id: 'zed', name: 'Zed', command: 'zed', macApp: 'Zed' },
  { id: 'rustrover', name: 'RustRover', command: 'rustrover', macApp: 'RustRover' },
  { id: 'goland', name: 'GoLand', command: 'goland', macApp: 'GoLand' },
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

async function pickUnusedEditor(): Promise<CandidateEditor> {
  for (const candidate of CANDIDATE_EDITORS) {
    if (process.platform === 'darwin') {
      const appInApps = await fs.access(`/Applications/${candidate.macApp}.app`).then(() => true, () => false)
      const appInHome = await fs.access(path.join(os.homedir(), 'Applications', `${candidate.macApp}.app`)).then(() => true, () => false)
      if (appInApps || appInHome) continue
    }
    if (await isExecutableOnHost(candidate.command)) continue
    return candidate
  }
  throw new Error('Could not find an uninstalled candidate IDE on this machine for the test')
}

async function installStandIn(fixture: Fixture, command: string): Promise<{ bin: string; log: string }> {
  const bin = fixture.path('bin')
  const log = fixture.path('ide-launch.log')
  await fs.mkdir(bin, { recursive: true })
  const script = path.join(bin, command)
  await fs.writeFile(script, ['#!/bin/sh', `printf '%s|%s\\n' "$PWD" "$*" >> '${log}'`, ''].join('\n'))
  await fs.chmod(script, 0o755)
  return { bin, log }
}

describe('open current branch in an installed IDE', () => {
  test('lists installed IDEs in the command palette and opens the active branch working tree', async () => {
    const editor = await pickUnusedEditor()
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# Demo\n')
      f.commit('Initial commit')
    })
    const worktreePath = fixture.path('repo.worktrees/feat-ide')
    fixture.git(['worktree', 'add', '-b', 'feat-ide', worktreePath])

    const home = fixture.path('home')
    await fs.mkdir(home, { recursive: true })
    const { bin, log } = await installStandIn(fixture, editor.command)
    const mod = process.platform === 'darwin' ? 'Meta' : 'Control'

    app = await launchApp({ openPath: fixture.dir, path: bin, home })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    // Open the command palette and search for "open".
    await page.keyboard.press(`${mod}+p`)
    const input = page.locator('.og-fuzzy__input')
    await input.waitFor()
    await input.fill('open')

    const option = page.getByRole('dialog', { name: 'Fuzzy finder' }).getByRole('option', { name: new RegExp(`Open in ${editor.name}`) })
    await option.waitFor()
    expect(await option.innerText()).toContain('main')
    await option.click()

    const realMain = await fs.realpath(fixture.dir)
    await waitFor(
      () => fs.readFile(log, 'utf8').catch(() => ''),
      (text) => text.includes(`${realMain}|${realMain}\n`),
      'stand-in IDE to open the main repository path',
    )

    // Searching by "ide" also finds the command via keywords.
    await page.keyboard.press(`${mod}+p`)
    await input.waitFor()
    await input.fill('ide')
    await option.waitFor()
    await page.keyboard.press('Escape')

    // Switch to the linked worktree on branch `feat-ide` and run the command again.
    const featLabel = page.locator('[data-ref-kind="local"][data-ref-name="feat-ide"]')
    await featLabel.waitFor()
    await featLabel.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Open worktree from feat-ide', exact: true }).click()

    const realWorktree = await fs.realpath(worktreePath)
    await page.locator(`[data-tab-id="repo:${realWorktree}"]`).waitFor()
    await page.getByTestId('toolbar-worktree').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    await page.keyboard.press(`${mod}+p`)
    await input.waitFor()
    await input.fill('open')
    await option.waitFor()
    expect(await option.innerText()).toContain('feat-ide')
    await option.click()

    await waitFor(
      () => fs.readFile(log, 'utf8').catch(() => ''),
      (text) => text.includes(`${realWorktree}|${realWorktree}\n`),
      'stand-in IDE to open the linked worktree path',
    )
  })
})
