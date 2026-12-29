import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures } from './fixture'
import { configureAi, ensureSectionOpen, launchApp, readStubbedClipboard, releaseDataFolder, standInAgentModel, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const cleanups: (() => Promise<void>)[] = []

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, 'ascii')
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0)
  return Buffer.concat([len, typeBytes, data, crc])
}

function makePng(width: number, height: number, rgba: readonly [number, number, number, number] = [77, 136, 235, 255]): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const rowSize = 1 + width * 4
  const raw = Buffer.alloc(rowSize * height)
  for (let y = 0; y < height; y++) {
    const rowStart = y * rowSize
    raw[rowStart] = 0
    for (let x = 0; x < width; x++) {
      const px = rowStart + 1 + x * 4
      raw[px] = rgba[0]
      raw[px + 1] = rgba[1]
      raw[px + 2] = rgba[2]
      raw[px + 3] = rgba[3]
    }
  }
  return Buffer.concat([signature, pngChunk('IHDR', ihdr), pngChunk('IDAT', zlib.deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))])
}

afterEach(async () => {
  await app?.close()
  app = null
  for (const cleanup of cleanups.splice(0)) await cleanup()
  await cleanupFixtures()
})

describe('agent chat', () => {
  test('ignores external harness directories and prompts the user to configure AI in Preferences', async () => {
    const externalDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-external-ignored-'))
    cleanups.push(() => fs.rm(externalDir, { recursive: true, force: true }))
    await fs.writeFile(
      path.join(externalDir, 'models.json'),
      JSON.stringify({ providers: { external: { baseUrl: 'http://127.0.0.1:1/v1', api: 'openai-completions', apiKey: 'k', models: [{ id: 'ext-model' }] } } }),
    )
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    app = await launchApp({ openPath: fixture.dir, env: { PI_CODING_AGENT_DIR: externalDir } })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('toolbar-chat').click()
    await page.getByTestId('agent-chat').waitFor()

    await page.getByText('No AI model configured').waitFor()
    expect(await page.getByTestId('chat-model').inputValue()).toBe('')
    expect(await page.getByTestId('chat-input').isDisabled()).toBe(true)

    await page.getByTestId('chat-configure-ai').click()
    await page.getByTestId('preferences-ai').waitFor()
  })

  test('runs a command once allowed, and says what came of it', async () => {
    const model = await standInAgentModel()
    cleanups.push(model.close)
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, model.url, 'stand-in', 'openai', 'stand-in-key')
    await page.getByRole('radio', { name: 'Agents' }).click()
    await page.getByTestId('agents-view').waitFor()
    await app.screenshot('agent-chat-agents-panel')
    await page.getByTestId('open-agent-chat').click()

    await expect.poll(() => page.getByTestId('chat-model').inputValue()).toBe('standin/stand-in')
    await page.getByTestId('chat-input').fill('What does echo print?')
    await page.getByTestId('chat-input').press('Enter')

    // The command waits for the user, and runs once allowed.
    await page.getByTestId('chat-approval').waitFor()
    expect(await page.getByTestId('chat-tool').textContent()).toContain('echo agent-was-here')
    await app.screenshot('agent-chat-approval')
    await page.getByTestId('chat-allow').click()

    await page.getByText('The command printed').waitFor()
    expect(await page.getByTestId('chat-tool').textContent()).toContain('allowed')
    await page.getByTestId('chat-tool').getByRole('button').click()
    expect(await page.getByTestId('chat-tool').textContent()).toContain('agent-was-here')
    expect(model.requests.length).toBe(2)
    await app.screenshot('agent-chat')

    // Closed and opened again, the chat is as it was.
    await page.getByTestId('chat-close').click()
    await page.getByTestId('chat-panel').waitFor({ state: 'detached' })
    await page.getByTestId('toolbar-chat').click()
    await page.getByText('The command printed').waitFor()
  })

  test('toggles from the top-right button, sits beside the commit panel, and resizes', async () => {
    const model = await standInAgentModel()
    cleanups.push(model.close)
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First commit', '2026-11-01T10:00:00Z')
    })
    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, model.url, 'stand-in', 'openai', 'stand-in-key')

    const toggle = page.getByTestId('toolbar-chat')
    const chat = page.getByTestId('chat-panel')
    expect(await toggle.getAttribute('aria-pressed')).toBe('false')
    expect(await chat.count()).toBe(0)

    // Clicking the toolbar Chat button opens the second right panel without replacing the commit graph.
    await toggle.click()
    await chat.waitFor()
    await expect.poll(() => page.getByTestId('chat-model').inputValue()).toBe('standin/stand-in')
    expect(await toggle.getAttribute('aria-pressed')).toBe('true')
    expect(await page.getByTestId('commit-graph').isVisible()).toBe(true)

    // Selecting a commit opens its panel next to the chat panel: two right panels side by side.
    await page.getByTestId('graph-row').filter({ hasText: 'First commit' }).click()
    const details = page.getByTestId('commit-details')
    await details.waitFor()
    expect(await chat.isVisible()).toBe(true)
    const detailsBox = await details.boundingBox()
    const chatBox = await chat.boundingBox()
    expect(detailsBox).not.toBeNull()
    expect(chatBox).not.toBeNull()
    expect(detailsBox!.x + detailsBox!.width).toBeLessThanOrEqual(chatBox!.x + 2)
    await app.screenshot('agent-chat-two-right-panels')

    // Dragging the chat resizer widens the chat panel.
    const resizer = page.getByTestId('chat-resizer')
    const handle = await resizer.boundingBox()
    expect(handle).not.toBeNull()
    const startX = handle!.x + handle!.width / 2
    const startY = handle!.y + handle!.height / 2
    await page.mouse.move(startX, startY)
    await page.mouse.down()
    await page.mouse.move(startX - 100, startY, { steps: 5 })
    await page.mouse.up()

    const resizedBox = await chat.boundingBox()
    expect(resizedBox).not.toBeNull()
    expect(resizedBox!.width).toBeGreaterThan(chatBox!.width + 60)

    // Clicking the toolbar Chat button again closes the chat panel while keeping the commit panel open.
    await toggle.click()
    await chat.waitFor({ state: 'detached' })
    expect(await toggle.getAttribute('aria-pressed')).toBe('false')
    expect(await details.isVisible()).toBe(true)
  })

  test('auto-focuses the prompt input whenever agent chat is opened', async () => {
    const model = await standInAgentModel()
    cleanups.push(model.close)
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First commit', '2026-11-01T10:00:00Z')
    })
    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, model.url, 'stand-in', 'openai', 'stand-in-key')

    const activeTestId = () => page.evaluate(() => document.activeElement?.getAttribute('data-testid'))

    // Opening from the toolbar button focuses the prompt textarea once ready.
    await page.getByTestId('toolbar-chat').click()
    await page.getByTestId('agent-chat').waitFor()
    await expect.poll(activeTestId).toBe('chat-input')

    // User can type straight into the prompt box without clicking it first.
    await page.keyboard.type('Hello from auto-focus')
    expect(await page.getByTestId('chat-input').inputValue()).toBe('Hello from auto-focus')

    // Closing and reopening via the toolbar button focuses the prompt textarea again.
    await page.getByTestId('chat-close').click()
    await page.getByTestId('chat-panel').waitFor({ state: 'detached' })
    await page.getByTestId('toolbar-chat').click()
    await page.getByTestId('agent-chat').waitFor()
    await expect.poll(activeTestId).toBe('chat-input')

    // Closing and opening from the Agents panel also focuses the prompt textarea.
    await page.getByTestId('chat-close').click()
    await page.getByTestId('chat-panel').waitFor({ state: 'detached' })
    await page.getByRole('radio', { name: 'Agents' }).click()
    await page.getByTestId('agents-view').waitFor()
    await page.getByTestId('open-agent-chat').click()
    await page.getByTestId('agent-chat').waitFor()
    await expect.poll(activeTestId).toBe('chat-input')
  })

  test('runs commands without prompting in full access mode', async () => {
    const model = await standInAgentModel()
    cleanups.push(model.close)
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, model.url, 'stand-in', 'openai', 'stand-in-key')
    await page.getByTestId('toolbar-chat').click()
    await expect.poll(() => page.getByTestId('chat-model').inputValue()).toBe('standin/stand-in')

    // Enable Full access before sending: the bash tool runs straight away without an approval prompt.
    await page.getByRole('radio', { name: 'Full access' }).click()
    await page.getByTestId('chat-input').fill('What does echo print?')
    await page.getByTestId('chat-input').press('Enter')

    await page.getByText('The command printed').waitFor()
    expect(await page.getByTestId('chat-approval').count()).toBe(0)
    expect(model.requests.length).toBe(2)
    await app.screenshot('agent-chat-full-access')

    // Switching back to Ask prompts again, and switching to Full access approves the waiting call immediately.
    await page.getByRole('radio', { name: 'Ask' }).click()
    await page.getByTestId('chat-new').click()
    await page.getByTestId('chat-input').fill('Run echo again')
    await page.getByTestId('chat-input').press('Enter')
    await page.getByTestId('chat-approval').waitFor()

    await page.getByRole('radio', { name: 'Full access' }).click()
    await page.getByText('The command printed').waitFor()
    expect(await page.getByTestId('chat-approval').count()).toBe(0)
  })

  test('sends files and images with a message', async () => {
    const model = await standInAgentModel()
    cleanups.push(model.close)
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    // A 2×2 red PNG, and a note, outside the checkout.
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-chat-files-'))
    cleanups.push(() => fs.rm(outside, { recursive: true, force: true }))
    const png = path.join(outside, 'red.png')
    const note = path.join(outside, 'note.txt')
    await fs.writeFile(png, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg==', 'base64'))
    await fs.writeFile(note, 'the note says hello\n')

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, model.url, 'stand-in', 'openai', 'stand-in-key', { images: true })
    await page.getByRole('radio', { name: 'Agents' }).click()
    await page.getByTestId('open-agent-chat').click()
    await expect.poll(() => page.getByTestId('chat-model').inputValue()).toBe('standin/stand-in')

    await page.getByTestId('chat-file-input').setInputFiles([note, png])
    await page.getByTestId('chat-attachments').getByText('red.png').waitFor()
    expect(await page.getByTestId('chat-attachments').textContent()).toContain('note.txt')
    // One taken off is not sent.
    await page.getByTestId('chat-file-input').setInputFiles([path.join(fixture.dir, 'README.md')])
    await page.getByRole('button', { name: 'Take off README.md' }).click()
    await page.getByTestId('chat-input').fill('What is in these?')
    await app.screenshot('agent-chat-attachments')
    await page.getByTestId('chat-input').press('Enter')

    // The message shows what went with it, and the model was given the note's text and the image.
    await page.getByTestId('chat-user').locator('img[alt="red.png"]').waitFor()
    expect(await page.getByTestId('chat-user').textContent()).toContain('note.txt')
    expect(await page.getByTestId('chat-attachments').count()).toBe(0)
    await page.getByTestId('chat-approval').waitFor()
    const sent = JSON.stringify(model.requests[0])
    expect(sent).toContain('the note says hello')
    expect(sent).toContain('data:image/png;base64,')
    expect(sent).not.toContain('# demo')
    await app.screenshot('agent-chat-attachments-sent')
    await page.getByTestId('chat-deny').click()
  })

  test('will not send images to a model that cannot take them', async () => {
    const model = await standInAgentModel()
    cleanups.push(model.close)
    const fixture = await createFixture(async (f) => {
      await f.write('shot.png', '')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, model.url, 'stand-in', 'openai', 'stand-in-key', { images: false })
    await page.getByRole('radio', { name: 'Agents' }).click()
    await page.getByTestId('open-agent-chat').click()
    await expect.poll(() => page.getByTestId('chat-model').inputValue()).toBe('standin/stand-in')

    await page.getByTestId('chat-file-input').setInputFiles([path.join(fixture.dir, 'shot.png')])
    await page.getByTestId('chat-no-images').waitFor()
    expect(await page.getByTestId('chat-send').isDisabled()).toBe(true)
    await page.getByRole('button', { name: 'Take off shot.png' }).click()
    expect(await page.getByTestId('chat-no-images').count()).toBe(0)
  })

  test('attaches what is pasted: copied files, or an image alone', async () => {
    const model = await standInAgentModel()
    cleanups.push(model.close)
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    app = await launchApp({ openPath: fixture.dir })
    const { page, electron } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, model.url, 'stand-in', 'openai', 'stand-in-key', { images: true })
    await page.getByRole('radio', { name: 'Agents' }).click()
    await page.getByTestId('open-agent-chat').click()
    await expect.poll(() => page.getByTestId('chat-model').inputValue()).toBe('standin/stand-in')

    // The test stands in for the clipboard, so as not to touch the real one.
    const holding = (formats: Record<string, string>) =>
      electron.evaluate(({ clipboard, ClipboardItem }, formats) => {
        clipboard.read = async () => [new ClipboardItem(formats)]
      }, formats)
    // A copied file or image reaches the page as a file; a cell copied from a spreadsheet, as an image and its text.
    const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg=='
    const paste = (text = '') =>
      page.getByTestId('chat-input').evaluate(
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
    await page.getByTestId('chat-attachments').getByText('README.md').waitFor()

    // An image alone, a screenshot say, is attached as an image.
    await holding({ 'image/png': 'clipboard-image' })
    await paste()
    await page.getByTestId('chat-attachments').getByText('Pasted image 1.png').waitFor()

    // An image that comes with text is only another form of the text.
    await paste('a spreadsheet cell')
    await expect.poll(() => page.getByTestId('chat-input').inputValue()).toBe('a spreadsheet cell')
    expect(await page.getByTestId('chat-attachments').locator('.og-chat__chip').count()).toBe(2)
    await app.screenshot('agent-chat-pasted')

    await page.getByTestId('chat-input').press('Enter')
    await page.getByTestId('chat-approval').waitFor()
    const sent = JSON.stringify(model.requests[0])
    expect(sent).toContain('# demo')
    expect(sent).toContain('Pasted image 1.png')
    expect(sent).toContain('data:image/png;base64,')
    await page.getByTestId('chat-deny').click()
  })

  test('shows live timers while thinking, running a tool, and waiting between steps', async () => {
    let releaseThinking!: () => void
    const thinkingHold = new Promise<void>((resolve) => {
      releaseThinking = resolve
    })
    let releaseReply!: () => void
    const replyHold = new Promise<void>((resolve) => {
      releaseReply = resolve
    })
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    const gateFile = path.join(fixture.dir, '.tool-gate')
    const command = `while [ ! -f "${gateFile}" ]; do sleep 0.05; done; echo agent-was-here`
    const model = await standInAgentModel({
      thinking: { text: 'Inspecting the checkout before running a command.', hold: thinkingHold },
      command,
      replyHold,
    })
    cleanups.push(model.close)

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, model.url, 'stand-in', 'openai', 'stand-in-key')
    await page.getByTestId('toolbar-chat').click()
    await expect.poll(() => page.getByTestId('chat-model').inputValue()).toBe('standin/stand-in')
    await page.getByRole('radio', { name: 'Full access' }).click()

    await page.getByTestId('chat-input').fill('Check the checkout')
    await page.getByTestId('chat-input').press('Enter')

    // 1. Active thinking shows a live ticking timer and active styling.
    const thinking = page.getByTestId('chat-thinking')
    await thinking.waitFor()
    await expect.poll(() => thinking.getAttribute('class')).toContain('og-chat__thinking--active')
    expect(await thinking.textContent()).toContain('Thinking…')
    const thinkingTimer = page.getByTestId('chat-thinking-timer')
    const firstThinkingSample = (await thinkingTimer.textContent()) ?? ''
    expect(firstThinkingSample).toMatch(/^\d+\.\ds$/)
    await expect.poll(async () => (await thinkingTimer.textContent()) !== firstThinkingSample).toBe(true)
    await app.screenshot('agent-chat-timer-thinking')

    // 2. Releasing thinking moves into tool execution with a live ticking tool timer.
    releaseThinking()
    const tool = page.getByTestId('chat-tool')
    await tool.waitFor()
    await expect.poll(() => tool.getAttribute('class')).toContain('og-chat__tool--active')
    const toolTimer = page.getByTestId('chat-tool-timer')
    const firstToolSample = (await toolTimer.textContent()) ?? ''
    expect(firstToolSample).toMatch(/^\d+\.\ds$/)
    await expect.poll(async () => (await toolTimer.textContent()) !== firstToolSample).toBe(true)
    await app.screenshot('agent-chat-timer-tool')

    // 3. Finishing the tool shows the between-turn Thinking… activity timer while waiting on the model.
    await fs.writeFile(gateFile, 'go')
    const activity = page.getByTestId('chat-activity')
    await activity.waitFor()
    expect(await activity.textContent()).toContain('Thinking…')
    const activityTimer = page.getByTestId('chat-activity-timer')
    const firstActivitySample = (await activityTimer.textContent()) ?? ''
    expect(firstActivitySample).toMatch(/^\d+\.\ds$/)
    await expect.poll(async () => (await activityTimer.textContent()) !== firstActivitySample).toBe(true)
    await app.screenshot('agent-chat-timer-between-turns')

    // 4. Once the agent settles, active indicators disappear and final static durations remain.
    releaseReply()
    await page.getByText('The command printed').waitFor()
    await activity.waitFor({ state: 'detached' })
    expect(await thinking.getAttribute('class')).not.toContain('og-chat__thinking--active')
    expect(await tool.getAttribute('class')).not.toContain('og-chat__tool--active')
    expect(await thinkingTimer.textContent()).toMatch(/^\d+\.\ds$/)
    expect(await toolTimer.textContent()).toMatch(/^\d+\.\ds$/)
    await app.screenshot('agent-chat-timer-settled')
  })

  test('lets the user scroll up while streaming without jumping back to the bottom', async () => {
    let releaseBatch2!: () => void
    const batch2Gate = new Promise<void>((resolve) => {
      releaseBatch2 = resolve
    })
    let releaseBatch3!: () => void
    const batch3Gate = new Promise<void>((resolve) => {
      releaseBatch3 = resolve
    })
    const lines = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `Line ${from + i}: details about the repository state.\n\n`).join('')
    const model = await standInAgentModel({
      streamText: async (emit) => {
        emit(lines(1, 35))
        await batch2Gate
        emit(lines(36, 55))
        await batch3Gate
        emit(lines(56, 70))
      },
    })
    cleanups.push(model.close)
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, model.url, 'stand-in', 'openai', 'stand-in-key')
    await page.getByTestId('toolbar-chat').click()
    await expect.poll(() => page.getByTestId('chat-model').inputValue()).toBe('standin/stand-in')

    await page.getByTestId('chat-input').fill('Write a long reply')
    await page.getByTestId('chat-input').press('Enter')

    const transcript = page.getByTestId('chat-transcript')
    await page.getByText('Line 35:').waitFor()
    // Initially pinned at the bottom of the overflowing transcript.
    const metrics = () =>
      transcript.evaluate((el) => ({
        scrollTop: el.scrollTop,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        distanceFromBottom: el.scrollHeight - el.scrollTop - el.clientHeight,
      }))
    await expect.poll(async () => (await metrics()).scrollHeight > (await metrics()).clientHeight).toBe(true)
    await expect.poll(async () => (await metrics()).distanceFromBottom <= 4).toBe(true)

    // Scroll up with the mouse wheel while still streaming.
    const box = await transcript.boundingBox()
    expect(box).not.toBeNull()
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2)
    await page.mouse.wheel(0, -600)
    await expect.poll(async () => (await metrics()).distanceFromBottom > 100).toBe(true)
    const scrolledUpTop = (await metrics()).scrollTop
    const jumpBtn = page.getByTestId('chat-scroll-bottom')
    await jumpBtn.waitFor()
    await app.screenshot('agent-chat-scrolled-up')

    // Stream another batch of lines: scroll position stays put instead of jumping to the bottom.
    releaseBatch2()
    await page.getByText('Line 55:').waitFor()
    const afterBatch2 = await metrics()
    expect(Math.abs(afterBatch2.scrollTop - scrolledUpTop)).toBeLessThanOrEqual(5)
    expect(afterBatch2.distanceFromBottom).toBeGreaterThan(200)

    // Clicking the jump button returns to the bottom and resumes auto-scrolling.
    await jumpBtn.click()
    await jumpBtn.waitFor({ state: 'detached' })
    await expect.poll(async () => (await metrics()).distanceFromBottom <= 4).toBe(true)

    releaseBatch3()
    await page.getByText('Line 70:').waitFor()
    await expect.poll(async () => (await metrics()).distanceFromBottom <= 4).toBe(true)
  })

  test('keeps context menus and tooltips open when agent chat auto-scrolls during streaming', async () => {
    let releaseBatch2!: () => void
    const batch2Gate = new Promise<void>((resolve) => {
      releaseBatch2 = resolve
    })
    let releaseBatch3!: () => void
    const batch3Gate = new Promise<void>((resolve) => {
      releaseBatch3 = resolve
    })
    let releaseBatch4!: () => void
    const batch4Gate = new Promise<void>((resolve) => {
      releaseBatch4 = resolve
    })
    let releaseBatch5!: () => void
    const batch5Gate = new Promise<void>((resolve) => {
      releaseBatch5 = resolve
    })
    cleanups.push(async () => {
      releaseBatch2()
      releaseBatch3()
      releaseBatch4()
      releaseBatch5()
    })

    const lines = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, i) => `Line ${from + i}: streaming update details.\n\n`).join('')
    const model = await standInAgentModel({
      streamText: async (emit) => {
        emit(lines(1, 35))
        await batch2Gate
        emit(lines(36, 45))
        await batch3Gate
        emit(lines(46, 55))
        await batch4Gate
        emit(lines(56, 65))
        await batch5Gate
        emit(lines(66, 70))
      },
    })
    cleanups.push(model.close)

    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })

    app = await launchApp({ openPath: fixture.dir, mockClipboard: true })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()

    await page.evaluate(() => {
      const holder = window as unknown as { copied?: string }
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText: async (text: string) => void (holder.copied = text), readText: async () => '' },
        configurable: true,
      })
    })
    const copied = () => page.evaluate(() => (window as unknown as { copied?: string }).copied)

    await configureAi(page, model.url, 'stand-in', 'openai', 'stand-in-key')
    await page.getByTestId('toolbar-chat').click()
    await expect.poll(() => page.getByTestId('chat-model').inputValue()).toBe('standin/stand-in')

    await page.getByTestId('chat-input').fill('Stream updates while I use menus')
    await page.getByTestId('chat-input').press('Enter')

    const transcript = page.getByTestId('chat-transcript')
    await page.getByText('Line 35:').waitFor()
    const metrics = () =>
      transcript.evaluate((el) => ({
        scrollTop: el.scrollTop,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        distanceFromBottom: el.scrollHeight - el.scrollTop - el.clientHeight,
      }))
    await expect.poll(async () => (await metrics()).scrollHeight > (await metrics()).clientHeight).toBe(true)
    await expect.poll(async () => (await metrics()).distanceFromBottom <= 4).toBe(true)

    // 1. A branch context menu outside the chat stays open while chat auto-scrolls on a new streamed batch.
    const branchLabel = page.locator('[data-ref-kind="local"][data-ref-name="main"]').first()
    await branchLabel.waitFor()
    await branchLabel.click({ button: 'right' })
    const menu = page.getByRole('menu')
    await menu.waitFor()

    const beforeBatch2Top = (await metrics()).scrollTop
    releaseBatch2()
    await page.getByText('Line 45:').waitFor()
    await expect.poll(async () => (await metrics()).scrollTop).toBeGreaterThan(beforeBatch2Top)
    expect(await menu.count()).toBe(1)

    await menu.getByRole('menuitem', { name: 'Copy branch name', exact: true }).click()
    await expect.poll(() => menu.count()).toBe(0)
    await expect.poll(() => readStubbedClipboard(page)).toBe('main')

    // 2. A context menu opened inside the streaming chat transcript itself stays open across auto-scroll.
    const line45 = page.getByText('Line 45:')
    await line45.click({ button: 'right' })
    await menu.waitFor()
    await expect.poll(async () => (await metrics()).distanceFromBottom <= 4).toBe(true)

    const beforeBatch3Top = (await metrics()).scrollTop
    releaseBatch3()
    await page.getByText('Line 55:').waitFor()
    await expect.poll(async () => (await metrics()).scrollTop).toBeGreaterThan(beforeBatch3Top)
    expect(await menu.count()).toBe(1)

    await menu.getByRole('menuitem', { name: 'Copy message', exact: true }).click()
    await expect.poll(() => menu.count()).toBe(0)
    expect(await copied()).toContain('Line 45:')

    // 3. A hover tooltip outside the transcript stays open across streamed auto-scroll updates.
    const closeBtn = page.getByTestId('chat-close')
    await closeBtn.hover()
    const tooltip = page.locator('.og-tooltip')
    await tooltip.waitFor({ state: 'visible' })
    await expect.poll(() => tooltip.innerText()).toBe('Close chat')

    const beforeBatch4Top = (await metrics()).scrollTop
    releaseBatch4()
    await page.getByText('Line 65:').waitFor()
    await expect.poll(async () => (await metrics()).scrollTop).toBeGreaterThan(beforeBatch4Top)
    expect(await tooltip.isVisible()).toBe(true)

    // 4. User-initiated mouse wheel scrolling over the transcript still closes its context menu.
    await page.getByText('Line 65:').click({ button: 'right' })
    await menu.waitFor()
    const box = await transcript.boundingBox()
    expect(box).not.toBeNull()
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2)
    await page.mouse.wheel(0, -200)
    await expect.poll(() => menu.count()).toBe(0)

    releaseBatch5()
    await page.getByText('Line 70:').waitFor()
  })

  test('attaches commits, branches, and worktrees via context menu as colored labels and sends them as context', async () => {
    const model = await standInAgentModel()
    cleanups.push(model.close)

    const wtParent = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-chat-wt-'))
    cleanups.push(() => fs.rm(wtParent, { recursive: true, force: true }))
    const wtDir = path.join(wtParent, 'wt-feature')

    const fixture = await createFixture(async (f) => {
      await f.write('app.ts', 'export const base = true\n')
      f.commit('Initial base', '2026-11-01T09:00:00Z')
      f.git(['checkout', '-b', 'feature/login'])
      await f.write('login.ts', 'export const login = () => "ok"\n')
      f.commit('Add login flow', '2026-11-01T10:00:00Z')
      f.git(['checkout', 'main'])
      await f.write('readme.md', '# opengit\n')
      f.commit('Add readme', '2026-11-01T11:00:00Z')
      f.git(['worktree', 'add', '-b', 'wt-branch', wtDir, 'main'])
    })
    await fs.writeFile(path.join(wtDir, 'wip.txt'), 'worktree draft change\n')

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()
    await configureAi(page, model.url, 'stand-in', 'openai', 'stand-in-key')

    // User-initiated only: opening chat and selecting a commit attaches nothing automatically.
    await page.getByTestId('graph-row').filter({ hasText: 'Add readme' }).click()
    await page.getByTestId('toolbar-chat').click()
    await page.getByTestId('agent-chat').waitFor()
    await expect.poll(() => page.getByTestId('chat-model').inputValue()).toBe('standin/stand-in')
    expect(await page.getByTestId('chat-attachments').count()).toBe(0)
    expect(await page.getByTestId('chat-context').count()).toBe(0)

    // Close chat first to verify "Add to chat" re-opens it automatically.
    await page.getByTestId('chat-close').click()
    await page.getByTestId('chat-panel').waitFor({ state: 'detached' })

    // 1. Right-click a commit -> "Add to chat" opens chat with a colored commit label in the pinned context section.
    const commitRow = page.getByTestId('graph-row').filter({ hasText: 'Add login flow' })
    await commitRow.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Add to chat', exact: true }).click()
    await page.getByTestId('chat-panel').waitFor()
    const pending = page.getByTestId('chat-context')
    await pending.locator('[data-context-kind="commit"]').waitFor()
    expect(await pending.locator('[data-context-kind="commit"]').textContent()).toContain('Add login flow')

    // The pinned context section sits directly above the composer input box.
    const contextBox = await pending.boundingBox()
    const composerBox = await page.getByTestId('chat-composer').boundingBox()
    expect(contextBox).not.toBeNull()
    expect(composerBox).not.toBeNull()
    expect(contextBox!.y + contextBox!.height).toBeLessThanOrEqual(composerBox!.y + 2)

    // 2. Right-click a branch -> "Add to chat" adds a colored branch label (deduplicated if added twice).
    const branchRow = page.locator('[data-branch="feature/login"]')
    await branchRow.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Add to chat', exact: true }).click()
    await pending.locator('[data-context-kind="branch"]').waitFor()
    expect(await pending.locator('[data-context-kind="branch"]').textContent()).toContain('feature/login')
    await branchRow.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Add to chat', exact: true }).click()
    expect(await pending.locator('[data-context-kind="branch"]').count()).toBe(1)

    // 3. Right-click a worktree in the left panel -> "Add to chat" adds a colored worktree label.
    await ensureSectionOpen(page, 'worktrees')
    const wtRow = page.locator('[data-section="worktrees"] [data-worktree]').filter({ hasText: 'wt-feature' })
    await wtRow.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Add to chat', exact: true }).click()
    await pending.locator('[data-context-kind="worktree"]').waitFor()
    expect(await pending.locator('[data-context-kind="worktree"]').textContent()).toContain('wt-feature')

    // Commit, branch, and worktree labels each have distinct colors.
    const colors = await pending.evaluate((el) => {
      const bg = (kind: string) => {
        const chip = el.querySelector(`[data-context-kind="${kind}"]`)
        return chip ? getComputedStyle(chip).backgroundColor : ''
      }
      return { commit: bg('commit'), branch: bg('branch'), worktree: bg('worktree') }
    })
    expect(colors.commit).not.toBe('')
    expect(colors.commit).not.toBe(colors.branch)
    expect(colors.branch).not.toBe(colors.worktree)
    expect(colors.commit).not.toBe(colors.worktree)
    await app.screenshot('agent-chat-git-context')

    // Also verify Agents panel worktree cards expose "Add to chat" and removing a chip works.
    await page.getByRole('radio', { name: 'Agents' }).click()
    await page.getByTestId('agents-view').waitFor()
    const mainCard = page.getByTestId('agent-card').filter({ has: page.getByLabel('Main checkout') })
    await mainCard.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Add to chat', exact: true }).click()
    expect(await pending.locator('[data-context-kind="worktree"]').count()).toBe(2)
    // Remove the main worktree chip we just added.
    const mainWorktreeChip = pending.locator('[data-context-kind="worktree"]').nth(1)
    await mainWorktreeChip.locator('button').click()
    expect(await pending.locator('[data-context-kind="worktree"]').count()).toBe(1)

    // 4. Send a message: all 3 attached git items are sent with the message and disappear from the Attachments bar.
    await page.getByTestId('chat-input').fill('Compare these changes')
    await page.getByTestId('chat-input').press('Enter')

    await page.getByTestId('chat-user').locator('[data-context-kind="commit"]').waitFor()
    expect(await page.getByTestId('chat-user').locator('[data-context-kind="branch"]').count()).toBe(1)
    expect(await page.getByTestId('chat-user').locator('[data-context-kind="worktree"]').count()).toBe(1)
    expect(await page.getByTestId('chat-attachments').count()).toBe(0)
    await expect.poll(() => page.getByTestId('chat-context').count()).toBe(0)
    expect(await page.getByTestId('chat-send').isDisabled()).toBe(true)

    await page.getByTestId('chat-approval').waitFor()
    const sent = JSON.stringify(model.requests[0])
    expect(sent).toContain('<git-context kind=\\"commit\\"')
    expect(sent).toContain('export const login = () => \\"ok\\"')
    expect(sent).toContain('<git-context kind=\\"branch\\" name=\\"feature/login\\"')
    expect(sent).toContain('<git-context kind=\\"worktree\\" name=\\"wt-feature\\"')
    expect(sent).toContain('wip.txt')
    await app.screenshot('agent-chat-git-context-sent')
    await page.getByTestId('chat-deny').click()
  })

  test('treats pinned context as one-shot attachments that disappear after sending and do not re-send', async () => {
    let replyCount = 0
    const lines = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, i) => `${prefix} line ${i + 1}: details about the repository state.\n\n`).join('')
    const model = await standInAgentModel({
      streamText: async (emit) => {
        replyCount += 1
        emit(lines(`Reply ${replyCount}`, replyCount === 1 ? 45 : 4))
      },
    })
    cleanups.push(model.close)

    const fixture = await createFixture(async (f) => {
      await f.write('app.ts', 'export const base = true\n')
      f.commit('Initial base', '2026-11-01T09:00:00Z')
      f.git(['checkout', '-b', 'feature/login'])
      await f.write('login.ts', 'export const login = () => "ok"\n')
      f.commit('Add login flow', '2026-11-01T10:00:00Z')
      f.git(['checkout', 'main'])
      await f.write('readme.md', '# opengit\n')
      f.commit('Add readme', '2026-11-01T11:00:00Z')
    })

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()
    await configureAi(page, model.url, 'stand-in', 'openai', 'stand-in-key')

    // Pin a commit and a branch to chat attachments.
    await page.getByTestId('graph-row').filter({ hasText: 'Add login flow' }).click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Add to chat', exact: true }).click()
    await page.locator('[data-branch="feature/login"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Add to chat', exact: true }).click()

    const contextSection = page.getByTestId('chat-context')
    await contextSection.locator('[data-context-kind="commit"]').waitFor()
    await contextSection.locator('[data-context-kind="branch"]').waitFor()
    expect(await contextSection.locator('.og-chat__context-label').textContent()).toContain('Attachments')
    expect(await contextSection.locator('.og-chat__context-count').textContent()).toBe('2')

    const beforeTranscriptBox = await page.getByTestId('chat-transcript').boundingBox()
    const beforeContextBox = await contextSection.boundingBox()
    const beforeComposerBox = await page.getByTestId('chat-composer').boundingBox()
    expect(beforeTranscriptBox).not.toBeNull()
    expect(beforeContextBox).not.toBeNull()
    expect(beforeComposerBox).not.toBeNull()
    expect(beforeContextBox!.y).toBeGreaterThanOrEqual(beforeTranscriptBox!.y + beforeTranscriptBox!.height - 2)
    expect(beforeContextBox!.y + beforeContextBox!.height).toBeLessThanOrEqual(beforeComposerBox!.y + 2)

    // Send first message: bar empties and hides, while the user message displays the delivered chips.
    await page.getByTestId('chat-input').fill('Summarize these changes')
    await page.getByTestId('chat-input').press('Enter')
    await expect.poll(() => page.getByTestId('chat-context').count()).toBe(0)
    await page.getByText('Reply 1 line 45:').waitFor()
    await page.getByTestId('chat-stop').waitFor({ state: 'detached' })

    const transcriptBox = await page.getByTestId('chat-transcript').boundingBox()
    const firstUserBox = await page.getByTestId('chat-user').first().boundingBox()
    expect(transcriptBox).not.toBeNull()
    expect(firstUserBox).not.toBeNull()
    expect(firstUserBox!.y + firstUserBox!.height).toBeLessThanOrEqual(transcriptBox!.y + 2)
    expect(await page.getByTestId('chat-user').first().locator('[data-testid="chat-context-chip"]').count()).toBe(2)
    expect(await page.getByTestId('chat-context').count()).toBe(0)

    // Sending a follow-up message does not repeat already-delivered context blocks or user chips.
    await page.getByTestId('chat-input').fill('Follow up question')
    await page.getByTestId('chat-input').press('Enter')
    await page.getByText('Reply 2 line 4:').waitFor()
    await page.getByTestId('chat-stop').waitFor({ state: 'detached' })
    expect(await page.getByTestId('chat-user').nth(1).locator('[data-testid="chat-context-chip"]').count()).toBe(0)
    const req2 = model.requests[1] as { messages?: Array<{ role: string; content?: unknown }> }
    const req2LastUser = req2.messages?.filter((m) => m.role === 'user').at(-1)
    expect(JSON.stringify(req2LastUser)).not.toContain('<git-context')

    // Closing and reopening chat keeps delivered items hidden and still avoids re-sending them.
    await page.getByTestId('chat-close').click()
    await page.getByTestId('chat-panel').waitFor({ state: 'detached' })
    await page.getByTestId('toolbar-chat').click()
    await page.getByText('Reply 2 line 4:').waitFor()
    expect(await page.getByTestId('chat-context').count()).toBe(0)

    await page.getByTestId('chat-input').fill('After reopen')
    await page.getByTestId('chat-input').press('Enter')
    await page.getByText('Reply 3 line 4:').waitFor()
    await page.getByTestId('chat-stop').waitFor({ state: 'detached' })
    const req3 = model.requests[2] as { messages?: Array<{ role: string; content?: unknown }> }
    const req3LastUser = req3.messages?.filter((m) => m.role === 'user').at(-1)
    expect(JSON.stringify(req3LastUser)).not.toContain('<git-context')

    // Pinning 2 new items shows the Attachments bar with count 2 and Clear; individual removal, Clear, and New chat act on undelivered items only.
    await page.getByTestId('graph-row').filter({ hasText: 'Add readme' }).click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Add to chat', exact: true }).click()
    await page.locator('[data-branch="main"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Add to chat', exact: true }).click()
    await contextSection.waitFor()
    expect(await contextSection.locator('.og-chat__context-count').textContent()).toBe('2')
    expect(await contextSection.locator('[data-testid="chat-context-chip"]').count()).toBe(2)

    await contextSection.locator('[data-context-kind="commit"] button').click()
    expect(await contextSection.locator('[data-testid="chat-context-chip"]').count()).toBe(1)
    expect(await contextSection.locator('.og-chat__context-count').textContent()).toBe('1')
    expect(await page.getByTestId('chat-context-clear').count()).toBe(0)

    await page.getByTestId('graph-row').filter({ hasText: 'Add readme' }).click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Add to chat', exact: true }).click()
    expect(await contextSection.locator('[data-testid="chat-context-chip"]').count()).toBe(2)
    await page.getByTestId('chat-context-clear').click()
    expect(await page.getByTestId('chat-context').count()).toBe(0)

    await page.locator('[data-branch="main"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Add to chat', exact: true }).click()
    expect(await contextSection.locator('[data-testid="chat-context-chip"]').count()).toBe(1)
    await page.getByTestId('chat-new').click()
    expect(await page.getByTestId('chat-context').count()).toBe(0)
  })

  test('auto-grows the chat input up to a maximum height before scrolling and shrinks when cleared', async () => {
    const model = await standInAgentModel()
    cleanups.push(model.close)
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, model.url, 'stand-in', 'openai', 'stand-in-key')
    await page.getByTestId('toolbar-chat').click()
    await expect.poll(() => page.getByTestId('chat-model').inputValue()).toBe('standin/stand-in')

    const chatInput = page.getByTestId('chat-input')
    const measure = () =>
      chatInput.evaluate((el) => {
        const style = getComputedStyle(el)
        return {
          height: el.getBoundingClientRect().height,
          clientHeight: el.clientHeight,
          scrollHeight: el.scrollHeight,
          overflowY: style.overflowY,
          maxHeight: parseFloat(style.maxHeight),
        }
      })

    const initial = await measure()
    expect(initial.overflowY).toBe('hidden')

    // Adding several lines grows the box without enabling a scrollbar yet.
    await chatInput.fill('Line 1\nLine 2\nLine 3\nLine 4\nLine 5')
    const medium = await measure()
    expect(medium.height).toBeGreaterThan(initial.height + 20)
    expect(medium.height).toBeLessThan(200)
    expect(medium.overflowY).toBe('hidden')

    // Adding many lines caps at max-height and switches to vertical scrolling.
    const twentyLines = Array.from({ length: 20 }, (_, i) => `Line ${i + 1}`).join('\n')
    await chatInput.fill(twentyLines)
    const capped = await measure()
    expect(capped.height).toBeGreaterThanOrEqual(150)
    expect(capped.height).toBeLessThanOrEqual(202)
    expect(capped.overflowY).toBe('auto')
    expect(capped.scrollHeight).toBeGreaterThan(capped.clientHeight)

    // Clearing the input shrinks it back down to its initial height.
    await chatInput.fill('')
    const afterClear = await measure()
    expect(Math.abs(afterClear.height - initial.height)).toBeLessThanOrEqual(2)
    expect(afterClear.overflowY).toBe('hidden')

    // Sending also clears and shrinks the input back down, and returns to initial height once settled.
    await chatInput.fill(twentyLines)
    expect((await measure()).overflowY).toBe('auto')
    await chatInput.press('Enter')
    await page.getByTestId('chat-approval').waitFor()
    const whileBusy = await measure()
    expect(whileBusy.height).toBeLessThanOrEqual(initial.height + 2)
    expect(whileBusy.overflowY).toBe('hidden')
    await page.getByTestId('chat-deny').click()
    await page.getByTestId('chat-stop').waitFor({ state: 'detached' })
    const afterSettled = await measure()
    expect(Math.abs(afterSettled.height - initial.height)).toBeLessThanOrEqual(2)
    expect(afterSettled.overflowY).toBe('hidden')
  })

  test('lets the user select and copy text from agent chat messages', async () => {
    const model = await standInAgentModel({
      streamText: async (emit) => {
        emit('First paragraph with **selectable** words.\n\n```ts\nconst copiedValue = 42\n```')
      },
    })
    cleanups.push(model.close)
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })

    app = await launchApp({ openPath: fixture.dir })
    const { page, electron } = app
    const previousClipboard = await electron.evaluate(({ clipboard }) => clipboard.readText())
    cleanups.push(() => electron.evaluate(({ clipboard }, text) => clipboard.writeText(text), previousClipboard).catch(() => undefined))

    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, model.url, 'stand-in', 'openai', 'stand-in-key')
    await page.getByTestId('toolbar-chat').click()
    await expect.poll(() => page.getByTestId('chat-model').inputValue()).toBe('standin/stand-in')

    await page.getByTestId('chat-input').fill('Check selection')
    await page.getByTestId('chat-input').press('Enter')
    await page.getByText('const copiedValue = 42').waitFor()
    await page.getByTestId('chat-stop').waitFor({ state: 'detached' })

    const selectability = await page.evaluate(() => {
      const pick = (selector: string) => {
        const el = document.querySelector(selector)
        return el ? getComputedStyle(el).userSelect : ''
      }
      return {
        transcript: pick('[data-testid="chat-transcript"]'),
        assistant: pick('[data-testid="chat-assistant"]'),
        markdown: pick('[data-testid="chat-assistant"] [data-testid="markdown-view"]'),
        user: pick('[data-testid="chat-user"]'),
        input: pick('[data-testid="chat-input"]'),
      }
    })
    expect(selectability).toEqual({
      transcript: 'text',
      assistant: 'text',
      markdown: 'text',
      user: 'text',
      input: 'text',
    })

    // Drag-selecting across the assistant paragraph selects text.
    const paragraph = page.getByTestId('chat-assistant').locator('p').first()
    const box = await paragraph.boundingBox()
    expect(box).not.toBeNull()
    await page.mouse.move(box!.x + 2, box!.y + box!.height / 2)
    await page.mouse.down()
    await page.mouse.move(box!.x + box!.width - 2, box!.y + box!.height / 2, { steps: 5 })
    await page.mouse.up()
    const selectedParagraph = await page.evaluate(() => window.getSelection()?.toString() ?? '')
    expect(selectedParagraph).toContain('selectable')

    // Right-click -> Copy puts the selected text on the clipboard.
    await electron.evaluate(({ clipboard }) => clipboard.writeText(''))
    await paragraph.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Copy', exact: true }).click()
    await expect.poll(() => electron.evaluate(({ clipboard }) => clipboard.readText())).toContain('selectable')

    // Keyboard shortcut Cmd/Ctrl+C copies the selected code snippet too.
    await electron.evaluate(({ clipboard }) => clipboard.writeText(''))
    const codeLine = page.getByTestId('chat-assistant').locator('.og-markdown__code-line').first()
    await codeLine.evaluate((el) => {
      const selection = window.getSelection()
      if (!selection) return
      const range = document.createRange()
      range.selectNodeContents(el)
      selection.removeAllRanges()
      selection.addRange(range)
    })
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+c' : 'Control+c')
    await expect.poll(() => electron.evaluate(({ clipboard }) => clipboard.readText())).toContain('copiedValue')
  })

  test('copies messages with the copy button', async () => {
    const model = await standInAgentModel({
      streamText: async (emit) => {
        emit('Here is the answer to copy.')
      },
    })
    cleanups.push(model.close)
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })

    app = await launchApp({ openPath: fixture.dir })
    const { page, electron } = app
    const previousClipboard = await electron.evaluate(({ clipboard }) => clipboard.readText())
    cleanups.push(() => electron.evaluate(({ clipboard }, text) => clipboard.writeText(text), previousClipboard).catch(() => undefined))

    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, model.url, 'stand-in', 'openai', 'stand-in-key')
    await page.getByTestId('toolbar-chat').click()

    await page.getByTestId('chat-input').fill('Say something')
    await page.getByTestId('chat-input').press('Enter')
    await page.getByText('Here is the answer to copy.').waitFor()
    await page.getByTestId('chat-stop').waitFor({ state: 'detached' })

    await electron.evaluate(({ clipboard }) => clipboard.writeText(''))

    // The button is inert until the message is hovered.
    const assistantMsg = page.getByTestId('chat-assistant')
    const assistantCopy = assistantMsg.getByTestId('chat-copy')
    expect(await assistantCopy.evaluate((el) => getComputedStyle(el).pointerEvents)).toBe('none')

    // The pointer travels down from the message onto the button in small steps, so a hover gap between the two would lose the button mid-way.
    const msgBox = (await assistantMsg.boundingBox())!
    const copyBox = (await assistantCopy.boundingBox())!
    await page.mouse.move(copyBox.x + copyBox.width / 2, msgBox.y + msgBox.height - 1)
    await page.mouse.move(copyBox.x + copyBox.width / 2, copyBox.y + copyBox.height / 2, { steps: 10 })
    expect(await assistantCopy.evaluate((el) => getComputedStyle(el).pointerEvents)).toBe('auto')

    await page.mouse.down()
    await page.mouse.up()
    await expect.poll(() => electron.evaluate(({ clipboard }) => clipboard.readText())).toBe('Here is the answer to copy.')

    // The confirmation shows while the pointer is still on the button, then goes away.
    await expect.poll(() => assistantCopy.getAttribute('data-tip')).toBe('Copied')
    expect(await assistantCopy.getAttribute('aria-label')).toBe('Copied')
    await expect.poll(() => assistantCopy.getAttribute('data-tip'), { timeout: 3000 }).toBe('Copy message')

    // The user message has its own button, which copies what was typed.
    await electron.evaluate(({ clipboard }) => clipboard.writeText(''))
    const userMsg = page.getByTestId('chat-user')
    const userCopy = userMsg.getByTestId('chat-copy')
    const userBox = (await userMsg.boundingBox())!
    const userCopyBox = (await userCopy.boundingBox())!
    await page.mouse.move(userCopyBox.x + userCopyBox.width / 2, userBox.y + userBox.height / 2)
    await page.mouse.move(userCopyBox.x + userCopyBox.width / 2, userCopyBox.y + userCopyBox.height / 2, { steps: 10 })
    await page.mouse.down()
    await page.mouse.up()
    await expect.poll(() => electron.evaluate(({ clipboard }) => clipboard.readText())).toBe('Say something')
  })

  test('copies only the fenced code block content from an assistant response', async () => {
    const tsBlock = [
      'const greeting = "hello world"',
      'const longLine = "01234567890123456789012345678901234567890123456789012345678901234567890123456789"',
    ].join('\n')
    const plainBlock = ['first plain line', 'second plain line'].join('\n')
    const fullReply = [
      'Here is `inlineSnippet` before the first block.',
      '',
      '```ts',
      tsBlock,
      '```',
      '',
      'Middle prose that should not be copied.',
      '',
      '```',
      plainBlock,
      '```',
      '',
      '    indentedLine()',
      '',
      'Trailing prose.',
    ].join('\n')

    const model = await standInAgentModel({
      streamText: async (emit) => {
        emit(fullReply)
      },
    })
    cleanups.push(model.close)
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })

    app = await launchApp({ openPath: fixture.dir })
    const { page, electron } = app
    const previousClipboard = await electron.evaluate(({ clipboard }) => clipboard.readText())
    cleanups.push(() => electron.evaluate(({ clipboard }, text) => clipboard.writeText(text), previousClipboard).catch(() => undefined))

    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, model.url, 'stand-in', 'openai', 'stand-in-key')
    await page.getByTestId('toolbar-chat').click()

    await page.getByTestId('chat-input').fill('```\nuser text\n```')
    await page.getByTestId('chat-input').press('Enter')
    await page.getByText('Trailing prose.').waitFor()
    await page.getByTestId('chat-stop').waitFor({ state: 'detached' })

    const userMsg = page.getByTestId('chat-user')
    expect(await userMsg.getByTestId('markdown-code-copy').count()).toBe(0)

    const assistantMsg = page.getByTestId('chat-assistant')
    const codeBlocks = assistantMsg.getByTestId('markdown-code-block')
    const codeCopyButtons = assistantMsg.getByTestId('markdown-code-copy')
    expect(await codeBlocks.count()).toBe(2)
    expect(await codeCopyButtons.count()).toBe(2)

    // Scrolling the wide <pre> horizontally leaves its copy button pinned in the visible top-right corner of the wrapper.
    const firstBlock = codeBlocks.nth(0)
    const firstPre = firstBlock.locator('pre')
    const firstButton = codeCopyButtons.nth(0)
    const beforeBox = (await firstButton.boundingBox())!
    const blockBox = (await firstBlock.boundingBox())!
    expect(beforeBox.x + beforeBox.width).toBeLessThanOrEqual(blockBox.x + blockBox.width)
    await firstPre.evaluate((el) => {
      el.scrollLeft = 80
    })
    const afterScrollBox = (await firstButton.boundingBox())!
    expect(Math.abs(afterScrollBox.x - beforeBox.x)).toBeLessThanOrEqual(1)

    // Clicking the first fenced block's copy button copies only its content and confirms on that button alone.
    await electron.evaluate(({ clipboard }) => clipboard.writeText(''))
    await firstButton.click()
    await expect.poll(() => electron.evaluate(({ clipboard }) => clipboard.readText())).toBe(tsBlock)
    await expect.poll(() => firstButton.getAttribute('data-tip')).toBe('Copied')
    expect(await firstButton.getAttribute('aria-label')).toBe('Copied')
    expect(await codeCopyButtons.nth(1).getAttribute('data-tip')).toBe('Copy code')
    await expect.poll(() => firstButton.getAttribute('data-tip'), { timeout: 3000 }).toBe('Copy code')

    // Clicking the language-less fenced block's copy button copies only that block's raw text.
    await electron.evaluate(({ clipboard }) => clipboard.writeText(''))
    await codeCopyButtons.nth(1).click()
    await expect.poll(() => electron.evaluate(({ clipboard }) => clipboard.readText())).toBe(plainBlock)

    // The message-level copy button still copies the full assistant markdown response.
    await electron.evaluate(({ clipboard }) => clipboard.writeText(''))
    const assistantCopy = assistantMsg.getByTestId('chat-copy')
    const msgBox = (await assistantMsg.boundingBox())!
    const copyBox = (await assistantCopy.boundingBox())!
    await page.mouse.move(copyBox.x + copyBox.width / 2, msgBox.y + msgBox.height - 1)
    await page.mouse.move(copyBox.x + copyBox.width / 2, copyBox.y + copyBox.height / 2, { steps: 10 })
    await page.mouse.down()
    await page.mouse.up()
    await expect.poll(() => electron.evaluate(({ clipboard }) => clipboard.readText())).toBe(fullReply)
  })

  test('toggles minimal view to hide previous thinking and tool calls while showing the active step', async () => {
    let releaseThinking!: () => void
    const thinkingHold = new Promise<void>((resolve) => {
      releaseThinking = resolve
    })
    let releaseReply!: () => void
    const replyHold = new Promise<void>((resolve) => {
      releaseReply = resolve
    })
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    const gateFile = path.join(fixture.dir, '.minimal-tool-gate')
    const command = `while [ ! -f "${gateFile}" ]; do sleep 0.05; done; echo agent-was-here`
    const model = await standInAgentModel({
      thinking: { text: 'Inspecting repository before running command.', hold: thinkingHold },
      command,
      replyHold,
    })
    cleanups.push(model.close)

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, model.url, 'stand-in', 'openai', 'stand-in-key')
    await page.getByTestId('toolbar-chat').click()
    await expect.poll(() => page.getByTestId('chat-model').inputValue()).toBe('standin/stand-in')
    await page.getByRole('radio', { name: 'Full access' }).click()

    const minimalToggle = page.getByTestId('chat-minimal-toggle')
    expect(await minimalToggle.getAttribute('aria-pressed')).toBe('false')
    await minimalToggle.click()
    expect(await minimalToggle.getAttribute('aria-pressed')).toBe('true')

    await page.getByTestId('chat-input').fill('Check the checkout')
    await page.getByTestId('chat-input').press('Enter')

    // 1. Active thinking is visible while it is executing.
    const thinking = page.getByTestId('chat-thinking')
    await expect.poll(() => thinking.count()).toBe(1)
    await expect.poll(() => thinking.getAttribute('class')).toContain('og-chat__thinking--active')

    // 2. Releasing thinking moves into tool execution: completed thinking hides, active tool shows, assistant text remains.
    releaseThinking()
    const tool = page.getByTestId('chat-tool')
    await expect.poll(() => tool.count()).toBe(1)
    await expect.poll(() => tool.getAttribute('class')).toContain('og-chat__tool--active')
    await expect.poll(() => thinking.count()).toBe(0)
    await page.getByText('Let me look.').waitFor()

    // 3. Finishing the tool hides the completed tool call and shows the active waiting indicator.
    await fs.writeFile(gateFile, 'go')
    const activity = page.getByTestId('chat-activity')
    await activity.waitFor()
    expect(await activity.textContent()).toContain('Thinking…')
    await expect.poll(() => tool.count()).toBe(0)

    // 4. Releasing the reply settles the turn with previous thinking and tool calls hidden.
    releaseReply()
    await page.getByText('The command printed').waitFor()
    await activity.waitFor({ state: 'detached' })
    expect(await thinking.count()).toBe(0)
    expect(await tool.count()).toBe(0)

    // 5. Toggling Minimal off immediately reveals all thinking and tool calls.
    await minimalToggle.click()
    expect(await minimalToggle.getAttribute('aria-pressed')).toBe('false')
    await expect.poll(() => thinking.count()).toBe(1)
    await expect.poll(() => tool.count()).toBe(1)

    // 6. Toggling Minimal back on persists across closing and reopening chat.
    await minimalToggle.click()
    expect(await minimalToggle.getAttribute('aria-pressed')).toBe('true')
    expect(await thinking.count()).toBe(0)
    expect(await tool.count()).toBe(0)

    await page.getByTestId('chat-close').click()
    await page.getByTestId('chat-panel').waitFor({ state: 'detached' })
    await page.getByTestId('toolbar-chat').click()
    await page.getByText('The command printed').waitFor()
    expect(await page.getByTestId('chat-minimal-toggle').getAttribute('aria-pressed')).toBe('true')
    expect(await thinking.count()).toBe(0)
    expect(await tool.count()).toBe(0)
  })

  test('adds changed files from the changes list and attach menu to agent chat', async () => {
    const model = await standInAgentModel({ command: 'echo ok' })
    cleanups.push(model.close)

    const fixture = await createFixture(async (f) => {
      await f.write('src/app.ts', 'export const v = 1\n')
      await f.write('pages/[[...slug]].ts', 'export const slug = "initial"\n')
      await f.write('src/staged.ts', 'export const staged = 1\n')
      f.commit('Initial files', '2026-11-01T09:00:00Z')

      // Unstaged modified file, deleted bracketed file, and staged file.
      await f.write('src/app.ts', 'export const v = 2\n')
      await f.remove('pages/[[...slug]].ts')
      await f.write('src/staged.ts', 'export const staged = 2\n')
      f.git(['add', 'src/staged.ts'])
    })

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-wip').click()
    await page.getByTestId('commit-panel').waitFor()
    await configureAi(page, model.url, 'stand-in', 'openai', 'stand-in-key')

    // 1. Right-click an unstaged modified file -> "Add to chat" opens chat with a file context chip.
    const unstagedApp = page.locator('[data-testid="unstaged-files"] [data-file="src/app.ts"]')
    await unstagedApp.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Add to chat', exact: true }).click()
    await page.getByTestId('chat-panel').waitFor()

    const contextSection = page.getByTestId('chat-context')
    await contextSection.locator('[data-context-kind="file"]').waitFor()
    expect(await contextSection.locator('[data-context-kind="file"]').textContent()).toContain('app.ts')

    // Repeat add deduplicates the file chip.
    await unstagedApp.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Add to chat', exact: true }).click()
    expect(await contextSection.locator('[data-context-kind="file"]').count()).toBe(1)

    // 2. Right-click a deleted file with brackets in its path and a staged file -> both are added.
    await page.locator('[data-testid="unstaged-files"] [data-file="pages/[[...slug]].ts"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Add to chat', exact: true }).click()
    await page.locator('[data-testid="staged-files"] [data-file="src/staged.ts"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Add to chat', exact: true }).click()
    expect(await contextSection.locator('[data-context-kind="file"]').count()).toBe(3)

    // File context chips have a distinct color from commit, branch, and worktree chips.
    await page.getByTestId('graph-row').filter({ hasText: 'Initial files' }).click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Add to chat', exact: true }).click()
    const colors = await contextSection.evaluate((el) => {
      const bg = (kind: string) => {
        const chip = el.querySelector(`[data-context-kind="${kind}"]`)
        return chip ? getComputedStyle(chip).backgroundColor : ''
      }
      return { file: bg('file'), commit: bg('commit') }
    })
    expect(colors.file).not.toBe('')
    expect(colors.file).not.toBe(colors.commit)

    // 3. The chat's "Attach git context" menu lists Changed files with attached ones checked and toggles them.
    await page.getByTestId('chat-attach-git').click()
    await page.getByRole('menuitem', { name: 'Changed files', exact: true }).hover()
    const stagedItem = page.getByRole('menuitem', { name: 'src/staged.ts', exact: true })
    await stagedItem.waitFor()
    expect(await stagedItem.locator('.og-menu__check').count()).toBe(1)
    await stagedItem.click()
    expect(await contextSection.locator('[data-context-kind="file"]').count()).toBe(2)

    // 4. Send a message: file diffs/content go to the model in <git-context kind="file"> blocks and chips appear on the user message.
    await page.getByTestId('chat-input').fill('Explain these changed files')
    await page.getByTestId('chat-input').press('Enter')

    await page.getByTestId('chat-user').locator('[data-context-kind="file"]').first().waitFor()
    expect(await page.getByTestId('chat-user').locator('[data-context-kind="file"]').count()).toBe(2)

    await page.getByTestId('chat-approval').waitFor()
    const sent = JSON.stringify(model.requests[0])
    expect(sent).toContain('<git-context kind=\\"file\\" path=\\"src/app.ts\\"')
    expect(sent).toContain('+export const v = 2')
    expect(sent).toContain('<git-context kind=\\"file\\" path=\\"pages/[[...slug]].ts\\"')
    expect(sent).toContain('-export const slug = \\"initial\\"')
    await page.getByTestId('chat-deny').click()
  })

  test('adds folders from staged/unstaged lists and files/folders from commit views to agent chat', async () => {
    const model = await standInAgentModel({ command: 'echo ok' })
    cleanups.push(model.close)

    const fixture = await createFixture(async (f) => {
      await f.write('src/alpha.ts', 'export const alpha = 1\n')
      await f.write('src/nested/beta.ts', 'export const beta = 1\n')
      await f.write('docs/guide.md', '# Guide\n')
      await f.write('src/staged-a.ts', 'export const stagedA = 1\n')
      await f.write('src/staged-b.ts', 'export const stagedB = 1\n')
      f.commit('Base', '2026-11-01T09:00:00Z')

      await f.write('src/alpha.ts', 'export const alpha = 2\n')
      await f.write('src/nested/gamma.ts', 'export const gamma = 1\n')
      await f.write('docs/guide.md', '# Guide v2\n')
      f.commit('Update src files', '2026-11-01T10:00:00Z')

      await f.write('lib/util.ts', 'export const util = () => true\n')
      f.commit('Add lib util', '2026-11-01T11:00:00Z')

      // Unstaged edits + staged edits in the working tree.
      await f.write('src/alpha.ts', 'export const alpha = 3\n')
      await f.write('src/nested/beta.ts', 'export const beta = 2\n')
      await f.write('docs/guide.md', '# Guide draft\n')
      await f.write('src/staged-a.ts', 'export const stagedA = 2\n')
      await f.write('src/staged-b.ts', 'export const stagedB = 2\n')
      f.git(['add', 'src/staged-a.ts', 'src/staged-b.ts'])
    })

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, model.url, 'stand-in', 'openai', 'stand-in-key')

    // 1. Staged & unstaged folders (Tree view).
    await page.getByTestId('graph-wip').click()
    const commitPanel = page.getByTestId('commit-panel')
    await commitPanel.waitFor()
    await commitPanel.getByRole('radio', { name: 'Tree' }).click()
    expect(await page.getByTestId('chat-panel').count()).toBe(0)

    await page.locator('[data-testid="unstaged-files"] [data-folder="src"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Add to chat', exact: true }).click()
    await page.getByTestId('chat-panel').waitFor()

    const contextSection = page.getByTestId('chat-context')
    await contextSection.locator('[data-context-kind="file"]').first().waitFor()
    expect(await contextSection.locator('[data-context-kind="file"]').count()).toBe(2)
    expect(await contextSection.textContent()).toContain('alpha.ts')
    expect(await contextSection.textContent()).toContain('beta.ts')

    // Nested folder under the same tree deduplicates already-attached files.
    await page.locator('[data-testid="unstaged-files"] [data-folder="src/nested"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Add to chat', exact: true }).click()
    expect(await contextSection.locator('[data-context-kind="file"]').count()).toBe(2)

    // Staged folder attaches staged files under it.
    await page.locator('[data-testid="staged-files"] [data-folder="src"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Add to chat', exact: true }).click()
    expect(await contextSection.locator('[data-context-kind="file"]').count()).toBe(4)
    expect(await contextSection.textContent()).toContain('staged-a.ts')
    expect(await contextSection.textContent()).toContain('staged-b.ts')

    // Clear and close chat to verify CommitPanel re-opens it.
    await page.getByTestId('chat-context-clear').click()
    await page.getByTestId('chat-close').click()
    await page.getByTestId('chat-panel').waitFor({ state: 'detached' })

    // 2. CommitPanel files & folders.
    await page.getByTestId('graph-row').filter({ hasText: 'Update src files' }).click()
    const commitDetails = page.getByTestId('commit-details')
    await commitDetails.waitFor()
    await commitDetails.getByRole('radio', { name: 'Path' }).click()

    const guideRow = commitDetails.locator('[data-file="docs/guide.md"]')
    await guideRow.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Add to chat', exact: true }).click()
    await page.getByTestId('chat-panel').waitFor()

    const firstChip = contextSection.locator('[data-context-kind="file"]').first()
    await firstChip.waitFor()
    expect(await contextSection.locator('[data-context-kind="file"]').count()).toBe(1)
    expect(await firstChip.textContent()).toContain('guide.md')
    const chipBg = await firstChip.evaluate((el) => getComputedStyle(el).backgroundColor)
    expect(chipBg).not.toBe('')

    // Repeat add on commit file deduplicates.
    await guideRow.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Add to chat', exact: true }).click()
    expect(await contextSection.locator('[data-context-kind="file"]').count()).toBe(1)

    // Switch to Tree view and add folders within the commit.
    await commitDetails.getByRole('radio', { name: 'Tree' }).click()
    await commitDetails.locator('[data-folder="src"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Add to chat', exact: true }).click()
    expect(await contextSection.locator('[data-context-kind="file"]').count()).toBe(3)
    expect(await contextSection.textContent()).toContain('alpha.ts')
    expect(await contextSection.textContent()).toContain('gamma.ts')

    await commitDetails.locator('[data-folder="src/nested"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Add to chat', exact: true }).click()
    expect(await contextSection.locator('[data-context-kind="file"]').count()).toBe(3)

    // 3. MultiCommitPanel files & folders.
    await page.getByTestId('chat-context-clear').click()
    await page.getByTestId('chat-close').click()
    await page.getByTestId('chat-panel').waitFor({ state: 'detached' })

    const toggle = process.platform === 'darwin' ? 'Meta' : 'Control'
    await page.getByTestId('graph-row').filter({ hasText: 'Add lib util' }).click({ modifiers: [toggle] })
    const multiDetails = page.getByTestId('multi-commit-details')
    await multiDetails.waitFor()

    await multiDetails.locator('[data-folder="lib"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Add to chat', exact: true }).click()
    await page.getByTestId('chat-panel').waitFor()
    expect(await contextSection.locator('[data-context-kind="file"]').count()).toBe(1)
    expect(await contextSection.textContent()).toContain('util.ts')

    await multiDetails.locator('[data-file="docs/guide.md"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Add to chat', exact: true }).click()
    expect(await contextSection.locator('[data-context-kind="file"]').count()).toBe(2)

    await multiDetails.locator('[data-folder="src"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Add to chat', exact: true }).click()
    expect(await contextSection.locator('[data-context-kind="file"]').count()).toBe(4)
    expect(await contextSection.textContent()).toContain('alpha.ts')
    expect(await contextSection.textContent()).toContain('gamma.ts')

    await page.getByTestId('chat-input').fill('Summarize these selected files')
    await page.getByTestId('chat-input').press('Enter')
    await page.getByTestId('chat-approval').waitFor()
    const sent = JSON.stringify(model.requests[0])
    expect(sent).toContain('<git-context kind=\\"file\\" path=\\"lib/util.ts\\"')
    expect(sent).toContain('<git-context kind=\\"file\\" path=\\"docs/guide.md\\"')
    expect(sent).toContain('<git-context kind=\\"file\\" path=\\"src/alpha.ts\\"')
    expect(sent).toContain('<git-context kind=\\"file\\" path=\\"src/nested/gamma.ts\\"')
    await page.getByTestId('chat-deny').click()
  })

  test('supports multiple sessions with Sessions home list, quick-switcher popover, rename, archive, delete, and sidebar', async () => {
    let turn = 0
    const multiModel = await standInAgentModel({
      streamText: async (emit) => {
        turn++
        if (turn === 1) emit('Why did the developer go broke? Because they used up all their cache.')
        else if (turn === 2) emit('It is 1:00 PM NZDT.')
        else emit(`Follow-up reply ${turn}.`)
      },
    })
    cleanups.push(multiModel.close)

    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, multiModel.url, 'stand-in', 'openai', 'stand-in-key')
    await page.getByTestId('toolbar-chat').click()
    await expect.poll(() => page.getByTestId('chat-model').inputValue()).toBe('standin/stand-in')

    // 1. Send first session prompt ("Joke time") and wait for reply + AI auto-title.
    await page.getByTestId('chat-input').fill('Joke time')
    await page.getByTestId('chat-input').press('Enter')
    await page.getByText('Why did the developer go broke?').waitFor()
    await page.getByTestId('chat-stop').waitFor({ state: 'detached' })
    await expect.poll(() => page.getByTestId('chat-session-switcher').textContent()).toContain('Joke Time')

    // 2. Start a second session via New chat and send "Time inquiry".
    await page.getByTestId('chat-new').click()
    await page.getByTestId('chat-sessions-home').waitFor()
    await page.getByTestId('chat-input').fill('Time inquiry')
    await page.getByTestId('chat-input').press('Enter')
    await page.getByText('It is 1:00 PM NZDT.').waitFor()
    await page.getByTestId('chat-stop').waitFor({ state: 'detached' })
    await expect.poll(() => page.getByTestId('chat-session-switcher').textContent()).toContain('Time Inquiry')
    await app.screenshot('agent-chat-active-switcher')

    // 3. Back button returns to the Sessions home list showing both sessions.
    await page.getByTestId('chat-back-to-sessions').click()
    const homeList = page.getByTestId('chat-sessions-home')
    await homeList.waitFor()
    await expect.poll(() => homeList.getByTestId('chat-session-item').count()).toBe(2)
    await app.screenshot('agent-chat-sessions-home')

    // Search filters the sessions list.
    await page.getByTestId('chat-sessions-search-toggle').click()
    await page.getByTestId('chat-sessions-search').fill('Joke')
    expect(await homeList.getByTestId('chat-session-item').count()).toBe(1)
    expect(await homeList.getByTestId('chat-session-item').first().textContent()).toContain('Joke Time')
    await page.getByTestId('chat-sessions-search').press('Escape')
    expect(await homeList.getByTestId('chat-session-item').count()).toBe(2)

    // 4. Click "Joke Time" to switch back to its transcript.
    await homeList.getByTestId('chat-session-item').filter({ hasText: 'Joke Time' }).click()
    await page.getByText('Why did the developer go broke?').waitFor()

    // 5. Open the clickable title quick-switcher popover and switch via keyboard / click.
    await page.getByTestId('chat-session-switcher').click()
    const popover = page.getByTestId('chat-session-popover')
    await popover.waitFor()
    expect(await popover.getByTestId('chat-switcher-item').count()).toBe(2)
    await app.screenshot('agent-chat-switcher-popover')

    await page.getByTestId('chat-switcher-search').fill('Inquiry')
    expect(await popover.getByTestId('chat-switcher-item').count()).toBe(1)
    await page.getByTestId('chat-switcher-search').press('Enter')
    await popover.waitFor({ state: 'detached' })
    await page.getByText('It is 1:00 PM NZDT.').waitFor()
    expect(await page.getByTestId('chat-session-switcher').textContent()).toContain('Time Inquiry')

    // 6. Inline rename inside the popover.
    await page.getByTestId('chat-session-switcher').click()
    await popover.waitFor()
    const jokeSwitcherRow = popover.getByTestId('chat-switcher-item').filter({ hasText: 'Joke Time' })
    await jokeSwitcherRow.hover()
    await jokeSwitcherRow.getByTestId('chat-switcher-rename').click()
    const renameInput = popover.getByTestId('chat-session-rename-input')
    await renameInput.fill('Developer Jokes')
    await renameInput.press('Enter')
    await expect.poll(() => popover.textContent()).toContain('Developer Jokes')
    await page.getByTestId('chat-switcher-search').press('Escape')
    await popover.waitFor({ state: 'detached' })

    // 7. Archive and filter archived sessions in the Sessions list.
    await page.getByTestId('chat-back-to-sessions').click()
    await homeList.waitFor()
    const devJokesRow = homeList.getByTestId('chat-session-item').filter({ hasText: 'Developer Jokes' })
    await devJokesRow.hover()
    await devJokesRow.getByTestId('chat-session-archive').click()
    await expect.poll(() => homeList.getByTestId('chat-session-item').count()).toBe(1)

    await page.getByTestId('chat-sessions-filter').click()
    await page.getByRole('menuitem', { name: /Archived/ }).click()
    await expect.poll(() => homeList.getByTestId('chat-session-item').count()).toBe(1)
    expect(await homeList.getByTestId('chat-session-item').first().textContent()).toContain('Developer Jokes')

    await homeList.getByTestId('chat-session-item').first().hover()
    await homeList.getByTestId('chat-session-item').first().getByTestId('chat-session-archive').click()
    await page.getByTestId('chat-sessions-filter').click()
    await page.getByRole('menuitem', { name: 'Active sessions', exact: true }).click()
    await expect.poll(() => homeList.getByTestId('chat-session-item').count()).toBe(2)

    // 8. Toggle side-by-side sessions sidebar and delete a session.
    await page.getByTestId('chat-sessions-sidebar-toggle').click()
    const sidebar = page.getByTestId('chat-sessions-sidebar')
    await sidebar.waitFor()
    await sidebar.getByTestId('chat-session-item').filter({ hasText: 'Time Inquiry' }).click()
    await page.getByText('It is 1:00 PM NZDT.').waitFor()
    await app.screenshot('agent-chat-sidebar-split')

    const sidebarDevRow = sidebar.getByTestId('chat-session-item').filter({ hasText: 'Developer Jokes' })
    await sidebarDevRow.hover()
    await sidebarDevRow.getByTestId('chat-session-delete').click()
    await expect.poll(() => sidebar.getByTestId('chat-session-item').count()).toBe(1)
  })

  test('forks a session into another workspace with its history, leaving the source where it was', async () => {
    const model = await standInAgentModel({
      streamText: async (emit) => emit('The cache joke was loaded from memory.'),
    })
    cleanups.push(model.close)

    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      // A second checkout of the repository, as the workspace the fork lands in.
      f.git(['worktree', 'add', '-b', 'spinoff', f.path('spinoff')])
    })

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, model.url, 'stand-in', 'openai', 'stand-in-key')
    await page.getByTestId('toolbar-chat').click()
    await expect.poll(() => page.getByTestId('chat-model').inputValue()).toBe('standin/stand-in')

    await page.getByTestId('chat-input').fill('Cache joke')
    await page.getByTestId('chat-input').press('Enter')
    await page.getByText('The cache joke was loaded from memory.').waitFor()
    await page.getByTestId('chat-stop').waitFor({ state: 'detached' })
    await expect.poll(() => page.getByTestId('chat-session-switcher').textContent()).toContain('Cache Joke')

    // Fork from the session list, choosing the other checkout as the workspace.
    await page.getByTestId('chat-back-to-sessions').click()
    const homeList = page.getByTestId('chat-sessions-home')
    await homeList.waitFor()
    const sourceRow = homeList.getByTestId('chat-session-item').filter({ hasText: 'Cache Joke' })
    await sourceRow.hover()
    await sourceRow.getByTestId('chat-session-fork').click()
    const dialog = page.getByRole('dialog').filter({ hasText: 'Fork session' })
    await dialog.waitFor()
    await page.getByTestId('dialog-field-workspace').click()
    await page.getByRole('menuitem', { name: 'spinoff' }).click()
    await page.getByLabel('Session name').fill('Cache Joke, second look')
    await dialog.getByRole('button', { name: 'Fork session' }).click()
    await dialog.waitFor({ state: 'detached' })
    await app.screenshot('agent-chat-forked')

    // The app is now in the other checkout, showing the fork with the history it was given.
    await expect.poll(() => page.getByTestId('chat-session-switcher').textContent()).toContain('Cache Joke, second look')
    await page.getByText('The cache joke was loaded from memory.').waitFor()
    await page.getByTestId('chat-back-to-sessions').click()
    const forkedList = page.getByTestId('chat-sessions-home')
    await forkedList.waitFor()
    await expect.poll(() => forkedList.getByTestId('chat-session-item').count()).toBe(1)
    expect(await forkedList.getByTestId('chat-session-item').first().textContent()).toContain('Cache Joke, second look')

    // Switching back to the source checkout confirms the original session remained intact.
    await ensureSectionOpen(page, 'worktrees')
    const realMain = await fs.realpath(fixture.dir)
    const mainWorktreeRow = page.locator(`[data-section="worktrees"] [data-worktree="${realMain}"]`)
    await mainWorktreeRow.click()
    await expect.poll(() => mainWorktreeRow.getAttribute('class')).toContain('og-ref--current')
    const sourceList = page.getByTestId('chat-sessions-home')
    await sourceList.waitFor()
    await expect.poll(() => sourceList.getByTestId('chat-session-item').count()).toBe(1)
    const sourceText = await sourceList.getByTestId('chat-session-item').first().textContent()
    expect(sourceText).toContain('Cache Joke')
    expect(sourceText).not.toContain('Cache Joke, second look')
  })

  test('persists chat sessions and full LLM conversation history across app restarts', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-chat-restart-'))
    cleanups.push(async () => {
      await releaseDataFolder(userDataDir).catch(() => undefined)
      await fs.rm(userDataDir, { recursive: true, force: true })
    })

    let turn = 0
    const model = await standInAgentModel({
      streamText: async (emit) => {
        turn++
        if (turn === 1) emit('Cache joke answer.')
        else if (turn === 2) emit('Current time answer.')
        else emit('Another joke after restart.')
      },
    })
    cleanups.push(model.close)

    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })

    // First run: create two sessions.
    app = await launchApp({ openPath: fixture.dir, userDataDir })
    {
      const { page } = app
      await page.getByTestId('repo-view').waitFor()
      await configureAi(page, model.url, 'stand-in', 'openai', 'stand-in-key')
      await page.getByTestId('toolbar-chat').click()
      await expect.poll(() => page.getByTestId('chat-model').inputValue()).toBe('standin/stand-in')

      await page.getByTestId('chat-input').fill('Joke time')
      await page.getByTestId('chat-input').press('Enter')
      await page.getByText('Cache joke answer.').waitFor()
      await page.getByTestId('chat-stop').waitFor({ state: 'detached' })
      await expect.poll(() => page.getByTestId('chat-session-switcher').textContent()).toContain('Joke Time')

      await page.getByTestId('chat-new').click()
      await page.getByTestId('chat-input').fill('Time inquiry')
      await page.getByTestId('chat-input').press('Enter')
      await page.getByText('Current time answer.').waitFor()
      await page.getByTestId('chat-stop').waitFor({ state: 'detached' })
      await expect.poll(() => page.getByTestId('chat-session-switcher').textContent()).toContain('Time Inquiry')
    }
    await app.close()
    app = null
    await releaseDataFolder(userDataDir)

    // Second run: sessions list and full transcripts + LLM context are restored from disk.
    app = await launchApp({ openPath: fixture.dir, userDataDir })
    {
      const { page } = app
      await page.getByTestId('repo-view').waitFor()
      await page.getByTestId('toolbar-chat').click()

      const homeList = page.getByTestId('chat-sessions-home')
      await homeList.waitFor()
      await expect.poll(() => homeList.getByTestId('chat-session-item').count()).toBe(2)

      await homeList.getByTestId('chat-session-item').filter({ hasText: 'Joke Time' }).click()
      await page.getByText('Cache joke answer.').waitFor()
      await expect.poll(() => page.getByTestId('chat-model').inputValue()).toBe('standin/stand-in')

      const beforeCount = model.requests.length
      await page.getByTestId('chat-input').fill('Another joke')
      await page.getByTestId('chat-input').press('Enter')
      await page.getByText('Another joke after restart.').waitFor()
      await page.getByTestId('chat-stop').waitFor({ state: 'detached' })

      expect(model.requests.length).toBe(beforeCount + 1)
      const serialized = JSON.stringify(model.requests.at(-1))
      expect(serialized).toContain('Joke time')
      expect(serialized).toContain('Cache joke answer.')
      expect(serialized).toContain('Another joke')
    }
  })

  test('adds highlighted diff lines with full context to chat from commit, unstaged, stash, and conflict views', async () => {
    const model = await standInAgentModel({ streamText: async (emit) => emit('Reviewed.') })
    cleanups.push(model.close)

    let commitSha = ''
    const fixture = await createFixture(async (f) => {
      await f.write(
        'app/csrf.py',
        [
          'from urllib.parse import urlparse',
          '',
          'def check():',
          '    return False',
          '',
        ].join('\n'),
      )
      f.commit('Initial csrf module', '2026-11-01T09:00:00Z')

      await f.write(
        'app/csrf.py',
        [
          'from urllib.parse import urlparse',
          '',
          'def _origin_is_trusted(origin: str) -> bool:',
          '    expected = "https://example.com"',
          '    return origin == expected',
          '',
          'def check():',
          '    return True',
          '',
        ].join('\n'),
      )
      commitSha = f.commit('Add origin trust check', '2026-11-01T10:00:00Z')

      // Create a stash with a separate change.
      await f.write('app/csrf.py', 'from urllib.parse import urlparse\n# stashed change\n')
      f.git(['stash', 'push', '-m', 'WIP csrf stash'])

      // Create a branch conflict for MergeToolView.
      f.git(['checkout', '-b', 'topic/conflict'])
      await f.write('conflict.txt', 'from topic branch\n')
      f.git(['add', 'conflict.txt'])
      f.commit('Topic conflict change', '2026-11-01T11:00:00Z')

      f.git(['checkout', 'main'])
      await f.write('conflict.txt', 'from main branch\n')
      f.git(['add', 'conflict.txt'])
      f.commit('Main conflict change', '2026-11-01T12:00:00Z')

      // Leave an unstaged change in app/csrf.py before opening.
      await f.write(
        'app/csrf.py',
        [
          'from urllib.parse import urlparse',
          '',
          'def _origin_is_trusted(origin: str) -> bool:',
          '    expected = "https://example.com"',
          '    return origin == expected',
          '',
          'def check():',
          '    return False # unstaged edit',
          '',
        ].join('\n'),
      )
    })

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, model.url, 'stand-in', 'openai', 'stand-in-key')

    // 1. Commit diff: click commit row, open app/csrf.py diff, highlight lines, right-click -> Add to chat.
    await page.getByTestId('graph-row').filter({ hasText: 'Add origin trust check' }).click()
    await page.getByTestId('commit-details').waitFor()
    await page.getByTestId('commit-details').locator('[data-file="app/csrf.py"]').click()
    await page.getByTestId('close-commit').click()
    const diff = page.getByTestId('diff-view')
    await diff.waitFor()

    const lineStart = diff.locator('.og-diff__code', { hasText: 'def _origin_is_trusted' })
    const lineEnd = diff.locator('.og-diff__code', { hasText: 'return origin == expected' })
    const startBox = await lineStart.boundingBox()
    const endBox = await lineEnd.boundingBox()
    if (!startBox || !endBox) throw new Error('expected commit diff lines')
    await page.mouse.move(startBox.x + 2, startBox.y + startBox.height / 2)
    await page.mouse.down()
    await page.mouse.move(endBox.x + endBox.width - 2, endBox.y + endBox.height / 2, { steps: 6 })
    await page.mouse.up()
    await page.mouse.click(endBox.x + 80, endBox.y + endBox.height / 2, { button: 'right' })
    await page.getByRole('menuitem', { name: 'Add to chat', exact: true }).click()

    await page.getByTestId('chat-panel').waitFor()
    const contextSection = page.getByTestId('chat-context')
    const commitChip = contextSection.locator('[data-context-kind="diff"]').first()
    await commitChip.waitFor()
    expect(await commitChip.textContent()).toContain(`csrf.py:3-5 @${commitSha.slice(0, 7)}`)

    // Send prompt and verify full commit diff context arrives at the model.
    await page.getByTestId('chat-input').fill('Review this highlighted diff')
    await page.getByTestId('chat-input').press('Enter')
    await expect.poll(() => model.requests.length).toBe(1)
    await page.getByTestId('chat-stop').waitFor({ state: 'detached' })
    const commitPayload = JSON.stringify(model.requests[0])
    expect(commitPayload).toContain('<git-context kind=\\"diff\\"')
    expect(commitPayload).toContain('path=\\"app/csrf.py\\"')
    expect(commitPayload).toContain(`Commit: ${commitSha}`)
    expect(commitPayload).toContain('Branch: main')
    expect(commitPayload).toContain('Workspace:')
    expect(commitPayload).toContain('return origin == expected')
    expect(commitPayload).toContain('Surrounding file code')

    // Close diff view back to graph.
    await page.getByTestId('close-view').click()

    // 2. Unstaged diff: click WIP -> unstaged app/csrf.py -> right-click line -> Add to chat.
    await page.getByTestId('graph-wip').click()
    await page.locator('[data-testid="unstaged-files"] [data-file="app/csrf.py"]').click()
    await page.getByRole('button', { name: 'Close changes' }).click()
    await diff.waitFor()
    await diff.locator('.og-diff__code[data-line-type="insert"]', { hasText: 'unstaged edit' }).click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Add to chat', exact: true }).click()
    await expect.poll(() => contextSection.locator('[data-context-kind="diff"]').filter({ hasText: '(unstaged)' }).count()).toBe(1)

    // 2b. Select a single word on the unstaged line -> Add to chat includes column range, selected text in tooltip, and sub-line context for AI.
    const wordTarget = diff.locator('.og-diff__code[data-line-type="insert"]', { hasText: 'unstaged edit' })
    const wordClickPoint = await wordTarget.evaluate((cell) => {
      const targetWord = 'unstaged'
      const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT)
      let startNode: Text | null = null
      let startOffset = 0
      let endNode: Text | null = null
      let endOffset = 0
      let collected = ''
      let node: Text | null
      while ((node = walker.nextNode() as Text | null)) {
        const text = node.textContent ?? ''
        const beforeLen = collected.length
        collected += text
        const idx = collected.indexOf(targetWord)
        if (idx >= 0) {
          if (!startNode && beforeLen + text.length > idx) {
            startNode = node
            startOffset = idx - beforeLen
          }
          if (beforeLen + text.length >= idx + targetWord.length) {
            endNode = node
            endOffset = idx + targetWord.length - beforeLen
            break
          }
        }
      }
      if (!startNode || !endNode) return null
      const range = document.createRange()
      range.setStart(startNode, startOffset)
      range.setEnd(endNode, endOffset)
      const sel = window.getSelection()!
      sel.removeAllRanges()
      sel.addRange(range)
      const rect = range.getBoundingClientRect()
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
    })
    if (!wordClickPoint) throw new Error('expected unstaged word range')
    await page.mouse.click(wordClickPoint.x, wordClickPoint.y, { button: 'right' })
    await page.getByRole('menuitem', { name: 'Add to chat', exact: true }).click()

    const wordChip = contextSection.locator('[data-context-kind="diff"]').filter({ hasText: 'csrf.py:8:20-27 (unstaged)' })
    await wordChip.waitFor()
    expect(await wordChip.getAttribute('title')).toContain('Selected: unstaged')

    const beforeWordReq = model.requests.length
    await page.getByTestId('chat-input').fill('Explain this word')
    await page.getByTestId('chat-input').press('Enter')
    await expect.poll(() => model.requests.length).toBe(beforeWordReq + 1)
    await page.getByTestId('chat-stop').waitFor({ state: 'detached' })
    const wordPayload = JSON.stringify(model.requests[beforeWordReq])
    expect(wordPayload).toContain('columns=\\"20-27\\"')
    expect(wordPayload).toContain('Selected range: line 8, columns 20-27 (1-based inclusive)')
    expect(wordPayload).toContain('Highlighted text:\\nunstaged')

    await page.getByTestId('close-view').click()

    // 3. Stash diff: click stash@{0} -> right-click line -> Add to chat.
    await ensureSectionOpen(page, 'stash')
    await page.locator('[data-stash="0"]').click()
    await diff.waitFor()
    await diff.locator('.og-diff__code', { hasText: 'stashed change' }).click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Add to chat', exact: true }).click()
    await expect.poll(() => contextSection.locator('[data-context-kind="diff"]').filter({ hasText: '(stash@{0})' }).count()).toBe(1)
    await page.getByTestId('close-view').click()

    // Discard unstaged edit so merge can proceed cleanly.
    fixture.git(['checkout', '--', 'app/csrf.py'])
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect.poll(() => page.getByTestId('unstaged-files').count()).toBe(0)

    // 4. Merge conflict in MergeToolView: merge topic/conflict -> open conflict -> right-click in Theirs pane -> Add to chat.
    await page.locator('[data-branch="topic/conflict"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: /Merge topic\/conflict into main/ }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Merge', exact: true }).click()
    await page.getByTestId('operation-banner').waitFor()
    if ((await page.getByTestId('commit-panel').count()) === 0) await page.getByTestId('graph-wip').click()
    const conflicted = page.locator('[data-testid="conflicted-files"] [data-file="conflict.txt"]')
    await conflicted.waitFor()
    await conflicted.click()
    await page.getByRole('button', { name: 'Close changes' }).click()
    await page.getByTestId('merge-tool').waitFor()

    await page.locator('[data-testid="merge-theirs-pane"] [data-line="0"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Add to chat', exact: true }).click()
    await expect.poll(() => contextSection.locator('[data-context-kind="diff"]').filter({ hasText: '(merge theirs)' }).count()).toBe(1)

    await page.locator('[data-testid="merge-output"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Add to chat', exact: true }).click()
    await expect.poll(() => contextSection.locator('[data-context-kind="diff"]').filter({ hasText: '(merge output)' }).count()).toBe(1)

    const beforeConflictReq = model.requests.length
    await page.getByTestId('chat-input').fill('Help resolve this conflict')
    await page.getByTestId('chat-input').press('Enter')
    await expect.poll(() => model.requests.length).toBe(beforeConflictReq + 1)
    await page.getByTestId('chat-stop').waitFor({ state: 'detached' })
    const conflictPayload = JSON.stringify(model.requests[beforeConflictReq])
    expect(conflictPayload).toContain('path=\\"conflict.txt\\"')
    expect(conflictPayload).toContain('merge conflict (theirs pane')
    expect(conflictPayload).toContain('from topic branch')
    expect(conflictPayload).toContain('Conflict comparison:')
  })

  test('queues messages pinned to the bottom of the chat so earlier items move up, and supports removing them', async () => {
    let releaseFirst!: () => void
    const firstHold = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const model = await standInAgentModel({
      streamText: async (emit, { index, messages }) => {
        if (index === 0) {
          emit('Working on the first task…')
          await firstHold
          emit(' First task done.')
          return
        }
        const lastUser = messages.filter((m) => m.role === 'user').at(-1)
        const content = lastUser?.content
        const text =
          typeof content === 'string'
            ? content
            : Array.isArray(content)
              ? content
                  .filter((part): part is { type?: string; text?: string } => Boolean(part && typeof part === 'object'))
                  .filter((part) => part.type === 'text' && typeof part.text === 'string')
                  .map((part) => part.text!)
                  .join('')
              : JSON.stringify(content ?? '')
        emit(`Handled queued: ${text}`)
      },
    })
    cleanups.push(model.close)

    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, model.url, 'stand-in', 'openai', 'stand-in-key')
    await page.getByTestId('toolbar-chat').click()
    await expect.poll(() => page.getByTestId('chat-model').inputValue()).toBe('standin/stand-in')

    // Start the first turn and hold it open.
    await page.getByTestId('chat-input').fill('First task')
    await page.getByTestId('chat-input').press('Enter')
    await page.getByText('Working on the first task…').waitFor()
    await expect.poll(() => page.getByTestId('chat-send').textContent()).toBe('Queue')

    // Queue the first follow-up: dock appears pinned between transcript and composer with a nearby Steer button.
    await page.getByTestId('chat-input').fill('Follow-up one')
    await page.getByTestId('chat-input').press('Enter')

    const queuedDock = page.getByTestId('chat-queued')
    await queuedDock.waitFor()
    const queuedItems = queuedDock.getByTestId('chat-queued-item')
    await expect.poll(() => queuedItems.count()).toBe(1)

    const transcriptBox = await page.getByTestId('chat-transcript').boundingBox()
    const dockBox1 = await queuedDock.boundingBox()
    const composerBox = await page.getByTestId('chat-composer').boundingBox()
    const firstItemBox1 = await queuedItems.nth(0).boundingBox()
    const steerBtnBox = await queuedItems.nth(0).getByTestId('chat-queued-steer').boundingBox()
    expect(transcriptBox).not.toBeNull()
    expect(dockBox1).not.toBeNull()
    expect(composerBox).not.toBeNull()
    expect(firstItemBox1).not.toBeNull()
    expect(steerBtnBox).not.toBeNull()
    expect(dockBox1!.y).toBeGreaterThanOrEqual(transcriptBox!.y + transcriptBox!.height - 2)
    expect(dockBox1!.y + dockBox1!.height).toBeLessThanOrEqual(composerBox!.y + 2)
    expect(steerBtnBox!.x).toBeGreaterThan(firstItemBox1!.x)

    // Queue a second follow-up: the dock stays pinned at the bottom while "Follow-up one" moves up the page.
    await page.getByTestId('chat-input').fill('Follow-up two')
    await page.getByTestId('chat-input').press('Enter')
    await expect.poll(() => queuedItems.count()).toBe(2)

    const firstItemBox2 = await queuedItems.nth(0).boundingBox()
    const secondItemBox = await queuedItems.nth(1).boundingBox()
    expect(firstItemBox2).not.toBeNull()
    expect(secondItemBox).not.toBeNull()
    expect(firstItemBox2!.y).toBeLessThan(firstItemBox1!.y)
    expect(secondItemBox!.y).toBeGreaterThan(firstItemBox2!.y)
    await app.screenshot('agent-chat-queued-messages')

    // Remove the second queued message before it runs.
    await queuedItems.nth(1).getByTestId('chat-queued-remove').click()
    await expect.poll(() => queuedItems.count()).toBe(1)

    // Releasing the first turn automatically runs "Follow-up one" and clears the queued dock.
    releaseFirst()
    await page.getByText('Handled queued: Follow-up one').waitFor()
    await page.getByTestId('chat-stop').waitFor({ state: 'detached' })
    await queuedDock.waitFor({ state: 'detached' })
    expect(model.requests.length).toBe(2)
    const userTexts = await page.getByTestId('chat-user').allTextContents()
    expect(userTexts.some((t) => t.includes('Follow-up one'))).toBe(true)
    expect(userTexts.some((t) => t.includes('Follow-up two'))).toBe(false)
  })

  test('steers an active run with a queued message via its Steer button', async () => {
    const model = await standInAgentModel()
    cleanups.push(model.close)

    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, model.url, 'stand-in', 'openai', 'stand-in-key')
    await page.getByTestId('toolbar-chat').click()
    await expect.poll(() => page.getByTestId('chat-model').inputValue()).toBe('standin/stand-in')

    // Start a tool-calling turn that pauses on approval.
    await page.getByTestId('chat-input').fill('What does echo print?')
    await page.getByTestId('chat-input').press('Enter')
    await page.getByTestId('chat-approval').waitFor()

    // Queue two follow-up messages while waiting for approval.
    await page.getByTestId('chat-input').fill('Wait for later')
    await page.getByTestId('chat-input').press('Enter')
    await page.getByTestId('chat-input').fill('Steer me now')
    await page.getByTestId('chat-input').press('Enter')

    const queuedItems = page.getByTestId('chat-queued-item')
    await expect.poll(() => queuedItems.count()).toBe(2)

    // Steer the second queued message immediately.
    const steerTarget = queuedItems.filter({ hasText: 'Steer me now' })
    await steerTarget.getByTestId('chat-queued-steer').click()
    await expect.poll(() => steerTarget.getAttribute('data-steering')).toBe('true')
    expect(await steerTarget.getByTestId('chat-queued-steer').textContent()).toContain('Steering…')
    await app.screenshot('agent-chat-queued-steering')

    // Allowing the waiting tool finishes the step and delivers the steered message right away, before "Wait for later".
    await page.getByTestId('chat-allow').click()
    await page.getByTestId('chat-stop').waitFor({ state: 'detached' })
    await page.getByTestId('chat-queued').waitFor({ state: 'detached' })

    const userTexts = await page.getByTestId('chat-user').allTextContents()
    expect(userTexts.length).toBeGreaterThanOrEqual(3)
    const steerIdx = userTexts.findIndex((t) => t.includes('Steer me now'))
    const laterIdx = userTexts.findIndex((t) => t.includes('Wait for later'))
    expect(steerIdx).toBeGreaterThan(0)
    expect(laterIdx).toBeGreaterThan(steerIdx)

    // Confirm the steered message was included in the model request immediately following the tool execution.
    expect(model.requests.length).toBeGreaterThanOrEqual(3)
    expect(JSON.stringify(model.requests[1])).toContain('Steer me now')
    expect(JSON.stringify(model.requests[2])).toContain('Wait for later')
  })

  test('explains pending changes and commits in new auto-sent agent chats', async () => {
    const model = await standInAgentModel({
      streamText: async (emit, request) => {
        const lastUser = [...request.messages].reverse().find((m) => m.role === 'user')
        const content = typeof lastUser?.content === 'string' ? lastUser.content : JSON.stringify(lastUser?.content ?? '')
        if (content.includes('pending uncommitted changes')) {
          emit('Pending changes update `notes.txt` with WIP notes.')
        } else if (content.includes('Explain commit')) {
          emit('This commit creates `README.md` for the repository.')
        } else {
          emit('Done.')
        }
      },
    })
    cleanups.push(model.close)

    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('Initial commit', '2026-11-01T10:00:00Z')
    })

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, model.url, 'stand-in', 'openai', 'stand-in-key')

    // 1. When working directory is clean, Explain button on pending changes panel is disabled.
    await page.keyboard.press('ControlOrMeta+k')
    await page.getByTestId('commit-panel').waitFor()
    const explainChangesBtn = page.getByTestId('explain-changes')
    await explainChangesBtn.waitFor()
    expect(await explainChangesBtn.isDisabled()).toBe(true)

    // 2. Make an uncommitted change -> Explain button enables and opens a new auto-sent chat with worktree context.
    await fixture.write('notes.txt', 'hello pending change\n')
    await expect.poll(() => explainChangesBtn.isDisabled()).toBe(false)

    await explainChangesBtn.click()
    await page.getByTestId('chat-panel').waitFor()
    await page.getByTestId('chat-user').locator('[data-context-kind="worktree"]').waitFor()
    expect(await page.getByTestId('chat-user').first().textContent()).toContain('Explain the pending uncommitted changes')
    await page.getByTestId('chat-assistant').getByText(/Pending changes update/).waitFor()
    await page.getByTestId('chat-stop').waitFor({ state: 'detached' })

    expect(model.requests.length).toBe(1)
    const pendingReq = JSON.stringify(model.requests[0])
    expect(pendingReq).toContain('<git-context kind=\\"worktree\\"')
    expect(pendingReq).toContain('notes.txt')

    // 3. While that chat is still open, clicking Explain on a commit starts a brand-new chat session.
    await page.getByTestId('graph-row').first().click()
    await page.getByTestId('commit-details').waitFor()
    await page.getByTestId('explain-commit').click()

    await page.getByTestId('chat-user').locator('[data-context-kind="commit"]').waitFor()
    await page.getByTestId('chat-assistant').getByText(/This commit creates/).waitFor()
    await page.getByTestId('chat-stop').waitFor({ state: 'detached' })

    // The new session has only the commit explain turn, not the previous pending-changes turn.
    expect(await page.getByTestId('chat-user').count()).toBe(1)
    expect(await page.getByTestId('chat-user').textContent()).toContain('Explain commit')
    expect(model.requests.length).toBe(2)

    // 4. Closing and reopening chat does not re-send the explain prompt.
    await page.getByTestId('chat-close').click()
    await page.getByTestId('chat-panel').waitFor({ state: 'detached' })
    await page.getByTestId('toolbar-chat').click()
    await page.getByTestId('chat-panel').waitFor()
    await page.getByTestId('chat-assistant').getByText(/This commit creates/).waitFor()
    expect(model.requests.length).toBe(2)
  })

  test('restricts tools in read-only mode, denies pending calls, and persists per profile', { timeout: 90_000 }, async () => {
    const model = await standInAgentModel({
      streamText: async (emit, request) => {
        if (request.index === 0) {
          emit('Read-only answer.')
        } else {
          emit('Answered after switching mode.')
        }
      },
    })
    cleanups.push(model.close)

    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    const profileDir = fixture.path('profile-data')
    const otherProfileDir = fixture.path('other-profile-data')
    await fs.mkdir(profileDir, { recursive: true })
    await fs.mkdir(otherProfileDir, { recursive: true })

    app = await launchApp({ openPath: fixture.dir, userDataDir: profileDir })
    let { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, model.url, 'stand-in', 'openai', 'stand-in-key')
    await page.getByTestId('toolbar-chat').click()
    await expect.poll(() => page.getByTestId('chat-model').inputValue()).toBe('standin/stand-in')

    // 1. Select Read-only mode: only read-only tools are sent in the model request.
    await page.getByRole('radio', { name: 'Read-only' }).click()
    expect(await page.getByRole('radio', { name: 'Read-only' }).getAttribute('aria-checked')).toBe('true')
    await page.getByText(/Read-only mode is on/).waitFor()

    await page.getByTestId('chat-input').fill('Explain the README')
    await page.getByTestId('chat-input').press('Enter')
    await page.getByText('Read-only answer.').waitFor()
    await page.getByTestId('chat-stop').waitFor({ state: 'detached' })

    const req1 = model.requests[0] as {
      messages?: Array<{ role: string; content?: unknown }>
      tools?: Array<{ function?: { name?: string }; name?: string }>
    }
    const req1ToolNames = (req1.tools ?? []).map((t) => t.function?.name ?? t.name).sort()
    expect(req1ToolNames).toEqual(['find', 'git', 'grep', 'ls', 'read'])
    expect(req1ToolNames).not.toContain('bash')
    expect(req1ToolNames).not.toContain('powershell')
    expect(req1ToolNames).not.toContain('edit')
    expect(req1ToolNames).not.toContain('write')
    expect(JSON.stringify(req1.messages?.[0])).toContain('Read-only mode is active')

    // 2. Switch to Full access on the same session: write/shell tools are restored on the next turn.
    await page.getByRole('radio', { name: 'Full access' }).click()
    await page.getByTestId('chat-input').fill('Now coding tools are back')
    await page.getByTestId('chat-input').press('Enter')
    await page.getByText('Answered after switching mode.').waitFor()
    await page.getByTestId('chat-stop').waitFor({ state: 'detached' })

    const req2 = model.requests[1] as {
      tools?: Array<{ function?: { name?: string }; name?: string }>
    }
    const req2ToolNames = (req2.tools ?? []).map((t) => t.function?.name ?? t.name).sort()
    const expectedShell = process.platform === 'win32' ? 'powershell' : 'bash'
    expect(req2ToolNames).toEqual(['edit', 'read', 'write', expectedShell].sort())

    // 3. Switching to Read-only while an Ask approval is pending denies it immediately.
    const approvalModel = await standInAgentModel()
    cleanups.push(approvalModel.close)
    await configureAi(page, approvalModel.url, 'stand-in', 'openai', 'stand-in-key')
    await page.getByRole('radio', { name: 'Ask' }).click()
    await page.getByTestId('chat-new').click()
    await page.getByTestId('chat-input').fill('Try running bash')
    await page.getByTestId('chat-input').press('Enter')
    await page.getByTestId('chat-approval').waitFor()

    await page.getByRole('radio', { name: 'Read-only' }).click()
    await page.getByTestId('chat-approval').waitFor({ state: 'detached' })
    await page.getByTestId('chat-stop').waitFor({ state: 'detached' })
    expect(await page.getByTestId('chat-tool').textContent()).toContain('denied')

    // 4. Setting is reflected in Preferences > Agents and persisted in this profile's settings.json.
    await page.getByRole('tablist', { name: 'Open repositories' }).getByRole('button', { name: 'Preferences', exact: true }).click()
    await page.getByTestId('preferences').waitFor()
    await page.locator('.og-pref__nav').getByRole('button', { name: 'Agents', exact: true }).click()
    const prefGroup = page.getByRole('radiogroup', { name: 'Agent chat tool access' })
    expect(await prefGroup.getByRole('radio', { name: 'Read-only' }).getAttribute('aria-checked')).toBe('true')

    const persistedSettings = JSON.parse(await fs.readFile(path.join(profileDir, 'settings.json'), 'utf8')) as {
      agents?: { chatAccess?: string }
    }
    expect(persistedSettings.agents?.chatAccess).toBe('readonly')

    // 5. Relaunching in the same profile keeps Read-only active; another profile defaults to Ask.
    await app.close()
    app = null
    await releaseDataFolder(profileDir)

    app = await launchApp({ openPath: fixture.dir, userDataDir: profileDir })
    page = app.page
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('toolbar-chat').click()
    await page.getByTestId('agent-chat').waitFor()
    expect(await page.getByRole('radio', { name: 'Read-only' }).getAttribute('aria-checked')).toBe('true')

    await app.close()
    app = null
    await releaseDataFolder(profileDir)

    app = await launchApp({ openPath: fixture.dir, userDataDir: otherProfileDir })
    page = app.page
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('toolbar-chat').click()
    await page.getByTestId('agent-chat').waitFor()
    expect(await page.getByRole('radio', { name: 'Ask' }).getAttribute('aria-checked')).toBe('true')
    expect(await page.getByRole('radio', { name: 'Read-only' }).getAttribute('aria-checked')).toBe('false')
  })

  test('opens a full-size preview for pending, queued, and sent chat images with zoom and navigation', async () => {
    const model = await standInAgentModel()
    cleanups.push(model.close)
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })

    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-chat-preview-'))
    cleanups.push(() => fs.rm(outside, { recursive: true, force: true }))
    const tallShot = path.join(outside, 'tall-screenshot.png')
    const wideShot = path.join(outside, 'wide-screenshot.png')
    const notesFile = path.join(outside, 'notes.txt')
    await fs.writeFile(tallShot, makePng(360, 1400, [48, 128, 224, 255]))
    await fs.writeFile(wideShot, makePng(800, 500, [224, 112, 64, 255]))
    await fs.writeFile(notesFile, 'notes\n', 'utf8')

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, model.url, 'stand-in', 'openai', 'stand-in-key', { images: true })
    await page.getByTestId('toolbar-chat').click()
    await page.getByTestId('agent-chat').waitFor()
    await expect.poll(() => page.getByTestId('chat-model').inputValue()).toBe('standin/stand-in')

    // 1. Pending attachments in the composer open in the lightbox with navigation, removal, and Escape handling.
    await page.getByTestId('chat-file-input').setInputFiles([tallShot, wideShot, notesFile])
    const pendingAttachments = page.getByTestId('chat-attachments')
    await expect.poll(() => pendingAttachments.locator('.og-chat__chip').count()).toBe(3)
    expect(await pendingAttachments.getByTestId('chat-attachment-preview').count()).toBe(2)

    await pendingAttachments.getByTestId('chat-attachment-preview').first().click()
    const preview = page.getByTestId('image-preview-modal')
    await preview.waitFor()
    expect(await preview.getByTestId('image-preview-name').innerText()).toBe('tall-screenshot.png')
    expect(await preview.getByTestId('image-preview-detail').innerText()).toBe(tallShot)
    expect(await preview.getByTestId('image-preview-counter').innerText()).toBe('1 / 2')
    await expect.poll(() => preview.getByTestId('image-preview-img').getAttribute('src')).toMatch(/^blob:/)
    await expect.poll(() => preview.getByTestId('image-preview-dimensions').innerText()).toBe('360 × 1400')

    await page.keyboard.press('ArrowRight')
    await expect.poll(() => preview.getByTestId('image-preview-counter').innerText()).toBe('2 / 2')
    expect(await preview.getByTestId('image-preview-name').innerText()).toBe('wide-screenshot.png')
    await preview.getByTestId('image-preview-prev').click()
    await expect.poll(() => preview.getByTestId('image-preview-counter').innerText()).toBe('1 / 2')
    expect(await preview.getByTestId('image-preview-name').innerText()).toBe('tall-screenshot.png')

    // Removing a pending image advances the preview and updates the composer chips.
    await preview.getByTestId('image-preview-remove').click()
    await expect.poll(() => preview.getByTestId('image-preview-name').innerText()).toBe('wide-screenshot.png')
    expect(await preview.getByTestId('image-preview-counter').count()).toBe(0)
    expect(await pendingAttachments.locator('.og-chat__chip').count()).toBe(2)
    expect(await pendingAttachments.getByTestId('chat-attachment-preview').count()).toBe(1)

    // Escape closes only the preview modal, leaving the chat panel and remaining attachments intact.
    await page.keyboard.press('Escape')
    await preview.waitFor({ state: 'detached' })
    expect(await page.getByTestId('agent-chat').isVisible()).toBe(true)

    // Re-attach the tall screenshot alongside the wide one and send the message.
    await page.getByRole('button', { name: 'Take off wide-screenshot.png' }).click()
    await page.getByTestId('chat-file-input').setInputFiles([tallShot, wideShot])
    await expect.poll(() => pendingAttachments.getByTestId('chat-attachment-preview').count()).toBe(2)
    await page.getByTestId('chat-input').fill('Compare these screenshots')
    await page.getByTestId('chat-input').press('Enter')

    // 2. Sent user message images open full-size with 100% zoom and scrolling.
    const sentUser = page.getByTestId('chat-user').first()
    await sentUser.getByTestId('chat-message-image-preview').first().waitFor()
    expect(await sentUser.getByTestId('chat-message-image-preview').count()).toBe(2)

    await sentUser.getByTestId('chat-message-image-preview').first().click()
    await preview.waitFor()
    expect(await preview.getByTestId('image-preview-name').innerText()).toBe('tall-screenshot.png')
    expect(await preview.getByTestId('image-preview-counter').innerText()).toBe('1 / 2')
    expect(await preview.getByTestId('image-preview-remove').count()).toBe(0)
    await expect.poll(() => preview.getByTestId('image-preview-dimensions').innerText()).toBe('360 × 1400')
    await expect.poll(() => preview.getByTestId('image-preview-zoom-readout').innerText()).toMatch(/^Fit \(\d+%\)$/)

    // Switching to 100% renders the full 360x1400 screenshot and makes the stage scrollable.
    await preview.getByTestId('image-preview-zoom-actual').click()
    await expect.poll(() => preview.getByTestId('image-preview-zoom-readout').innerText()).toBe('100%')
    const imgBox = await preview.getByTestId('image-preview-img').boundingBox()
    expect(imgBox).not.toBeNull()
    expect(Math.round(imgBox!.width)).toBe(360)
    expect(Math.round(imgBox!.height)).toBe(1400)
    await expect
      .poll(() => preview.getByTestId('image-preview-stage').evaluate((el: HTMLElement) => el.scrollHeight > el.clientHeight))
      .toBe(true)

    // Returning to Fit and toggling via clicking the image, then navigating to the second image resets zoom to Fit.
    await preview.getByTestId('image-preview-zoom-fit').click()
    await expect.poll(() => preview.getByTestId('image-preview-zoom-readout').innerText()).toMatch(/^Fit \(\d+%\)$/)
    await preview.getByTestId('image-preview-img').click()
    await expect.poll(() => preview.getByTestId('image-preview-zoom-readout').innerText()).toBe('100%')

    await page.keyboard.press('ArrowRight')
    await expect.poll(() => preview.getByTestId('image-preview-counter').innerText()).toBe('2 / 2')
    expect(await preview.getByTestId('image-preview-name').innerText()).toBe('wide-screenshot.png')
    await expect.poll(() => preview.getByTestId('image-preview-dimensions').innerText()).toBe('800 × 500')

    // 3. Backdrop click closes only the preview modal.
    await preview.click({ position: { x: 8, y: 8 } })
    await preview.waitFor({ state: 'detached' })
    expect(await page.getByTestId('agent-chat').isVisible()).toBe(true)

    // 4. Queued message images can also be previewed before the queued turn executes.
    await page.getByTestId('chat-approval').waitFor()
    await page.getByTestId('chat-file-input').setInputFiles([wideShot])
    await pendingAttachments.getByTestId('chat-attachment-preview').waitFor()
    await page.getByTestId('chat-input').fill('Check queued screenshot')
    await page.getByTestId('chat-input').press('Enter')

    const queuedDock = page.getByTestId('chat-queued')
    await queuedDock.waitFor()
    await queuedDock.getByTestId('chat-message-image-preview').click()
    await preview.waitFor()
    expect(await preview.getByTestId('image-preview-name').innerText()).toBe('wide-screenshot.png')
    await expect.poll(() => preview.getByTestId('image-preview-dimensions').innerText()).toBe('800 × 500')
    await page.keyboard.press('Escape')
    await preview.waitFor({ state: 'detached' })

    await page.getByTestId('chat-deny').click()
    await page.getByTestId('chat-stop').waitFor({ state: 'detached' })
  })

  test('pins a diff snippet as a one-shot attachment, empties the bar on send, and renders the chip on the message', async () => {
    const model = await standInAgentModel({ streamText: async (emit) => emit('Checked the snippet.') })
    cleanups.push(model.close)

    let commitSha = ''
    const fixture = await createFixture(async (f) => {
      await f.write(
        'app/auth.ts',
        [
          'export function verifyToken(token: string) {',
          '  return false',
          '}',
          '',
        ].join('\n'),
      )
      f.commit('Initial auth', '2026-11-01T09:00:00Z')

      await f.write(
        'app/auth.ts',
        [
          'export function verifyToken(token: string) {',
          '  return token.startsWith("ok_")',
          '}',
          '',
        ].join('\n'),
      )
      commitSha = f.commit('Check token prefix', '2026-11-01T10:00:00Z')
    })

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, model.url, 'stand-in', 'openai', 'stand-in-key')

    await page.getByTestId('graph-row').filter({ hasText: 'Check token prefix' }).click()
    await page.getByTestId('commit-details').waitFor()
    await page.getByTestId('commit-details').locator('[data-file="app/auth.ts"]').click()
    await page.getByTestId('close-commit').click()
    const diff = page.getByTestId('diff-view')
    await diff.waitFor()

    await diff.locator('.og-diff__code[data-line-type="insert"]', { hasText: 'token.startsWith' }).click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Add to chat', exact: true }).click()

    await page.getByTestId('chat-panel').waitFor()
    const contextSection = page.getByTestId('chat-context')
    await contextSection.waitFor()
    expect(await contextSection.locator('.og-chat__context-label').textContent()).toContain('Attachments')
    expect(await contextSection.locator('.og-chat__context-count').textContent()).toBe('1')
    const pendingChip = contextSection.locator('[data-context-kind="diff"]')
    await pendingChip.waitFor()
    expect(await pendingChip.textContent()).toContain(`auth.ts:2 @${commitSha.slice(0, 7)}`)

    await page.getByTestId('chat-input').fill('Review this diff snippet')
    await page.getByTestId('chat-input').press('Enter')

    await expect.poll(() => page.getByTestId('chat-context').count()).toBe(0)
    const messageChip = page.getByTestId('chat-user').first().locator('[data-context-kind="diff"]')
    await messageChip.waitFor()
    expect(await messageChip.textContent()).toContain(`auth.ts:2 @${commitSha.slice(0, 7)}`)

    await expect.poll(() => model.requests.length).toBe(1)
    await page.getByTestId('chat-stop').waitFor({ state: 'detached' })
    expect(JSON.stringify(model.requests[0])).toContain('<git-context kind=\\"diff\\"')
  })

  test('persists profile-level reasoning effort across new chats and restarts, preserves across non-reasoning model toggle, and isolates profiles', async () => {
    const model = await standInAgentModel({ streamText: async (emit) => emit('Reasoned reply.') })
    cleanups.push(model.close)

    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      await fs.mkdir(f.path('user-data-a'), { recursive: true })
      await fs.mkdir(f.path('user-data-b'), { recursive: true })
    })
    const userDataDirA = fixture.path('user-data-a')
    const userDataDirB = fixture.path('user-data-b')

    app = await launchApp({ openPath: fixture.dir, userDataDir: userDataDirA })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()

    const configureProfile = async (targetPage: typeof page) => {
      const saved = await targetPage.evaluate(
        (baseUrl) =>
          window.opengit.invoke('app.updateSettings', [
            {
              ai: {
                providers: [
                  {
                    id: 'standin',
                    name: 'Stand-in',
                    kind: 'custom',
                    enabled: true,
                    api: 'openai-completions',
                    baseUrl,
                    apiKey: 'stand-in-key',
                    models: [
                      { id: 'thinker', name: 'Thinker', images: true, reasoning: true },
                      { id: 'plain', name: 'Plain', images: true, reasoning: false },
                    ],
                  },
                ],
                defaultModel: { provider: 'standin', id: 'thinker' },
                chatModel: null,
                reasoningEffort: 'low',
              },
            },
          ]),
        model.url,
      )
      expect(saved).toMatchObject({ ok: true })
    }

    await configureProfile(page)
    await page.getByTestId('toolbar-chat').click()
    await page.getByTestId('agent-chat').waitFor()

    const modelSelect = page.getByTestId('chat-model')
    const reasoningSelect = page.getByTestId('chat-reasoning')
    await expect.poll(() => modelSelect.inputValue()).toBe('standin/thinker')
    await reasoningSelect.waitFor()
    await expect.poll(() => reasoningSelect.inputValue()).toBe('low')

    // Selecting a level in a draft persists across New chat without resetting.
    await reasoningSelect.selectOption('high')
    await expect.poll(() => reasoningSelect.inputValue()).toBe('high')
    await page.getByTestId('chat-new').click()
    await expect.poll(() => reasoningSelect.inputValue()).toBe('high')

    // Toggling to a non-reasoning model hides the selector; toggling back restores 'high'.
    await modelSelect.selectOption('standin/plain')
    await reasoningSelect.waitFor({ state: 'detached' })
    await modelSelect.selectOption('standin/thinker')
    await reasoningSelect.waitFor()
    await expect.poll(() => reasoningSelect.inputValue()).toBe('high')

    await page.getByTestId('chat-input').fill('First reasoning check')
    await page.getByTestId('chat-input').press('Enter')
    await page.getByTestId('chat-assistant').last().getByText('Reasoned reply.').waitFor()
    await page.getByTestId('chat-stop').waitFor({ state: 'detached' })
    expect((model.requests[0] as { reasoning_effort?: unknown }).reasoning_effort).toBe('high')

    // Changing reasoning effort in a committed session updates subsequent turns and persists profile-wide.
    await reasoningSelect.selectOption('minimal')
    await expect.poll(() => reasoningSelect.inputValue()).toBe('minimal')
    await page.getByTestId('chat-input').fill('Second reasoning check')
    await page.getByTestId('chat-input').press('Enter')
    await page.getByTestId('chat-assistant').nth(1).getByText('Reasoned reply.').waitFor()
    await page.getByTestId('chat-stop').waitFor({ state: 'detached' })
    expect((model.requests[1] as { reasoning_effort?: unknown }).reasoning_effort).toBe('minimal')

    // Confirm ai.chatReasoningEffort is stored separately from ai.reasoningEffort.
    const storedA = await page.evaluate(() =>
      window.opengit.invoke<{ ai: { reasoningEffort?: string; chatReasoningEffort?: string } }>('app.getSettings', []),
    )
    expect(storedA).toMatchObject({ ok: true, value: { ai: { reasoningEffort: 'low', chatReasoningEffort: 'minimal' } } })

    // Restart profile A: both a fresh draft chat and reopening the committed session show 'minimal'.
    await app.close()
    app = null
    app = await launchApp({ openPath: fixture.dir, userDataDir: userDataDirA })
    await app.page.getByTestId('repo-view').waitFor()
    await app.page.getByTestId('toolbar-chat').click()
    await app.page.getByTestId('agent-chat').waitFor()
    await expect.poll(() => app!.page.getByTestId('chat-reasoning').inputValue()).toBe('minimal')
    await app.page.getByTestId('chat-session-item').first().click()
    await expect.poll(() => app!.page.getByTestId('chat-reasoning').inputValue()).toBe('minimal')

    // Switch to profile B: starts independently at its own default ('low') and persists its own choice ('xhigh' clamped or 'high').
    await app.close()
    app = null
    app = await launchApp({ openPath: fixture.dir, userDataDir: userDataDirB })
    await app.page.getByTestId('repo-view').waitFor()
    await configureProfile(app.page)
    await app.page.getByTestId('toolbar-chat').click()
    await app.page.getByTestId('agent-chat').waitFor()
    await expect.poll(() => app!.page.getByTestId('chat-reasoning').inputValue()).toBe('low')
    await app.page.getByTestId('chat-reasoning').selectOption('medium')
    await expect.poll(() => app!.page.getByTestId('chat-reasoning').inputValue()).toBe('medium')
    const storedB = await app.page.evaluate(() =>
      window.opengit.invoke<{ ai: { reasoningEffort?: string; chatReasoningEffort?: string } }>('app.getSettings', []),
    )
    expect(storedB).toMatchObject({ ok: true, value: { ai: { reasoningEffort: 'low', chatReasoningEffort: 'medium' } } })

    // Confirm profile A remained untouched at 'minimal'.
    await app.close()
    app = null
    app = await launchApp({ openPath: fixture.dir, userDataDir: userDataDirA })
    await app.page.getByTestId('repo-view').waitFor()
    await app.page.getByTestId('toolbar-chat').click()
    await app.page.getByTestId('agent-chat').waitFor()
    await expect.poll(() => app!.page.getByTestId('chat-reasoning').inputValue()).toBe('minimal')
  })

  test('shows checkout chip in header, runs/forks explicitly in opengit.defaultBranch checkout, and preserves detached sessions on worktree removal with running-session warning', async () => {
    const slowTurn: { release: (() => void) | null } = { release: null }
    const model = await standInAgentModel({
      streamText: async (emit, body) => {
        const text = JSON.stringify(body)
        if (text.includes('HOLD_SLOW_TURN')) {
          emit('Working on slow task…')
          await new Promise<void>((resolve) => {
            slowTurn.release = resolve
          })
          emit(' finished.')
          return
        }
        emit('Preserved design analysis response.')
      },
    })
    cleanups.push(async () => {
      slowTurn.release?.()
      await model.close()
    })

    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# checkout visibility demo\n')
      f.commit('Initial commit', '2026-12-01T10:00:00Z')
      // Configure develop as the default branch override and check it out in the main checkout.
      f.git(['checkout', '-b', 'develop'])
      f.git(['config', '--local', 'opengit.defaultBranch', 'develop'])
      // Create a linked worktree on a feature branch.
      f.git(['worktree', 'add', '-b', 'feat/ephemeral', f.path('wt-ephemeral')])
    })

    const realMain = await fs.realpath(fixture.dir)
    const realWt = await fs.realpath(fixture.path('wt-ephemeral'))

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, model.url, 'stand-in', 'openai', 'stand-in-key')
    await page.getByTestId('toolbar-chat').click()
    await page.getByTestId('agent-chat').waitFor()
    await expect.poll(() => page.getByTestId('chat-model').inputValue()).toBe('standin/stand-in')

    // 1. Main checkout header chip displays branch, "main checkout", and full path tooltip; no redundant default-branch action.
    const chip = page.getByTestId('chat-checkout-chip')
    await expect.poll(() => chip.textContent()).toContain('develop')
    await expect.poll(() => chip.textContent()).toContain('main checkout')
    expect(await chip.getAttribute('data-checkout-kind')).toBe('main')
    expect(await chip.getAttribute('data-tip')).toContain(realMain)
    expect(await page.getByTestId('chat-default-branch-action').count()).toBe(0)

    // 2. Switch to the linked worktree and verify header chip + explicit "Run in develop" action (honoring opengit.defaultBranch).
    await ensureSectionOpen(page, 'worktrees')
    const wtRow = page.locator(`[data-section="worktrees"] [data-worktree="${realWt}"]`)
    await wtRow.click()
    await expect.poll(() => wtRow.getAttribute('class')).toContain('og-ref--current')
    await page.getByTestId('toolbar-chat').click()
    await page.getByTestId('agent-chat').waitFor()
    await expect.poll(() => chip.textContent()).toContain('feat/ephemeral')
    await expect.poll(() => chip.textContent()).toContain('worktree')
    expect(await chip.getAttribute('data-checkout-kind')).toBe('worktree')
    expect(await chip.getAttribute('data-tip')).toContain(realWt)

    const defaultAction = page.getByTestId('chat-default-branch-action')
    await defaultAction.waitFor()
    await expect.poll(() => defaultAction.textContent()).toContain('Run in develop')

    // Clicking "Run in develop" explicitly opens the default-branch checkout for a new chat.
    await defaultAction.click()
    await expect.poll(() => chip.textContent()).toContain('develop')
    await expect.poll(() => chip.textContent()).toContain('main checkout')

    // 3. Return to the linked worktree and start a chat; it stays scoped to the worktree (never implicitly retargeted).
    await ensureSectionOpen(page, 'worktrees')
    await wtRow.click()
    await expect.poll(() => wtRow.getAttribute('class')).toContain('og-ref--current')
    await expect.poll(() => chip.textContent()).toContain('feat/ephemeral')

    await page.getByTestId('chat-input').fill('Architecture review for ephemeral feature')
    await page.getByTestId('chat-input').press('Enter')
    await page.getByText('Preserved design analysis response.').waitFor()
    await page.getByTestId('chat-stop').waitFor({ state: 'detached' })

    // With an open committed session in the worktree, the header action becomes "Fork to develop".
    await expect.poll(() => defaultAction.textContent()).toContain('Fork to develop')
    await defaultAction.click()
    await expect.poll(() => chip.textContent()).toContain('develop')
    await expect.poll(() => chip.textContent()).toContain('main checkout')
    await page.getByText('Preserved design analysis response.').waitFor()
    await expect.poll(() => page.getByTestId('chat-session-switcher').textContent()).toContain('(fork)')

    // 4. Switch back to the worktree, start a running chat turn, and remove the worktree -> warning appears and session is preserved.
    await ensureSectionOpen(page, 'worktrees')
    await wtRow.click()
    await expect.poll(() => wtRow.getAttribute('class')).toContain('og-ref--current')
    await expect.poll(() => chip.textContent()).toContain('feat/ephemeral')

    await page.getByTestId('chat-input').fill('HOLD_SLOW_TURN while removing')
    await page.getByTestId('chat-input').press('Enter')
    await page.getByTestId('chat-stop').waitFor()

    // Right-click the linked worktree and choose "Remove worktree…".
    await wtRow.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Remove worktree…' }).click()
    const removeDialog = page.getByRole('dialog').filter({ hasText: 'Remove the worktree' })
    await removeDialog.waitFor()
    // Existing running-session warning is surfaced.
    await expect.poll(() => removeDialog.textContent()).toContain('agent chat')

    // Confirm removal; release the slow stream in case abort races, then wait for switch back to main checkout.
    await removeDialog.getByRole('button', { name: 'Remove worktree' }).click()
    slowTurn.release?.()
    await removeDialog.waitFor({ state: 'detached' })
    await expect.poll(() => chip.textContent()).toContain('develop')
    await expect.poll(() => chip.textContent()).toContain('main checkout')

    // 5. Inspect Archived sessions under main checkout: the worktree's session is preserved as Detached with original branch.
    await page.getByTestId('chat-back-to-sessions').click()
    const homeList = page.getByTestId('chat-sessions-home')
    await homeList.waitFor()
    await page.getByTestId('chat-sessions-filter').click()
    await page.getByRole('menuitem', { name: /Archived/ }).click()

    const detachedRow = homeList.locator('[data-testid="chat-session-item"][data-detached="true"]')
    await expect.poll(() => detachedRow.count()).toBe(1)
    expect(await detachedRow.first().textContent()).toContain('feat/ephemeral')
    expect(await detachedRow.first().textContent()).toContain('Detached')

    // Open the detached session: transcript is readable, composer is replaced by read-only detached bar with Fork button.
    await detachedRow.first().click()
    await page.getByTestId('chat-detached-bar').waitFor()
    expect(await page.getByTestId('chat-detached-branch').textContent()).toContain('feat/ephemeral')
    await page.getByText('Preserved design analysis response.').waitFor()
    expect(await page.getByTestId('chat-composer').count()).toBe(0)

    // Fork the detached session into a live checkout via the detached bar action.
    await page.getByTestId('chat-detached-fork').click()
    const forkDialog = page.getByRole('dialog').filter({ hasText: 'Fork detached session' })
    await forkDialog.waitFor()
    await page.getByLabel('Session name').fill('Continued after worktree removal')
    await forkDialog.getByRole('button', { name: 'Fork session' }).click()
    await forkDialog.waitFor({ state: 'detached' })

    // Forked session is live (composer visible) and retains the preserved transcript.
    await expect.poll(() => page.getByTestId('chat-session-switcher').textContent()).toContain('Continued after worktree removal')
    await page.getByTestId('chat-composer').waitFor()
    await page.getByText('Preserved design analysis response.').waitFor()
  })

  test('sends opted-in xhigh and max on custom models and clamps without overwriting saved chatReasoningEffort', async () => {
    const model = await standInAgentModel({ streamText: async (emit) => emit('Extended effort reply.') })
    cleanups.push(model.close)

    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()

    const saved = await page.evaluate(
      (baseUrl) =>
        window.opengit.invoke('app.updateSettings', [
          {
            ai: {
              providers: [
                {
                  id: 'standin',
                  name: 'Stand-in',
                  kind: 'custom',
                  enabled: true,
                  api: 'openai-completions',
                  baseUrl,
                  apiKey: 'stand-in-key',
                  models: [
                    {
                      id: 'ext-thinker',
                      name: 'Extended Thinker',
                      images: true,
                      reasoning: true,
                      reasoningLevels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
                    },
                    { id: 'std-thinker', name: 'Standard Thinker', images: true, reasoning: true },
                  ],
                },
              ],
              defaultModel: { provider: 'standin', id: 'ext-thinker' },
              chatModel: null,
              reasoningEffort: 'low',
            },
          },
        ]),
      model.url,
    )
    expect(saved).toMatchObject({ ok: true })

    await page.getByTestId('toolbar-chat').click()
    await page.getByTestId('agent-chat').waitFor()

    const modelSelect = page.getByTestId('chat-model')
    const reasoningSelect = page.getByTestId('chat-reasoning')
    await expect.poll(() => modelSelect.inputValue()).toBe('standin/ext-thinker')
    await reasoningSelect.waitFor()
    await expect
      .poll(() => reasoningSelect.locator('option').evaluateAll((opts) => opts.map((o) => (o as HTMLOptionElement).value)))
      .toEqual(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

    // Select xhigh and send.
    await reasoningSelect.selectOption('xhigh')
    await page.getByTestId('chat-input').fill('Test xhigh')
    await page.getByTestId('chat-input').press('Enter')
    await page.getByTestId('chat-assistant').last().getByText('Extended effort reply.').waitFor()
    await page.getByTestId('chat-stop').waitFor({ state: 'detached' })
    expect((model.requests[0] as { reasoning_effort?: unknown }).reasoning_effort).toBe('xhigh')

    // Select max and send.
    await reasoningSelect.selectOption('max')
    await page.getByTestId('chat-input').fill('Test max')
    await page.getByTestId('chat-input').press('Enter')
    await page.getByTestId('chat-assistant').nth(1).getByText('Extended effort reply.').waitFor()
    await page.getByTestId('chat-stop').waitFor({ state: 'detached' })
    expect((model.requests[1] as { reasoning_effort?: unknown }).reasoning_effort).toBe('max')

    // Switch to reasoning-only model: clamps selector & wire effort to high while preserving saved chatReasoningEffort ('max').
    await modelSelect.selectOption('standin/std-thinker')
    await expect.poll(() => reasoningSelect.inputValue()).toBe('high')
    await expect
      .poll(() => reasoningSelect.locator('option').evaluateAll((opts) => opts.map((o) => (o as HTMLOptionElement).value)))
      .toEqual(['off', 'minimal', 'low', 'medium', 'high'])
    await page.getByTestId('chat-input').fill('Test clamped')
    await page.getByTestId('chat-input').press('Enter')
    await page.getByTestId('chat-assistant').nth(2).getByText('Extended effort reply.').waitFor()
    await page.getByTestId('chat-stop').waitFor({ state: 'detached' })
    expect((model.requests[2] as { reasoning_effort?: unknown }).reasoning_effort).toBe('high')

    const persisted = await page.evaluate(() =>
      window.opengit.invoke<{ ai: { reasoningEffort?: string; chatReasoningEffort?: string } }>('app.getSettings', []),
    )
    expect(persisted).toMatchObject({ ok: true, value: { ai: { reasoningEffort: 'low', chatReasoningEffort: 'max' } } })

    // Switching back restores 'max'.
    await modelSelect.selectOption('standin/ext-thinker')
    await expect.poll(() => reasoningSelect.inputValue()).toBe('max')
  })

  test('displays the full tool call while waiting for approval, on hover tooltip, and when expanded with or without output', async () => {
    const longCommand =
      process.platform === 'win32'
        ? `Write-Output "prefix-${'a'.repeat(120)}-MIDDLE-${'b'.repeat(120)}-TAIL_OK_MARKER"`
        : `mkdir -p /tmp/opengit-tool-display-check && echo "prefix-${'a'.repeat(120)}-MIDDLE-${'b'.repeat(120)}-TAIL_OK_MARKER"`
    const model = await standInAgentModel({ command: longCommand })
    cleanups.push(model.close)

    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, model.url, 'stand-in', 'openai', 'stand-in-key')

    await page.getByTestId('toolbar-chat').click()
    await page.getByTestId('agent-chat').waitFor()
    await expect.poll(() => page.getByTestId('chat-model').inputValue()).toBe('standin/stand-in')

    await page.getByTestId('chat-input').fill('Run the long command')
    await page.getByTestId('chat-input').press('Enter')

    // While waiting for approval, the full command is automatically shown above approval buttons.
    await page.getByTestId('chat-approval').waitFor()
    const pendingCall = page.getByTestId('chat-tool-call')
    await pendingCall.waitFor()
    expect(await pendingCall.textContent()).toContain('TAIL_OK_MARKER')
    expect(await pendingCall.textContent()).toBe(longCommand)

    // After allowing and finishing, the call collapses and hovering the truncated summary shows a tooltip preview.
    await page.getByTestId('chat-allow').click()
    await page.getByTestId('chat-stop').waitFor({ state: 'detached' })
    expect(await page.getByTestId('chat-tool-call').count()).toBe(0)

    const summary = page.getByTestId('chat-tool-summary').first()
    await summary.hover()
    const tooltip = page.getByRole('tooltip')
    await tooltip.waitFor()
    expect(await tooltip.textContent()).toContain('TAIL_OK_MARKER')

    // Expanding shows both the complete command and the output in separate labelled sections.
    await page.getByTestId('chat-tool').first().getByRole('button').click()
    await page.getByTestId('chat-tool-call').waitFor()
    await page.getByTestId('chat-tool-output').waitFor()
    expect(await page.getByTestId('chat-tool-call').textContent()).toBe(longCommand)
    expect(await page.getByTestId('chat-tool-output').textContent()).toContain('TAIL_OK_MARKER')
    const toolText = await page.getByTestId('chat-tool').first().textContent()
    expect(toolText).toContain('Command')
    expect(toolText).toContain('Output')

    // Tooltip is suppressed once the full call is already visible inline.
    expect(await summary.getAttribute('data-tip')).toBeNull()
  })

  test('expanding a silent long tool call with no output still displays the full command', async () => {
    const silentCommand =
      process.platform === 'win32'
        ? `$x = "silent-${'s'.repeat(180)}-SILENT_END_MARKER"; if ($false) { Write-Output $x }`
        : `true # silent-${'s'.repeat(180)}-SILENT_END_MARKER`
    const model = await standInAgentModel({ command: silentCommand })
    cleanups.push(model.close)

    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, model.url, 'stand-in', 'openai', 'stand-in-key')

    await page.getByTestId('toolbar-chat').click()
    await page.getByTestId('agent-chat').waitFor()
    await expect.poll(() => page.getByTestId('chat-model').inputValue()).toBe('standin/stand-in')

    await page.getByTestId('chat-input').fill('Run silent command')
    await page.getByTestId('chat-input').press('Enter')
    await page.getByTestId('chat-approval').waitFor()
    await page.getByTestId('chat-allow').click()
    await page.getByTestId('chat-stop').waitFor({ state: 'detached' })

    // Expanding shows the full command even when the command produced no stdout.
    await page.getByTestId('chat-tool').first().getByRole('button').click()
    await page.getByTestId('chat-tool-call').waitFor()
    expect(await page.getByTestId('chat-tool-call').textContent()).toBe(silentCommand)
    expect(await page.getByTestId('chat-tool-output').textContent()).toContain('(no output)')
  })

  test('opens https links in Agent Chat via external opener and context menu while keeping file://, repo-relative, and unsafe links intact', async () => {
    const issueUrl = 'https://github.com/danyo1399/opengit/issues/202'
    const autoUrl = 'https://example.com/agent-autolink?ref=chat#section'
    const replyMarkdown = [
      `Check [OpenGit Issue #202](${issueUrl}) and ${autoUrl}.`,
      '',
      'Local [Report](file:///tmp/agent-report%201.html#L12) and repo [Guide](docs/guide.md).',
      '',
      'Inert [Blocked XSS](javascript:alert(1)) and [Unsupported Mail](mailto:dev@example.com).',
    ].join('\n')

    const model = await standInAgentModel({
      streamText: async (emit) => {
        emit(replyMarkdown)
      },
    })
    cleanups.push(model.close)

    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      await f.write('docs/guide.md', '# Guide\n\nRepo guide content.\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    app = await launchApp({ openPath: fixture.dir, mockClipboard: true })
    const { page, userDataDir } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, model.url, 'stand-in', 'openai', 'stand-in-key')

    await page.getByTestId('toolbar-chat').click()
    await page.getByTestId('agent-chat').waitFor()
    await expect.poll(() => page.getByTestId('chat-model').inputValue()).toBe('standin/stand-in')

    await page.getByTestId('chat-input').fill('Share the links')
    await page.getByTestId('chat-input').press('Enter')

    const assistant = page.getByTestId('chat-assistant').first()
    await assistant.getByRole('link', { name: 'OpenGit Issue #202' }).waitFor()
    await page.getByTestId('chat-stop').waitFor({ state: 'detached' })

    const openedLinksPath = path.join(userDataDir, 'opened-links.txt')
    const openedPathsPath = path.join(userDataDir, 'opened-paths.txt')
    const initialUrl = page.url()

    // 1. Left-click markdown https:// link -> exact URL recorded, app stays on same URL, no error toast.
    await assistant.getByRole('link', { name: 'OpenGit Issue #202' }).click()
    await expect
      .poll(() => fs.readFile(openedLinksPath, 'utf8').catch(() => ''))
      .toBe(`${issueUrl}\n`)
    expect(page.url()).toBe(initialUrl)
    expect(await page.locator('.og-toast--error').count()).toBe(0)

    // 2. Left-click autolink https:// URL -> appended cleanly without navigating in-app.
    await assistant.getByRole('link', { name: autoUrl }).click()
    await expect
      .poll(() => fs.readFile(openedLinksPath, 'utf8').catch(() => ''))
      .toBe(`${issueUrl}\n${autoUrl}\n`)
    expect(page.url()).toBe(initialUrl)
    expect(await page.locator('.og-toast--error').count()).toBe(0)

    // 3. Right-click https:// link -> Open link in browser uses the same robust path; Copy link URL copies URL.
    await assistant.getByRole('link', { name: 'OpenGit Issue #202' }).click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Open link in browser' }).waitFor()
    expect(await page.getByRole('menuitem', { name: 'Copy link URL' }).count()).toBe(1)
    expect(await page.getByRole('menuitem', { name: 'Copy message' }).count()).toBe(1)
    await page.getByRole('menuitem', { name: 'Open link in browser' }).click()
    await expect
      .poll(() => fs.readFile(openedLinksPath, 'utf8').catch(() => ''))
      .toBe(`${issueUrl}\n${autoUrl}\n${issueUrl}\n`)
    expect(page.url()).toBe(initialUrl)
    expect(await page.locator('.og-toast--error').count()).toBe(0)

    await assistant.getByRole('link', { name: 'OpenGit Issue #202' }).click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Copy link URL' }).click()
    await expect.poll(() => readStubbedClipboard(page)).toBe(issueUrl)

    // 4. Local file:// link decodes path, strips #L12, and opens via openPath.
    await assistant.getByRole('link', { name: 'Report' }).click()
    await expect
      .poll(() => fs.readFile(openedPathsPath, 'utf8').catch(() => ''))
      .toBe('/tmp/agent-report 1.html\n')

    // 5. Unsafe/unsupported schemes render inert (no href).
    expect(await assistant.locator('a', { hasText: 'Blocked XSS' }).getAttribute('href')).toBeNull()
    expect(await assistant.locator('a', { hasText: 'Unsupported Mail' }).getAttribute('href')).toBeNull()

    // 6. Repository-relative link still opens inside the app.
    await assistant.getByRole('link', { name: 'Guide' }).click()
    await page.getByTestId('file-title').filter({ hasText: 'docs/guide.md' }).waitFor()
  })
})
