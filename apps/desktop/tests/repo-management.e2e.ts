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

async function installStandInEditor(fixture: Fixture, command: string): Promise<{ bin: string; log: string }> {
  const bin = fixture.path('bin')
  const log = fixture.path('ide-launch.log')
  await fs.mkdir(bin, { recursive: true })
  const script = path.join(bin, command)
  await fs.writeFile(script, ['#!/bin/sh', `printf '%s\\n' "$*" >> '${log}'`, ''].join('\n'))
  await fs.chmod(script, 0o755)
  return { bin, log }
}

describe('repository management page', () => {
  test('lists sections, filters, toggles WIP, inspects README details, fetches/pulls all, and opens in external editor', async () => {
    const editor = await pickUnusedEditor()
    const alpha = await createFixture(async (f) => {
      await f.write('README.md', '# Alpha Project\n\nAlpha README details.\n')
      f.commit('Initial alpha')
    })
    const bare = alpha.path('alpha-remote.git')
    alpha.git(['init', '--bare', '-b', 'main', bare])
    alpha.git(['remote', 'add', 'origin', bare])
    alpha.git(['push', '-u', 'origin', 'main'])

    // Push a commit from another clone so alpha falls 1 commit behind once fetched.
    const other = alpha.path('other-clone')
    alpha.gitIn(alpha.root, ['clone', '-b', 'main', bare, other])
    alpha.gitIn(other, ['config', 'user.name', 'Other User'])
    alpha.gitIn(other, ['config', 'user.email', 'other@example.com'])
    await fs.writeFile(path.join(other, 'remote.txt'), 'from remote\n')
    alpha.gitIn(other, ['add', 'remote.txt'])
    alpha.gitIn(other, ['commit', '-m', 'Remote update'])
    alpha.gitIn(other, ['push', 'origin', 'main'])

    // Leave an untracked file in alpha so WIP summary reports + 1.
    await alpha.write('draft.txt', 'wip\n')

    const beta = await createFixture(async (f) => {
      await f.write('README.md', '# Beta Project\n')
      f.commit('Initial beta')
    })

    const home = alpha.path('home')
    await fs.mkdir(home, { recursive: true })
    const { bin, log } = await installStandInEditor(alpha, editor.command)

    app = await launchApp({
      openPath: [alpha.dir, beta.dir].join(path.delimiter),
      path: bin,
      home,
    })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()

    // Configure the stand-in editor so external editor actions launch it cleanly.
    await page.evaluate(
      (editorId) => window.opengit.invoke('app.updateSettings', [{ editor: editorId }]),
      editor.id,
    )

    // Open Repository Management via the folder tab.
    await page.getByTestId('tab-repo-management').click()
    await page.getByTestId('repo-management').waitFor()
    await expect.poll(() => page.getByRole('heading', { name: 'Repository Management' }).count()).toBe(1)

    const openSection = page.getByTestId('repo-section-open')
    const recentSection = page.getByTestId('repo-section-recent')
    const allSection = page.getByTestId('repo-section-all')

    await expect.poll(() => openSection.getByTestId('repo-mgmt-row').count()).toBe(2)
    await expect.poll(() => recentSection.getByTestId('repo-mgmt-row').count()).toBe(2)
    await expect.poll(() => allSection.getByTestId('repo-mgmt-row').count()).toBe(2)

    const realAlpha = await fs.realpath(alpha.dir)
    const realBeta = await fs.realpath(beta.dir)

    // WIP summary is enabled by default and shows + 1 for alpha.
    const alphaOpenRow = openSection.locator(`[data-repo="${realAlpha}"]`)
    await alphaOpenRow.getByTestId('repo-wip-badge').waitFor()
    expect(await alphaOpenRow.getByTestId('repo-wip-badge').innerText()).toContain('+ 1')

    // Unchecking WIP summary hides WIP badges; checking restores them.
    const wipToggle = page.getByRole('checkbox', { name: 'WIP summary' })
    await wipToggle.click()
    await expect.poll(() => openSection.getByTestId('repo-wip-badge').count()).toBe(0)
    await wipToggle.click()
    await alphaOpenRow.getByTestId('repo-wip-badge').waitFor()

    // Search filters rows and shows "No matches" in empty sections.
    const search = page.getByRole('textbox', { name: 'Search repositories' })
    await search.fill('nonexistent-repo')
    await expect.poll(() => openSection.locator('.og-repomgmt__empty').innerText()).toBe('No matches')
    await page.getByRole('button', { name: 'Clear search' }).click()
    await expect.poll(() => openSection.getByTestId('repo-mgmt-row').count()).toBe(2)

    // Collapse & Expand buttons toggle all sections.
    await page.getByRole('button', { name: 'Collapse' }).click()
    await expect.poll(() => openSection.getByTestId('repo-mgmt-row').count()).toBe(0)
    await page.getByRole('button', { name: 'Expand' }).click()
    await expect.poll(() => openSection.getByTestId('repo-mgmt-row').count()).toBe(2)

    // Section three-dots menu: Select All, Unselect All, Change color, Hide + restore.
    await openSection.getByRole('button', { name: 'Section options for Open repositories' }).click()
    await page.getByRole('menuitem', { name: 'Select All', exact: true }).click()
    expect(await alphaOpenRow.getByRole('checkbox').isChecked()).toBe(true)

    await openSection.getByRole('button', { name: 'Section options for Open repositories' }).click()
    await page.getByRole('menuitem', { name: 'Unselect All', exact: true }).click()
    expect(await alphaOpenRow.getByRole('checkbox').isChecked()).toBe(false)

    await openSection.getByRole('button', { name: 'Section options for Open repositories' }).click()
    await page.getByRole('menuitem', { name: 'Change color' }).hover()
    await page.getByRole('menuitem', { name: 'Blue' }).click()
    await expect.poll(() => openSection.evaluate((el) => el.classList.contains('og-repomgmt__section--colored'))).toBe(true)

    const favSection = page.getByTestId('repo-section-favorites')
    await favSection.getByRole('button', { name: 'Section options for Favorites' }).click()
    await page.getByRole('menuitem', { name: 'Hide' }).click()
    await expect.poll(() => page.getByTestId('repo-section-favorites').count()).toBe(0)
    await page.getByTestId('repo-mgmt-hidden-sections').click()
    await page.getByRole('menuitem', { name: 'Show Favorites' }).click()
    await page.getByTestId('repo-section-favorites').waitFor()

    // Open repository details drawer and verify README rendering and drag resizing.
    await alphaOpenRow.getByRole('button', { name: /Open repository details/ }).click()
    const drawer = page.getByTestId('repo-details-drawer')
    const resizer = page.getByTestId('repo-details-resizer')
    await drawer.waitFor()
    await resizer.waitFor()
    await drawer.getByText('Alpha Project').waitFor()
    await drawer.getByText('Alpha README details.').waitFor()

    const initialDrawerBox = await drawer.boundingBox()
    const resizerBox = await resizer.boundingBox()
    expect(initialDrawerBox).not.toBeNull()
    expect(resizerBox).not.toBeNull()

    const startX = resizerBox!.x + resizerBox!.width / 2
    const startY = resizerBox!.y + resizerBox!.height / 2
    await page.mouse.move(startX, startY)
    await page.mouse.down()
    await page.mouse.move(startX - 120, startY, { steps: 5 })
    await page.mouse.up()

    const widenedBox = await drawer.boundingBox()
    expect(widenedBox).not.toBeNull()
    expect(widenedBox!.width).toBeGreaterThan(initialDrawerBox!.width + 80)

    // Resized width persists across closing and reopening the drawer.
    await drawer.getByRole('button', { name: 'Close repository details' }).click()
    await expect.poll(() => page.getByTestId('repo-details-drawer').count()).toBe(0)
    await expect.poll(() => page.getByTestId('repo-details-resizer').count()).toBe(0)

    await alphaOpenRow.getByRole('button', { name: /Open repository details/ }).click()
    await drawer.waitFor()
    const reopenedBox = await drawer.boundingBox()
    expect(reopenedBox).not.toBeNull()
    expect(Math.abs(reopenedBox!.width - widenedBox!.width)).toBeLessThanOrEqual(2)

    // Double-clicking the drag bar resets the drawer width to the default.
    await resizer.dblclick()
    await expect
      .poll(async () => {
        const box = await drawer.boundingBox()
        return box ? Math.abs(box.width - initialDrawerBox!.width) : Number.POSITIVE_INFINITY
      })
      .toBeLessThanOrEqual(4)

    await drawer.getByRole('button', { name: 'Close repository details' }).click()
    await expect.poll(() => page.getByTestId('repo-details-drawer').count()).toBe(0)

    // Fetch all repositories updates alpha to show 1 behind.
    await openSection.getByRole('button', { name: /Fetch all repositories/ }).click()
    await expect.poll(() => alphaOpenRow.locator('.og-repomgmt__pill--behind').innerText()).toBe('1')

    // Pull all repositories pulls the remote commit into alpha and clears behind count.
    await openSection.getByRole('button', { name: /Pull all repositories/ }).click()
    await expect.poll(() => alphaOpenRow.locator('.og-repomgmt__pill--behind').count()).toBe(0)
    expect(await alpha.read('remote.txt')).toBe('from remote\n')

    // Open in external editor: single row and bulk section icon.
    await alphaOpenRow.getByRole('button', { name: /Open .* in external editor/ }).click()
    await waitFor(
      () => fs.readFile(log, 'utf8').catch(() => ''),
      (text) => text.includes(`${realAlpha}\n`),
      'single-row external editor launch',
    )

    await openSection.getByRole('button', { name: 'Open all repositories in external editor' }).click()
    await waitFor(
      () => fs.readFile(log, 'utf8').catch(() => ''),
      (text) => text.includes(`${realBeta}\n`),
      'bulk external editor launch',
    )

    // Close all tabs and Remove all recent repositories.
    await openSection.getByRole('button', { name: 'Close all tabs' }).click()
    await expect.poll(() => openSection.getByTestId('repo-mgmt-row').count()).toBe(0)

    await recentSection.getByRole('button', { name: 'Remove all' }).click()
    await expect.poll(() => recentSection.getByTestId('repo-mgmt-row').count()).toBe(0)
  })
})
