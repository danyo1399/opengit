import { promises as fs } from 'node:fs'
import http from 'node:http'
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

const MAC = process.platform === 'darwin'
const SAVE = MAC ? 'Meta+s' : 'Control+s'
const FUZZY = MAC ? 'Meta+p' : 'Control+p'

async function makeHtmlFixture(): Promise<{ fixture: Fixture; initialCommitSha: string }> {
  let initialCommitSha = ''
  const fixture = await createFixture(async (f) => {
    await f.write(
      'index.html',
      [
        '<!doctype html>',
        '<html lang="en">',
        '<head>',
        '  <meta charset="utf-8">',
        '  <title>Historical Snapshot</title>',
        '</head>',
        '<body>',
        '  <h1 id="heading">Snapshot v1</h1>',
        '</body>',
        '</html>',
        '',
      ].join('\n'),
    )
    initialCommitSha = f.commit('Initial HTML snapshot', '2026-11-01T10:00:00Z')

    await f.write('styles.css', 'h1 { color: rgb(220, 38, 38); }\n')
    await f.write('app.js', 'document.getElementById("js-status").textContent = "script-loaded";\n')
    await f.write(
      'index.html',
      [
        '<!doctype html>',
        '<html lang="en">',
        '<head>',
        '  <meta charset="utf-8">',
        '  <title>Working Tree Page</title>',
        '  <link rel="stylesheet" href="./styles.css">',
        '</head>',
        '<body>',
        '  <h1 id="heading">Hello HTML</h1>',
        '  <p id="js-status">pending</p>',
        '  <script src="./app.js"></script>',
        '</body>',
        '</html>',
        '',
      ].join('\n'),
    )
    f.commit('Add styled working tree HTML', '2026-11-01T11:00:00Z')
  })
  return { fixture, initialCommitSha }
}

async function openRepo(fixture: Fixture): Promise<LaunchedApp> {
  app = await launchApp({ openPath: fixture.dir })
  await app.page.getByTestId('repo-view').waitFor()
  await app.page.getByTestId('graph-row').first().waitFor()
  return app
}

describe('HTML preview, Live Server, and File Explorer default app', () => {
  test('opens HTML in Source mode by default, previews local CSS/JS in sandboxed iframe, and updates after edit and save', async () => {
    const { fixture } = await makeHtmlFixture()
    const { page, screenshot } = await openRepo(fixture)

    await page.getByTestId('toolbar-explorer').click()
    await page.getByTestId('file-explorer-panel').waitFor()
    await page.locator('[data-explorer-file="index.html"]').click()
    await page.getByTestId('file-title').filter({ hasText: 'index.html' }).waitFor()

    // HTML opens in Source mode by default.
    const sourceRadio = page.getByRole('radio', { name: 'Source' })
    const previewRadio = page.getByRole('radio', { name: 'Preview' })
    await sourceRadio.waitFor()
    expect(await sourceRadio.getAttribute('aria-checked')).toBe('true')
    expect(await page.getByTestId('html-preview-iframe').count()).toBe(0)
    await expect.poll(() => page.locator('.og-code').first().innerText()).toContain('Hello HTML')

    // Switch to Preview: local CSS, JS, and sandbox isolation work inside the iframe without Go Live.
    await previewRadio.click()
    const iframe = page.getByTestId('html-preview-iframe')
    await iframe.waitFor()
    const frame = page.frameLocator('[data-testid="html-preview-iframe"]')
    await expect.poll(() => frame.locator('#heading').innerText()).toBe('Hello HTML')
    await expect.poll(() => frame.locator('#js-status').innerText()).toBe('script-loaded')
    const headingColor = await frame.locator('#heading').evaluate((el) => getComputedStyle(el).color)
    expect(headingColor).toBe('rgb(220, 38, 38)')

    // Embedded untrusted HTML must not have access to window.opengit preload APIs.
    const hasPreloadApi = await frame.locator('body').evaluate(() => typeof (window as { opengit?: unknown }).opengit !== 'undefined')
    expect(hasPreloadApi).toBe(false)
    await screenshot('html-preview')

    // Switch back to Source, edit and save, then verify Preview reflects the saved file.
    await sourceRadio.click()
    await page.getByRole('button', { name: 'Edit this file' }).click()
    const editor = page.getByRole('textbox', { name: 'File content' })
    await editor.waitFor()
    const updatedHtml = (await editor.inputValue()).replace('Hello HTML', 'Updated HTML Heading')
    await editor.fill(updatedHtml)
    await page.keyboard.press(SAVE)
    await expect.poll(() => page.getByTestId('file-unsaved').count()).toBe(0)

    await previewRadio.click()
    await page.getByTestId('html-preview-iframe').waitFor()
    await expect.poll(() => frame.locator('#heading').innerText()).toBe('Updated HTML Heading')
  })

  test('renders historical commit-rev HTML snapshots via srcdoc rather than working-tree edits', async () => {
    const { fixture } = await makeHtmlFixture()
    await fixture.write('index.html', '<html><body><h1 id="heading">Dirty Working Tree</h1></body></html>\n')

    const { page } = await openRepo(fixture)
    // Select the first commit ("Initial HTML snapshot") — the oldest commit row in the graph.
    await page.getByTestId('graph-row').last().click()
    await page.getByTestId('diff-file-list').locator('[data-file="index.html"]').click()
    await page.getByRole('button', { name: 'View file' }).click()
    await page.getByTestId('file-title').filter({ hasText: 'index.html' }).waitFor()

    await page.getByRole('radio', { name: 'Preview' }).click()
    await page.getByTestId('html-preview-snapshot-banner').waitFor()
    const frame = page.frameLocator('[data-testid="html-preview-iframe"]')
    await expect.poll(() => frame.locator('#heading').innerText()).toBe('Snapshot v1')
  })

  test('starts and stops Live Server from the status bar with SSE reload and Command Palette support', async () => {
    const { fixture } = await makeHtmlFixture()
    const { page, userDataDir } = await openRepo(fixture)

    const liveButton = page.getByTestId('status-live-server')
    await liveButton.waitFor()
    expect(await liveButton.innerText()).toContain('Go Live')

    // Start Live Server via status bar button.
    await liveButton.click()
    await expect.poll(() => liveButton.innerText()).toMatch(/^Port: \d+$/)
    const portText = await liveButton.innerText()
    const port = Number(portText.replace('Port:', '').trim())
    expect(port).toBeGreaterThan(0)

    const openedLinksPath = path.join(userDataDir, 'opened-links.txt')
    await waitFor(
      () => fs.readFile(openedLinksPath, 'utf8').catch(() => ''),
      (content) => content.includes(`http://127.0.0.1:${port}/`),
      'Live Server URL to open externally',
    )

    // Verify served HTML includes the SSE live reload script.
    const htmlRes = await fetch(`http://127.0.0.1:${port}/index.html`)
    expect(htmlRes.status).toBe(200)
    const htmlBody = await htmlRes.text()
    expect(htmlBody).toContain('Hello HTML')
    expect(htmlBody).toContain('/__opengit_live_reload')

    // Connect an SSE client and verify editing a file pushes `event: reload`.
    const sseChunks: string[] = []
    const sseReq = await new Promise<http.ClientRequest>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('SSE stream did not connect')), 5000)
      const req = http.get(`http://127.0.0.1:${port}/__opengit_live_reload`, (res) => {
        res.setEncoding('utf8')
        res.on('data', (chunk: string) => {
          sseChunks.push(chunk)
          if (chunk.includes(': connected')) {
            clearTimeout(timeout)
            resolve(req)
          }
        })
      })
      req.on('error', () => undefined)
    })

    await fixture.write('styles.css', 'h1 { color: rgb(22, 163, 74); }\n')
    await waitFor(
      () => sseChunks.join(''),
      (text) => text.includes('event: reload'),
      'SSE reload event after disk edit',
    )
    sseReq.destroy()

    // Stop Live Server via status bar menu and verify port is released.
    await liveButton.click()
    await page.getByRole('menuitem', { name: 'Stop Live Server' }).click()
    await expect.poll(() => liveButton.innerText()).toContain('Go Live')
    await expect(fetch(`http://127.0.0.1:${port}/index.html`)).rejects.toThrow()

    // Also verify Command Palette exposes Live Server: Start (Go Live) and Live Server: Stop.
    await page.keyboard.press(FUZZY)
    await page.locator('.og-fuzzy__input').fill('Live Server: Start')
    await page.getByRole('dialog', { name: 'Fuzzy finder' }).getByRole('option', { name: /Live Server: Start/ }).click()
    await expect.poll(() => liveButton.innerText()).toMatch(/^Port: \d+$/)

    await page.keyboard.press(FUZZY)
    await page.locator('.og-fuzzy__input').fill('Live Server: Stop')
    await page.getByRole('dialog', { name: 'Fuzzy finder' }).getByRole('option', { name: /Live Server: Stop/ }).click()
    await expect.poll(() => liveButton.innerText()).toContain('Go Live')
  })

  test('File Explorer context menu opens files in default app and with Live Server', async () => {
    const { fixture } = await makeHtmlFixture()
    const { page, userDataDir } = await openRepo(fixture)

    await page.getByTestId('toolbar-explorer').click()
    await page.getByTestId('file-explorer-panel').waitFor()
    const htmlRow = page.locator('[data-explorer-file="index.html"]')
    await htmlRow.waitFor()

    // Open in default app records the absolute file path via OPENGIT_OPENED_PATHS.
    await htmlRow.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Open in default app' }).click()
    const openedPathsFile = path.join(userDataDir, 'opened-paths.txt')
    const expectedPath = path.join(await fs.realpath(fixture.dir), 'index.html')
    await waitFor(
      () => fs.readFile(openedPathsFile, 'utf8').catch(() => ''),
      (content) => content.trim().split('\n').some((line) => line.endsWith('index.html') && (line === expectedPath || line === path.join(fixture.dir, 'index.html'))),
      'Open in default app to record index.html path',
    )

    // Open with Live Server starts Live Server and records the HTTP URL via OPENGIT_OPENED_LINKS.
    await htmlRow.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Open with Live Server' }).click()
    const liveButton = page.getByTestId('status-live-server')
    await expect.poll(() => liveButton.innerText()).toMatch(/^Port: \d+$/)
    const port = Number((await liveButton.innerText()).replace('Port:', '').trim())

    const openedLinksFile = path.join(userDataDir, 'opened-links.txt')
    await waitFor(
      () => fs.readFile(openedLinksFile, 'utf8').catch(() => ''),
      (content) => content.includes(`http://127.0.0.1:${port}/index.html`),
      'Open with Live Server to record HTTP URL',
    )
  })

  test('serves arbitrary folders (including git-ignored dist/) with concurrent instances, Status Bar menu, quick relaunch, and missing-root toast', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('.gitignore', 'dist/\n')
      await f.write('index.html', '<html><body><h1>Repo Root</h1></body></html>\n')
      await f.write('docs/index.html', '<html><body><h1>Docs Site</h1></body></html>\n')
      f.commit('Add root and docs site', '2026-11-01T12:00:00Z')
      // Git-ignored build output folder.
      await f.write('dist/index.html', '<html><body><h1>Dist Build</h1></body></html>\n')
    })
    const { page, userDataDir } = await openRepo(fixture)

    await page.getByTestId('toolbar-explorer').click()
    await page.getByTestId('file-explorer-panel').waitFor()

    // Ensure ignored folders like dist/ are visible (default showIgnored is true).
    const distRow = page.locator('[data-explorer-folder="dist"]')
    const docsRow = page.locator('[data-explorer-folder="docs"]')
    await distRow.waitFor()
    await docsRow.waitFor()

    // Launch Live Server rooted at dist/ via folder context menu.
    await distRow.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Open with Live Server' }).click()

    const liveButton = page.getByTestId('status-live-server')
    await expect.poll(() => liveButton.innerText()).toMatch(/^dist :\d+$/)
    const distPort = Number((await liveButton.innerText()).split(':').at(-1)!.trim())
    expect(distPort).toBeGreaterThan(0)

    const distRes = await fetch(`http://127.0.0.1:${distPort}/`)
    expect(distRes.status).toBe(200)
    expect(await distRes.text()).toContain('Dist Build')

    // Launch a second concurrent Live Server rooted at docs/.
    await docsRow.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Open with Live Server' }).click()

    await expect.poll(() => liveButton.innerText()).toBe('Live (2)')

    // Open Status Bar summary menu and verify both running instances are listed with ports.
    await liveButton.click()
    const menu = page.getByRole('menu').first()
    await menu.waitFor()
    const distMenuItem = menu.getByRole('menuitem', { name: /dist\// })
    const docsMenuItem = menu.getByRole('menuitem', { name: /docs\// })
    await distMenuItem.waitFor()
    await docsMenuItem.waitFor()
    const docsItemText = await docsMenuItem.innerText()
    const docsPortMatch = /:(\d+)/.exec(docsItemText)
    expect(docsPortMatch).not.toBeNull()
    const docsPort = Number(docsPortMatch![1])
    expect(docsPort).not.toBe(distPort)

    const docsRes = await fetch(`http://127.0.0.1:${docsPort}/`)
    expect(docsRes.status).toBe(200)
    expect(await docsRes.text()).toContain('Docs Site')

    // Stop dist/ via its submenu, leaving docs/ running.
    await distMenuItem.hover()
    await page.getByRole('menuitem', { name: 'Stop', exact: true }).click()
    await expect.poll(() => liveButton.innerText()).toBe(`docs :${docsPort}`)
    await expect(fetch(`http://127.0.0.1:${distPort}/`)).rejects.toThrow()
    expect((await fetch(`http://127.0.0.1:${docsPort}/`)).status).toBe(200)

    // Delete dist/ on disk, then attempt quick relaunch from Status Bar menu -> fails fast with error toast.
    await fs.rm(path.join(fixture.dir, 'dist'), { recursive: true, force: true })
    await liveButton.click()
    await page.getByRole('menuitem', { name: 'dist/', exact: true }).click()
    await page.locator('.og-toast', { hasText: 'Could not start Live Server' }).waitFor()
    // docs/ remains the only running server.
    expect(await liveButton.innerText()).toBe(`docs :${docsPort}`)

    // Recreate dist/ and quick-relaunch it from the Status Bar menu.
    await fixture.write('dist/index.html', '<html><body><h1>Dist Rebuilt</h1></body></html>\n')
    await liveButton.click()
    await page.getByRole('menuitem', { name: 'dist/', exact: true }).click()
    await expect.poll(() => liveButton.innerText()).toBe('Live (2)')

    const openedLinksFile = path.join(userDataDir, 'opened-links.txt')
    await waitFor(
      () => fs.readFile(openedLinksFile, 'utf8').catch(() => ''),
      (content) => content.trim().split('\n').length >= 3,
      'relaunched dist/ Live Server URL to open',
    )

    // Stop all Live Servers from the Status Bar menu.
    await liveButton.click()
    await page.getByRole('menuitem', { name: 'Stop all Live Servers' }).click()
    await expect.poll(() => liveButton.innerText()).toBe('Go Live')
    await expect(fetch(`http://127.0.0.1:${docsPort}/`)).rejects.toThrow()
  })
})
