import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { deflateSync } from 'node:zlib'
import { afterEach, describe, expect, test } from 'vitest'
import { BOT_AVATAR_COLORS, BOT_AVATAR_EMOJIS } from '../src/shared/bots'
import { AI_KEY, configureAi, launchApp, openBotsWindow, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  await app?.close()
  app = null
  for (const fn of cleanups.splice(0)) await fn()
})

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function makePng(width: number, height: number, rgba: [number, number, number, number]): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const chunk = (type: string, data: Buffer) => {
    const out = Buffer.alloc(12 + data.length)
    out.writeUInt32BE(data.length, 0)
    Buffer.from(type, 'ascii').copy(out, 4)
    data.copy(out, 8)
    let c = 0xffffffff
    for (let i = 4; i < 8 + data.length; i++) c = CRC_TABLE[(c ^ out[i]) & 0xff] ^ (c >>> 8)
    out.writeUInt32BE((c ^ 0xffffffff) >>> 0, 8 + data.length)
    return out
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const stride = width * 4
  const scanlines = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y++) {
    scanlines[y * (stride + 1)] = 0
    for (let x = 0; x < width; x++) {
      const off = y * (stride + 1) + 1 + x * 4
      scanlines[off] = rgba[0]
      scanlines[off + 1] = rgba[1]
      scanlines[off + 2] = rgba[2]
      scanlines[off + 3] = rgba[3]
    }
  }
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(scanlines)), chunk('IEND', Buffer.alloc(0))])
}

describe('Bots customizable appearance E2E (desktop)', () => {
  test('supports auto-suggested defaults, emoji grid/custom validation, image upload/replace/remove, create-failure fallback, cancel semantics, and restart persistence', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-appearance-e2e-'))
    const fixturesDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-appearance-files-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))
    cleanups.push(() => fs.rm(fixturesDir, { recursive: true, force: true }))

    const png1Path = path.join(fixturesDir, 'avatar-one.png')
    const png2Path = path.join(fixturesDir, 'avatar-two.png')
    const corruptPngPath = path.join(fixturesDir, 'corrupt.png')
    const svgPath = path.join(fixturesDir, 'bad.svg')
    await fs.writeFile(png1Path, makePng(32, 32, [40, 140, 240, 255]))
    await fs.writeFile(png2Path, makePng(32, 32, [220, 80, 60, 255]))
    await fs.writeFile(corruptPngPath, Buffer.from('not-a-valid-png-payload'))
    await fs.writeFile(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"/>')

    app = await launchApp({ userDataDir })
    let { page } = app

    await page.getByTestId('welcome-view').waitFor()
    let botsPage = await openBotsWindow(app, { trigger: 'welcome' })

    // 1. New bot dialog prefilled with first auto-suggested color + emoji; validate custom emoji + pick color & custom emoji.
    await botsPage.getByTestId('bots-new').click()
    await botsPage.getByTestId('bot-appearance-picker').waitFor()
    const previewAvatar = botsPage.getByTestId('bot-appearance-preview-avatar')
    expect(await previewAvatar.getAttribute('data-avatar-kind')).toBe('emoji')
    expect(await previewAvatar.getAttribute('data-avatar-color')).toBe(BOT_AVATAR_COLORS[0].id)
    expect(await previewAvatar.textContent()).toContain(BOT_AVATAR_EMOJIS[0])

    // Multi-char custom emoji shows validation error; valid single emoji clears error and updates live preview.
    await botsPage.getByTestId('bot-avatar-custom-emoji').fill('abc')
    await botsPage.getByTestId('bot-avatar-emoji-error').waitFor()
    await botsPage.getByTestId('bot-avatar-custom-emoji').fill('🦖')
    await expect.poll(() => botsPage.getByTestId('bot-avatar-emoji-error').count()).toBe(0)
    expect(await previewAvatar.textContent()).toContain('🦖')

    await botsPage.getByTestId('bot-avatar-color-teal').click()
    expect(await previewAvatar.getAttribute('data-avatar-color')).toBe('teal')

    await botsPage.getByLabel('Name').fill('Dino Bot')
    await botsPage.getByRole('button', { name: 'Create bot' }).click()
    await botsPage.getByTestId('bot-chat-title').waitFor()

    // Verify chat header and empty intro render persisted emoji + color.
    const headerAvatar = botsPage.locator('.og-bots__header [data-testid="bot-avatar"]')
    expect(await headerAvatar.getAttribute('data-avatar-kind')).toBe('emoji')
    expect(await headerAvatar.getAttribute('data-avatar-color')).toBe('teal')
    expect(await headerAvatar.textContent()).toContain('🦖')

    // Verify row avatar in the sidebar list.
    const dinoRow = botsPage.locator('[data-testid="bot-row"]').filter({ hasText: 'Dino Bot' })
    await dinoRow.waitFor()
    const dinoAvatar = dinoRow.getByTestId('bot-avatar')
    expect(await dinoAvatar.getAttribute('data-avatar-kind')).toBe('emoji')
    expect(await dinoAvatar.getAttribute('data-avatar-color')).toBe('teal')
    expect(await dinoAvatar.textContent()).toContain('🦖')

    // 2. Create second bot with image upload; verify SVG rejected client-side, then upload valid PNG.
    await botsPage.getByTestId('bots-new').click()
    await botsPage.getByTestId('bot-appearance-picker').waitFor()
    // Auto-suggested color skips teal (already used by Dino Bot).
    expect(await botsPage.getByTestId('bot-appearance-preview-avatar').getAttribute('data-avatar-color')).not.toBe('teal')

    await botsPage.getByTestId('bot-avatar-color-purple').click()
    await botsPage.getByTestId('bot-avatar-mode-image').click()
    await botsPage.getByTestId('bot-avatar-image-input').setInputFiles(svgPath)
    await botsPage.getByTestId('bot-avatar-image-error').waitFor()

    await botsPage.getByTestId('bot-avatar-image-input').setInputFiles(png1Path)
    await expect.poll(() => botsPage.getByTestId('bot-avatar-image-error').count()).toBe(0)
    expect(await botsPage.getByTestId('bot-appearance-preview-avatar').getAttribute('data-avatar-kind')).toBe('image')

    await botsPage.getByLabel('Name').fill('Photo Bot')
    await botsPage.getByRole('button', { name: 'Create bot' }).click()
    await botsPage.getByTestId('bot-chat-title').waitFor()

    const photoHeaderAvatar = botsPage.locator('.og-bots__header [data-testid="bot-avatar"]')
    await expect.poll(() => photoHeaderAvatar.getAttribute('data-avatar-kind')).toBe('image')
    expect(await photoHeaderAvatar.getAttribute('data-avatar-color')).toBe('purple')
    const imgSrc1 = await photoHeaderAvatar.locator('img').getAttribute('src')
    expect(imgSrc1).toMatch(/^opengit-media:\/\/avatar\//)
    await expect.poll(() => photoHeaderAvatar.locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0)

    // 3. Edit bot -> change color & replace image -> Cancel leaves existing avatar untouched!
    await botsPage.getByTestId('bot-menu').click()
    await botsPage.getByRole('menuitem', { name: 'Edit bot…' }).click()
    await botsPage.getByTestId('bot-appearance-picker').waitFor()
    await botsPage.getByTestId('bot-avatar-color-red').click()
    await botsPage.getByTestId('bot-avatar-remove-btn').click()
    expect(await botsPage.getByTestId('bot-appearance-preview-avatar').getAttribute('data-avatar-kind')).toBe('emoji')
    await botsPage.getByRole('button', { name: 'Cancel' }).click()
    expect(await photoHeaderAvatar.getAttribute('data-avatar-kind')).toBe('image')
    expect(await photoHeaderAvatar.getAttribute('data-avatar-color')).toBe('purple')
    expect(await photoHeaderAvatar.locator('img').getAttribute('src')).toBe(imgSrc1)

    // 4. Edit bot -> change color behind image & replace image -> Save persists new version & color.
    await botsPage.getByTestId('bot-menu').click()
    await botsPage.getByRole('menuitem', { name: 'Edit bot…' }).click()
    await botsPage.getByTestId('bot-appearance-picker').waitFor()
    await botsPage.getByTestId('bot-avatar-color-amber').click()
    await botsPage.getByTestId('bot-avatar-image-input').setInputFiles(png2Path)
    await botsPage.getByRole('button', { name: 'Save changes' }).click()

    await expect.poll(() => photoHeaderAvatar.getAttribute('data-avatar-color')).toBe('amber')
    await expect.poll(() => photoHeaderAvatar.locator('img').getAttribute('src')).not.toBe(imgSrc1)

    // 5. Create-with-image failure fallback: corrupt .png passes client ext check, fails main decode -> bot stays created with emoji fallback!
    await botsPage.getByTestId('bots-new').click()
    await botsPage.getByTestId('bot-appearance-picker').waitFor()
    await botsPage.getByTestId('bot-avatar-color-indigo').click()
    await botsPage.getByTestId('bot-avatar-mode-image').click()
    await botsPage.getByTestId('bot-avatar-image-input').setInputFiles(corruptPngPath)
    await botsPage.getByLabel('Name').fill('Fallback Bot')
    await botsPage.getByRole('button', { name: 'Create bot' }).click()
    await botsPage.getByTestId('bot-chat-title').waitFor()
    expect(await botsPage.getByTestId('bot-chat-title').textContent()).toBe('Fallback Bot')
    const fallbackHeaderAvatar = botsPage.locator('.og-bots__header [data-testid="bot-avatar"]')
    expect(await fallbackHeaderAvatar.getAttribute('data-avatar-kind')).toBe('emoji')
    expect(await fallbackHeaderAvatar.getAttribute('data-avatar-color')).toBe('indigo')
    // Verify clear error toast surfaced for the failed upload and dismiss it so subsequent clicks aren't occluded.
    const uploadErrorToast = botsPage.locator('.og-toast--error').filter({ hasText: /Avatar image could not be uploaded/i })
    await uploadErrorToast.waitFor()
    await uploadErrorToast.getByRole('button', { name: 'Dismiss' }).click()
    await expect.poll(() => uploadErrorToast.count()).toBe(0)

    // 6. Edit Photo Bot -> Remove image -> Save reverts cleanly to emoji + retained amber color.
    await botsPage.locator('[data-testid="bot-row"]').filter({ hasText: 'Photo Bot' }).click()
    await botsPage.getByTestId('bot-chat-title').waitFor()
    await botsPage.getByTestId('bot-menu').click()
    await botsPage.getByRole('menuitem', { name: 'Edit bot…' }).click()
    await botsPage.getByTestId('bot-appearance-picker').waitFor()
    await botsPage.getByTestId('bot-avatar-remove-btn').click()
    await botsPage.getByRole('button', { name: 'Save changes' }).click()
    await expect.poll(() => photoHeaderAvatar.getAttribute('data-avatar-kind')).toBe('emoji')
    expect(await photoHeaderAvatar.getAttribute('data-avatar-color')).toBe('amber')

    // 7. Restart persistence: relaunch app and verify all customized avatars survived.
    await app.close()
    app = await launchApp({ userDataDir })
    page = app.page
    await page.getByTestId('welcome-view').waitFor()
    botsPage = await openBotsWindow(app, { trigger: 'welcome' })
    await botsPage.getByTestId('bots-list').waitFor()

    const dinoAfter = botsPage.locator('[data-testid="bot-row"]').filter({ hasText: 'Dino Bot' }).getByTestId('bot-avatar')
    expect(await dinoAfter.getAttribute('data-avatar-kind')).toBe('emoji')
    expect(await dinoAfter.getAttribute('data-avatar-color')).toBe('teal')
    expect(await dinoAfter.textContent()).toContain('🦖')

    const photoAfter = botsPage.locator('[data-testid="bot-row"]').filter({ hasText: 'Photo Bot' }).getByTestId('bot-avatar')
    expect(await photoAfter.getAttribute('data-avatar-kind')).toBe('emoji')
    expect(await photoAfter.getAttribute('data-avatar-color')).toBe('amber')
  }, 120_000)

  test('assigns distinct avatar color+emoji combinations when a parent bot creates multiple sub-bots in one turn and displays them in the Channel roster', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-concurrent-avatars-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    let emittedBatch = false
    const server = createServer((req, res) => {
      let raw = ''
      req.on('data', (chunk) => {
        raw += String(chunk)
      })
      req.on('end', () => {
        if (req.method === 'GET' && req.url?.endsWith('/models')) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ object: 'list', data: [{ id: 'stand-in', object: 'model' }] }))
          return
        }
        const parsed = JSON.parse(raw) as {
          messages?: Array<{ role?: string; content?: unknown }>
          stream?: boolean
        }
        const msgs = parsed.messages ?? []
        const hasToolResult = msgs.some((m) => m.role === 'tool')
        if (parsed.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          if (!hasToolResult && !emittedBatch) {
            emittedBatch = true
            const workers = [
              { id: 'call-sub-1', name: 'Worker Alpha', about: 'Handles alpha tasks.' },
              { id: 'call-sub-2', name: 'Worker Beta', about: 'Handles beta tasks.' },
              { id: 'call-sub-3', name: 'Worker Gamma', about: 'Handles gamma tasks.' },
              { id: 'call-sub-4', name: 'Worker Delta', about: 'Handles delta tasks.' },
            ]
            const chunks = workers.map(
              (worker, index) =>
                `data: ${JSON.stringify({
                  choices: [
                    {
                      index: 0,
                      delta: {
                        ...(index === 0 ? { role: 'assistant' } : {}),
                        tool_calls: [
                          {
                            index,
                            id: worker.id,
                            type: 'function',
                            function: {
                              name: 'create_bot',
                              arguments: JSON.stringify({
                                template: 'Specialist Worker Preset',
                                name: worker.name,
                                about: worker.about,
                              }),
                            },
                          },
                        ],
                      },
                      finish_reason: null,
                    },
                  ],
                })}\n\n`,
            )
            chunks.push(
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`,
              'data: [DONE]\n\n',
            )
            res.end(chunks.join(''))
            return
          }
          res.end(
            [
              `data: ${JSON.stringify({
                choices: [{ index: 0, delta: { role: 'assistant', content: 'All four sub-bots are ready.' }, finish_reason: null }],
              })}\n\n`,
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
              'data: [DONE]\n\n',
            ].join(''),
          )
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            id: 'stand-in',
            choices: [{ message: { role: 'assistant', content: 'All four sub-bots are ready.' }, finish_reason: 'stop' }],
          }),
        )
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const { port } = server.address() as { port: number }
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections?.()
          server.close(() => resolve())
        }),
    )

    app = await launchApp({ userDataDir })
    const { page } = app
    await page.getByTestId('welcome-view').waitFor()
    await configureAi(page, `http://127.0.0.1:${port}/v1`, 'stand-in', 'openai', AI_KEY)

    const tplRes = (await page.evaluate(() =>
      window.opengit.invoke('botTemplates.create', [
        {
          name: 'Specialist Worker Preset',
          about: 'Parallel specialist worker template.',
          backend: 'pi',
          model: { provider: 'standin', id: 'stand-in' },
          assignToAllBots: true,
        },
      ]),
    )) as { ok: boolean }
    expect(tplRes.ok).toBe(true)

    // Create top-level parent bot and open it in the Bots pane.
    const leadRes = (await page.evaluate(() =>
      window.opengit.invoke('bots.create', [{ name: 'Squad Lead', about: 'Coordinates sub-bots.' }]),
    )) as { ok: boolean; value: { id: string; avatarColor: string; avatarEmoji: string } }
    expect(leadRes.ok).toBe(true)

    const botsPage = await openBotsWindow(app, { trigger: 'welcome' })
    await botsPage.locator(`[data-testid="bot-row"][data-bot-id="${leadRes.value.id}"]`).click()
    await botsPage.getByTestId('bot-chat-title').getByText('Squad Lead').waitFor()

    // Trigger a single parent turn that creates 4 sub-bots via create_bot tool calls.
    await botsPage.getByTestId('bot-input').fill('Create four specialist sub-bots right now.')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'All four sub-bots are ready.' }).waitFor({
      timeout: 20_000,
    })

    // Also fire 4 concurrent IPC bots.create calls in parallel to verify UI/API lock serialization end-to-end.
    const concurrentIpc = (await page.evaluate(() =>
      Promise.all([
        window.opengit.invoke('bots.create', [{ name: 'Peer One', about: 'Concurrent IPC 1' }]),
        window.opengit.invoke('bots.create', [{ name: 'Peer Two', about: 'Concurrent IPC 2' }]),
        window.opengit.invoke('bots.create', [{ name: 'Peer Three', about: 'Concurrent IPC 3' }]),
        window.opengit.invoke('bots.create', [{ name: 'Peer Four', about: 'Concurrent IPC 4' }]),
      ]),
    )) as Array<{ ok: boolean; value: { id: string; avatarColor: string; avatarEmoji: string } }>
    expect(concurrentIpc.every((r) => r.ok)).toBe(true)

    // Verify persisted avatar fields across all 9 bots (lead + 4 sub-bots + 4 concurrent peers) are distinct.
    const listRes = (await page.evaluate(() => window.opengit.invoke('bots.list', []))) as {
      ok: boolean
      value: { bots: Array<{ id: string; name: string; parentBotId: string | null; avatarColor: string; avatarEmoji: string }> }
    }
    expect(listRes.ok).toBe(true)
    const allBots = listRes.value.bots
    expect(allBots).toHaveLength(9)
    const persistedCombos = allBots.map((b) => `${b.avatarColor}:${b.avatarEmoji}`)
    expect(new Set(persistedCombos).size).toBe(9)
    expect(new Set(allBots.map((b) => b.avatarColor)).size).toBe(9)
    expect(new Set(allBots.map((b) => b.avatarEmoji)).size).toBe(9)

    // Open Squad Lead's Channel sub-view and verify the participant roster renders 5 visually distinct avatars.
    await botsPage.getByTestId('bot-channel-toggle').click()
    await botsPage.getByTestId('bot-channel-view').waitFor()
    const roster = botsPage.getByTestId('bot-channel-participants')
    await expect.poll(() => roster.getByTestId('bot-channel-participant').count()).toBe(5)

    const participantCount = await roster.getByTestId('bot-channel-participant').count()
    const uiCombos: string[] = []
    const uiColors: string[] = []
    const uiEmojis: string[] = []
    for (let i = 0; i < participantCount; i++) {
      const row = roster.getByTestId('bot-channel-participant').nth(i)
      const avatar = row.getByTestId('bot-avatar')
      const color = (await avatar.getAttribute('data-avatar-color')) ?? ''
      const emoji = (await avatar.textContent())?.trim() ?? ''
      expect(color.length).toBeGreaterThan(0)
      expect(emoji.length).toBeGreaterThan(0)
      uiColors.push(color)
      uiEmojis.push(emoji)
      uiCombos.push(`${color}:${emoji}`)
    }
    expect(new Set(uiCombos).size).toBe(5)
    expect(new Set(uiColors).size).toBe(5)
    expect(new Set(uiEmojis).size).toBe(5)
  }, 120_000)
})
