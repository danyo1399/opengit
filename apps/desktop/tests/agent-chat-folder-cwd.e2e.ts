import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { cleanupFixtures, createFixture } from './fixture'
import { configureAi, launchApp, releaseDataFolder, standInAgentModel, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  await app?.close()
  app = null
  for (const cleanup of cleanups.splice(0)) await cleanup()
  await cleanupFixtures()
})

describe('folder-scoped Agent Chat (issue #206)', () => {
  test('starts a new folder chat from File Explorer, executes Pi in that folder, handles repeat drafts, attachments, and Add to chat independently', async () => {
    const model = await standInAgentModel({ command: 'pwd && echo agent-was-here' })
    cleanups.push(model.close)

    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# Monorepo Root\n')
      await f.write('packages/app/src/index.ts', 'export const APP_TOKEN = "from-app-package"\n')
      f.commit('Initial monorepo', '2026-12-29T10:00:00Z')
    })

    const realAppDir = await fs.realpath(path.join(fixture.dir, 'packages', 'app'))

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, model.url, 'stand-in', 'openai', 'stand-in-key')

    // Open File Explorer and expand packages/ to reveal packages/app.
    await page.getByTestId('toolbar-explorer').click()
    await page.getByTestId('file-explorer-panel').waitFor()
    await page.locator('[data-explorer-folder="packages"]').click()
    const appFolderRow = page.locator('[data-explorer-folder="packages/app"]')
    await appFolderRow.waitFor()

    // Right-click packages/app and choose "Start a new agent chat here".
    await appFolderRow.click({ button: 'right' })
    const startHereItem = page.getByRole('menuitem', { name: 'Start a new agent chat here' })
    const addToChatItem = page.getByRole('menuitem', { name: 'Add to chat' })
    await startHereItem.waitFor()
    expect(await addToChatItem.isVisible()).toBe(true)
    await startHereItem.click()

    // Agent Chat opens with composer focused, folder header chip, no auto folder attachment, no persisted session yet.
    await page.getByTestId('agent-chat').waitFor()
    await expect.poll(() => page.getByTestId('chat-model').inputValue()).toBe('standin/stand-in')
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('data-testid'))).toBe('chat-input')

    const headerChip = page.getByTestId('chat-checkout-chip')
    await expect.poll(() => headerChip.textContent()).toContain('packages/app')
    expect(await headerChip.getAttribute('data-folder')).toBe('packages/app')
    expect(await headerChip.getAttribute('data-tip')).toContain(realAppDir)
    expect(await page.getByTestId('chat-context-chip').count()).toBe(0)

    // Open sessions sidebar and verify no empty session was persisted before sending.
    await page.getByTestId('chat-sessions-sidebar-toggle').click()
    await page.getByTestId('chat-sessions-sidebar').waitFor()
    expect(await page.getByTestId('chat-session-item').count()).toBe(0)

    // Attach a repo-relative file to the folder draft via File Explorer's "Add to chat" to verify no double-prefixing.
    await appFolderRow.click()
    await page.locator('[data-explorer-folder="packages/app/src"]').click()
    const indexRow = page.locator('[data-explorer-file="packages/app/src/index.ts"]')
    await indexRow.waitFor()
    await indexRow.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Add to chat' }).click()
    expect(await page.getByTestId('chat-context-chip').count()).toBe(1)

    // Enable Full access and send the first message.
    await page.getByRole('radio', { name: 'Full access' }).click()
    await page.getByTestId('chat-input').fill('Check working directory')
    await page.getByTestId('chat-input').press('Enter')

    await page.getByText('The command printed').waitFor()
    await page.getByTestId('chat-stop').waitFor({ state: 'detached' })

    // Verify Pi executed the shell tool inside packages/app and attached file resolved without double-prefixing.
    const serializedRequests = JSON.stringify(model.requests)
    expect(serializedRequests).toContain(realAppDir)
    expect(serializedRequests).toContain('from-app-package')
    expect(serializedRequests).not.toContain('packages/app/packages/app')

    // Session appears in owning repository's session list with relative-folder badge.
    await expect.poll(() => page.getByTestId('chat-session-item').count()).toBe(1)
    const folderBadge = page.getByTestId('chat-session-folder').first()
    expect(await folderBadge.textContent()).toContain('packages/app')
    expect(await folderBadge.getAttribute('data-tip')).toContain(realAppDir)

    // Repeating "Start a new agent chat here" on packages/app starts a brand-new empty draft
    // (does not resume the committed session, does not attach folder context, does not persist an empty session).
    await appFolderRow.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Start a new agent chat here' }).click()
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('data-testid'))).toBe('chat-input')
    expect(await page.getByTestId('chat-user').count()).toBe(0)
    expect(await page.getByTestId('chat-context-chip').count()).toBe(0)
    expect(await page.getByTestId('chat-session-item').count()).toBe(1)
    expect(await headerChip.getAttribute('data-folder')).toBe('packages/app')

    // "Add to chat" on the folder keeps its existing independent behavior.
    await appFolderRow.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Add to chat' }).click()
    await expect.poll(() => page.getByTestId('chat-context-chip').count()).toBe(1)
    expect(await page.getByTestId('chat-context-chip').first().textContent()).toContain('app/')
  })

  test('resolves Markdown relative file links against session cwd first, then repository root', async () => {
    const model = await standInAgentModel({
      streamText: async (emit) => {
        emit('Check [local config](config.json), [root readme](README.md), and [local note](local.txt).')
      },
    })
    cleanups.push(model.close)

    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# ROOT_README_MARKER\n')
      await f.write('config.json', '{"scope": "ROOT_CONFIG_MARKER"}\n')
      await f.write('packages/app/config.json', '{"scope": "SUBFOLDER_CONFIG_MARKER"}\n')
      await f.write('packages/app/local.txt', 'LOCAL_SUBFOLDER_FILE_MARKER\n')
      f.commit('Initial files', '2026-12-29T10:05:00Z')
    })

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, model.url, 'stand-in', 'openai', 'stand-in-key')

    await page.getByTestId('toolbar-explorer').click()
    await page.getByTestId('file-explorer-panel').waitFor()
    await page.locator('[data-explorer-folder="packages"]').click()
    await page.locator('[data-explorer-folder="packages/app"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Start a new agent chat here' }).click()

    await page.getByTestId('agent-chat').waitFor()
    await expect.poll(() => page.getByTestId('chat-model').inputValue()).toBe('standin/stand-in')
    await page.getByTestId('chat-input').fill('Show links')
    await page.getByTestId('chat-input').press('Enter')
    await page.getByRole('link', { name: 'local config' }).waitFor()

    // config.json exists in BOTH packages/app/ and repo root -> resolves to packages/app/config.json first!
    await page.getByRole('link', { name: 'local config' }).click()
    await page.getByText('SUBFOLDER_CONFIG_MARKER').waitFor()

    // README.md exists ONLY at repo root -> falls back to repo root README.md!
    await page.getByRole('link', { name: 'root readme' }).click()
    await page.getByText('ROOT_README_MARKER').waitFor()

    // local.txt exists in packages/app/ -> opens packages/app/local.txt!
    await page.getByRole('link', { name: 'local note' }).click()
    await page.getByText('LOCAL_SUBFOLDER_FILE_MARKER').waitFor()
  })

  test('supports ignored folders and in-repo symlinks, rejects escaping symlinks, and opens missing-folder sessions read-only with Fork', async () => {
    const model = await standInAgentModel({
      streamText: async (emit) => {
        emit('Folder analysis saved in transcript.')
      },
    })
    cleanups.push(model.close)

    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-outside-symlink-'))
    cleanups.push(() => fs.rm(outsideDir, { recursive: true, force: true }))
    await fs.writeFile(path.join(outsideDir, 'secret.txt'), 'outside', 'utf8')

    const fixture = await createFixture(async (f) => {
      await f.write('.gitignore', 'ignored-pkg/\n')
      await f.write('README.md', '# demo\n')
      await f.write('packages/real/file.ts', 'export const x = 1\n')
      await f.write('packages/ephemeral/temp.ts', 'export const y = 2\n')
      f.commit('Initial commit', '2026-12-29T10:10:00Z')
    })

    await fs.mkdir(path.join(fixture.dir, 'ignored-pkg'), { recursive: true })
    await fs.writeFile(path.join(fixture.dir, 'ignored-pkg', 'build.log'), 'ok\n', 'utf8')
    await fs.symlink('real', path.join(fixture.dir, 'packages', 'in-repo-link'))
    await fs.symlink(outsideDir, path.join(fixture.dir, 'outside-link'))

    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-folder-e2e-data-'))
    cleanups.push(() => releaseDataFolder(userDataDir))

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    let { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, model.url, 'stand-in', 'openai', 'stand-in-key')

    await page.getByTestId('toolbar-explorer').click()
    await page.getByTestId('file-explorer-panel').waitFor()

    // 1. Ignored folder is allowed for "Start a new agent chat here" (while "Add to chat" stays omitted for ignored folders).
    const ignoredRow = page.locator('[data-explorer-folder="ignored-pkg"]')
    await ignoredRow.waitFor()
    await ignoredRow.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Start a new agent chat here' }).waitFor()
    expect(await page.getByRole('menuitem', { name: 'Add to chat' }).count()).toBe(0)
    await page.getByRole('menuitem', { name: 'Start a new agent chat here' }).click()
    await page.getByTestId('agent-chat').waitFor()
    await expect.poll(() => page.getByTestId('chat-checkout-chip').getAttribute('data-folder')).toBe('ignored-pkg')

    // 2. Valid in-repo symlinked directory is allowed.
    await page.locator('[data-explorer-folder="packages"]').click()
    const inRepoLinkRow = page.locator('[data-explorer-folder="packages/in-repo-link"]')
    await inRepoLinkRow.waitFor()
    await inRepoLinkRow.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Start a new agent chat here' }).click()
    await expect.poll(() => page.getByTestId('chat-checkout-chip').getAttribute('data-folder')).toBe('packages/in-repo-link')

    // 3. Escaping symlink pointing outside checkout is rejected with an error toast.
    const escapeRow = page.locator('[data-explorer-folder="outside-link"]')
    await escapeRow.waitFor()
    await escapeRow.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Start a new agent chat here' }).click()
    const alertToast = page.getByRole('alert').filter({ hasText: 'Could not start agent chat' })
    await alertToast.waitFor()
    await alertToast.getByRole('button', { name: 'Details' }).click()
    await alertToast.getByText(/outside the repository checkout/i).waitFor()
    // Active draft remains packages/in-repo-link (never switched to outside-link).
    expect(await page.getByTestId('chat-checkout-chip').getAttribute('data-folder')).toBe('packages/in-repo-link')

    // 4. Create a committed session in packages/ephemeral, then delete the folder and relaunch.
    const ephemeralRow = page.locator('[data-explorer-folder="packages/ephemeral"]')
    await ephemeralRow.waitFor()
    await ephemeralRow.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Start a new agent chat here' }).click()
    await expect.poll(() => page.getByTestId('chat-checkout-chip').getAttribute('data-folder')).toBe('packages/ephemeral')
    await expect.poll(() => page.getByTestId('chat-model').inputValue()).toBe('standin/stand-in')
    await page.getByTestId('chat-input').fill('Analyze ephemeral folder')
    await page.getByTestId('chat-input').press('Enter')
    await page.getByText('Folder analysis saved in transcript.').waitFor()

    // Close app, delete packages/ephemeral on disk, and relaunch.
    await app.close()
    app = null
    await fs.rm(path.join(fixture.dir, 'packages', 'ephemeral'), { recursive: true, force: true })

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    page = app.page
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('toolbar-chat').click()
    await page.getByTestId('agent-chat').waitFor()

    // Open the persisted missing-folder session from the sessions list.
    await page.getByTestId('chat-session-item').first().click()
    await page.getByText('Folder analysis saved in transcript.').waitFor()
    await page.getByTestId('chat-missing-folder-bar').waitFor()
    expect(await page.getByTestId('chat-input').count()).toBe(0)
    expect(await page.getByTestId('chat-model').isDisabled()).toBe(true)

    // Forking the missing-folder session into a live checkout restores an active writable session with full history.
    const forkDefault = page.getByTestId('chat-missing-folder-fork-default')
    await forkDefault.waitFor()
    await forkDefault.click()
    await page.getByTestId('chat-input').waitFor()
    await page.getByText('Folder analysis saved in transcript.').waitFor()
    expect(await page.getByTestId('chat-missing-folder-bar').count()).toBe(0)
    expect(await page.getByTestId('chat-model').isDisabled()).toBe(false)
  })
})
