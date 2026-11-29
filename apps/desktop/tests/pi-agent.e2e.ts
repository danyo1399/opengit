import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures } from './fixture'
import { launchApp, piSetup, standInPiModel, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  await app?.close()
  app = null
  for (const cleanup of cleanups.splice(0)) await cleanup()
  await cleanupFixtures()
})

describe('the built-in agent', () => {
  test('runs a command once allowed, and says what came of it', async () => {
    const model = await standInPiModel()
    cleanups.push(model.close)
    const agentDir = await piSetup(model.url)
    cleanups.push(() => fs.rm(agentDir, { recursive: true, force: true }))
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    app = await launchApp({ openPath: fixture.dir, env: { PI_CODING_AGENT_DIR: agentDir } })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByRole('radio', { name: 'Agents' }).click()
    await page.getByTestId('agents-view').waitFor()
    await app.screenshot('pi-agents-panel')
    await page.getByTestId('open-agent-chat').click()

    await expect.poll(() => page.getByTestId('pi-model').inputValue()).toBe('standin/stand-in')
    await page.getByTestId('pi-input').fill('What does echo print?')
    await page.getByTestId('pi-input').press('Enter')

    // The command waits for the user, and runs once allowed.
    await page.getByTestId('pi-approval').waitFor()
    expect(await page.getByTestId('pi-tool').textContent()).toContain('echo pi-was-here')
    await app.screenshot('pi-agent-approval')
    await page.getByTestId('pi-allow').click()

    await page.getByText('The command printed').waitFor()
    expect(await page.getByTestId('pi-tool').textContent()).toContain('allowed')
    await page.getByTestId('pi-tool').getByRole('button').click()
    expect(await page.getByTestId('pi-tool').textContent()).toContain('pi-was-here')
    expect(model.requests.length).toBe(2)
    await app.screenshot('pi-agent-chat')

    // Closed and opened again, the chat is as it was.
    await page.getByTestId('close-view').click()
    await page.getByTestId('open-agent-chat').click()
    await page.getByText('The command printed').waitFor()
  })

  test('sends files and images with a message', async () => {
    const model = await standInPiModel()
    cleanups.push(model.close)
    const agentDir = await piSetup(model.url)
    cleanups.push(() => fs.rm(agentDir, { recursive: true, force: true }))
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    // A 2×2 red PNG, and a note, outside the checkout.
    const outside = await fs.mkdtemp(path.join(agentDir, 'files-'))
    const png = path.join(outside, 'red.png')
    const note = path.join(outside, 'note.txt')
    await fs.writeFile(png, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg==', 'base64'))
    await fs.writeFile(note, 'the note says hello\n')

    app = await launchApp({ openPath: fixture.dir, env: { PI_CODING_AGENT_DIR: agentDir } })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByRole('radio', { name: 'Agents' }).click()
    await page.getByTestId('open-agent-chat').click()
    await expect.poll(() => page.getByTestId('pi-model').inputValue()).toBe('standin/stand-in')

    await page.getByTestId('pi-file-input').setInputFiles([note, png])
    await page.getByTestId('pi-attachments').getByText('red.png').waitFor()
    expect(await page.getByTestId('pi-attachments').textContent()).toContain('note.txt')
    // One taken off is not sent.
    await page.getByTestId('pi-file-input').setInputFiles([path.join(fixture.dir, 'README.md')])
    await page.getByRole('button', { name: 'Take off README.md' }).click()
    await page.getByTestId('pi-input').fill('What is in these?')
    await app.screenshot('pi-agent-attachments')
    await page.getByTestId('pi-input').press('Enter')

    // The message shows what went with it, and the model was given the note's text and the image.
    await page.getByTestId('pi-user').locator('img[alt="red.png"]').waitFor()
    expect(await page.getByTestId('pi-user').textContent()).toContain('note.txt')
    expect(await page.getByTestId('pi-attachments').count()).toBe(0)
    await page.getByTestId('pi-approval').waitFor()
    const sent = JSON.stringify(model.requests[0])
    expect(sent).toContain('the note says hello')
    expect(sent).toContain('data:image/png;base64,')
    expect(sent).not.toContain('# demo')
    await app.screenshot('pi-agent-attachments-sent')
    await page.getByTestId('pi-deny').click()
  })

  test('will not send images to a model that cannot take them', async () => {
    const model = await standInPiModel()
    cleanups.push(model.close)
    const agentDir = await piSetup(model.url, false)
    cleanups.push(() => fs.rm(agentDir, { recursive: true, force: true }))
    const fixture = await createFixture(async (f) => {
      await f.write('shot.png', '')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    app = await launchApp({ openPath: fixture.dir, env: { PI_CODING_AGENT_DIR: agentDir } })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByRole('radio', { name: 'Agents' }).click()
    await page.getByTestId('open-agent-chat').click()
    await expect.poll(() => page.getByTestId('pi-model').inputValue()).toBe('standin/stand-in')

    await page.getByTestId('pi-file-input').setInputFiles([path.join(fixture.dir, 'shot.png')])
    await page.getByTestId('pi-no-images').waitFor()
    expect(await page.getByTestId('pi-send').isDisabled()).toBe(true)
    await page.getByRole('button', { name: 'Take off shot.png' }).click()
    expect(await page.getByTestId('pi-no-images').count()).toBe(0)
  })

  test('attaches what is pasted: copied files, or an image alone', async () => {
    const model = await standInPiModel()
    cleanups.push(model.close)
    const agentDir = await piSetup(model.url)
    cleanups.push(() => fs.rm(agentDir, { recursive: true, force: true }))
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    app = await launchApp({ openPath: fixture.dir, env: { PI_CODING_AGENT_DIR: agentDir } })
    const { page, electron } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByRole('radio', { name: 'Agents' }).click()
    await page.getByTestId('open-agent-chat').click()
    await expect.poll(() => page.getByTestId('pi-model').inputValue()).toBe('standin/stand-in')

    // The test stands in for the clipboard, so as not to touch the real one.
    const holding = (formats: Record<string, string>) =>
      electron.evaluate(({ clipboard, ClipboardItem }, formats) => {
        clipboard.read = async () => [new ClipboardItem(formats)]
      }, formats)
    // A copied file or image reaches the page as a file; a cell copied from a spreadsheet, as an image and its text.
    const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg=='
    const paste = (text = '') =>
      page.getByTestId('pi-input').evaluate(
        (textarea, { text, png }) => {
          textarea.focus()
          const data = new DataTransfer()
          data.items.add(new File([Uint8Array.from(atob(png), (c) => c.charCodeAt(0))], 'image.png', { type: 'image/png' }))
          if (text) data.setData('text/plain', text)
          textarea.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
        },
        { text, png: PNG },
      )

    // A file copied in the file manager is attached as that file.
    await holding({ 'text/uri-list': `file://${path.join(fixture.dir, 'README.md')}` })
    await paste()
    await page.getByTestId('pi-attachments').getByText('README.md').waitFor()

    // An image alone, a screenshot say, is attached as an image.
    await holding({ 'image/png': 'clipboard-image' })
    await paste()
    await page.getByTestId('pi-attachments').getByText('Pasted image 1.png').waitFor()

    // An image that comes with text is only another form of the text.
    await paste('a spreadsheet cell')
    await expect.poll(() => page.getByTestId('pi-input').inputValue()).toBe('a spreadsheet cell')
    expect(await page.getByTestId('pi-attachments').locator('.og-pi__chip').count()).toBe(2)
    await app.screenshot('pi-agent-pasted')

    await page.getByTestId('pi-input').press('Enter')
    await page.getByTestId('pi-approval').waitFor()
    const sent = JSON.stringify(model.requests[0])
    expect(sent).toContain('# demo')
    expect(sent).toContain('Pasted image 1.png')
    expect(sent).toContain('data:image/png;base64,')
    await page.getByTestId('pi-deny').click()
  })
})

