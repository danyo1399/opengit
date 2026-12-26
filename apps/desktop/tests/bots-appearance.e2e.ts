import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { deflateSync } from 'node:zlib'
import { afterEach, describe, expect, test } from 'vitest'
import { BOT_AVATAR_COLORS, BOT_AVATAR_EMOJIS } from '../src/shared/bots'
import { launchApp, type LaunchedApp } from './harness'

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
    await page.getByTestId('welcome-bots').click()
    await page.getByTestId('bots-pane').waitFor()

    // 1. New bot dialog prefilled with first auto-suggested color + emoji; validate custom emoji + pick color & custom emoji.
    await page.getByTestId('bots-new').click()
    await page.getByTestId('bot-appearance-picker').waitFor()
    const previewAvatar = page.getByTestId('bot-appearance-preview-avatar')
    expect(await previewAvatar.getAttribute('data-avatar-kind')).toBe('emoji')
    expect(await previewAvatar.getAttribute('data-avatar-color')).toBe(BOT_AVATAR_COLORS[0].id)
    expect(await previewAvatar.textContent()).toContain(BOT_AVATAR_EMOJIS[0])

    // Multi-char custom emoji shows validation error; valid single emoji clears error and updates live preview.
    await page.getByTestId('bot-avatar-custom-emoji').fill('abc')
    await page.getByTestId('bot-avatar-emoji-error').waitFor()
    await page.getByTestId('bot-avatar-custom-emoji').fill('🦖')
    await expect.poll(() => page.getByTestId('bot-avatar-emoji-error').count()).toBe(0)
    expect(await previewAvatar.textContent()).toContain('🦖')

    await page.getByTestId('bot-avatar-color-teal').click()
    expect(await previewAvatar.getAttribute('data-avatar-color')).toBe('teal')

    await page.getByLabel('Name').fill('Dino Bot')
    await page.getByRole('button', { name: 'Create bot' }).click()
    await page.getByTestId('bot-chat-title').waitFor()

    // Verify chat header and empty intro render persisted emoji + color.
    const headerAvatar = page.locator('.og-bots__header [data-testid="bot-avatar"]')
    expect(await headerAvatar.getAttribute('data-avatar-kind')).toBe('emoji')
    expect(await headerAvatar.getAttribute('data-avatar-color')).toBe('teal')
    expect(await headerAvatar.textContent()).toContain('🦖')

    // Go back to list and verify row avatar.
    await page.getByTestId('bot-back').click()
    const dinoRow = page.locator('[data-testid="bot-row"]').filter({ hasText: 'Dino Bot' })
    await dinoRow.waitFor()
    const dinoAvatar = dinoRow.getByTestId('bot-avatar')
    expect(await dinoAvatar.getAttribute('data-avatar-kind')).toBe('emoji')
    expect(await dinoAvatar.getAttribute('data-avatar-color')).toBe('teal')
    expect(await dinoAvatar.textContent()).toContain('🦖')

    // 2. Create second bot with image upload; verify SVG rejected client-side, then upload valid PNG.
    await page.getByTestId('bots-new').click()
    await page.getByTestId('bot-appearance-picker').waitFor()
    // Auto-suggested color skips teal (already used by Dino Bot).
    expect(await page.getByTestId('bot-appearance-preview-avatar').getAttribute('data-avatar-color')).not.toBe('teal')

    await page.getByTestId('bot-avatar-color-purple').click()
    await page.getByTestId('bot-avatar-mode-image').click()
    await page.getByTestId('bot-avatar-image-input').setInputFiles(svgPath)
    await page.getByTestId('bot-avatar-image-error').waitFor()

    await page.getByTestId('bot-avatar-image-input').setInputFiles(png1Path)
    await expect.poll(() => page.getByTestId('bot-avatar-image-error').count()).toBe(0)
    expect(await page.getByTestId('bot-appearance-preview-avatar').getAttribute('data-avatar-kind')).toBe('image')

    await page.getByLabel('Name').fill('Photo Bot')
    await page.getByRole('button', { name: 'Create bot' }).click()
    await page.getByTestId('bot-chat-title').waitFor()

    const photoHeaderAvatar = page.locator('.og-bots__header [data-testid="bot-avatar"]')
    await expect.poll(() => photoHeaderAvatar.getAttribute('data-avatar-kind')).toBe('image')
    expect(await photoHeaderAvatar.getAttribute('data-avatar-color')).toBe('purple')
    const imgSrc1 = await photoHeaderAvatar.locator('img').getAttribute('src')
    expect(imgSrc1).toMatch(/^opengit-media:\/\/avatar\//)
    await expect.poll(() => photoHeaderAvatar.locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0)

    // 3. Edit bot -> change color & replace image -> Cancel leaves existing avatar untouched!
    await page.getByTestId('bot-menu').click()
    await page.getByRole('menuitem', { name: 'Edit bot…' }).click()
    await page.getByTestId('bot-appearance-picker').waitFor()
    await page.getByTestId('bot-avatar-color-red').click()
    await page.getByTestId('bot-avatar-remove-btn').click()
    expect(await page.getByTestId('bot-appearance-preview-avatar').getAttribute('data-avatar-kind')).toBe('emoji')
    await page.getByRole('button', { name: 'Cancel' }).click()
    expect(await photoHeaderAvatar.getAttribute('data-avatar-kind')).toBe('image')
    expect(await photoHeaderAvatar.getAttribute('data-avatar-color')).toBe('purple')
    expect(await photoHeaderAvatar.locator('img').getAttribute('src')).toBe(imgSrc1)

    // 4. Edit bot -> change color behind image & replace image -> Save persists new version & color.
    await page.getByTestId('bot-menu').click()
    await page.getByRole('menuitem', { name: 'Edit bot…' }).click()
    await page.getByTestId('bot-appearance-picker').waitFor()
    await page.getByTestId('bot-avatar-color-amber').click()
    await page.getByTestId('bot-avatar-image-input').setInputFiles(png2Path)
    await page.getByRole('button', { name: 'Save changes' }).click()

    await expect.poll(() => photoHeaderAvatar.getAttribute('data-avatar-color')).toBe('amber')
    await expect.poll(() => photoHeaderAvatar.locator('img').getAttribute('src')).not.toBe(imgSrc1)

    // 5. Create-with-image failure fallback: corrupt .png passes client ext check, fails main decode -> bot stays created with emoji fallback!
    await page.getByTestId('bot-back').click()
    await page.getByTestId('bots-new').click()
    await page.getByTestId('bot-appearance-picker').waitFor()
    await page.getByTestId('bot-avatar-color-indigo').click()
    await page.getByTestId('bot-avatar-mode-image').click()
    await page.getByTestId('bot-avatar-image-input').setInputFiles(corruptPngPath)
    await page.getByLabel('Name').fill('Fallback Bot')
    await page.getByRole('button', { name: 'Create bot' }).click()
    await page.getByTestId('bot-chat-title').waitFor()
    expect(await page.getByTestId('bot-chat-title').textContent()).toBe('Fallback Bot')
    const fallbackHeaderAvatar = page.locator('.og-bots__header [data-testid="bot-avatar"]')
    expect(await fallbackHeaderAvatar.getAttribute('data-avatar-kind')).toBe('emoji')
    expect(await fallbackHeaderAvatar.getAttribute('data-avatar-color')).toBe('indigo')
    // Verify clear error toast surfaced for the failed upload and dismiss it so subsequent clicks aren't occluded.
    const uploadErrorToast = page.locator('.og-toast--error').filter({ hasText: /Avatar image could not be uploaded/i })
    await uploadErrorToast.waitFor()
    await uploadErrorToast.getByRole('button', { name: 'Dismiss' }).click()
    await expect.poll(() => uploadErrorToast.count()).toBe(0)

    // 6. Edit Photo Bot -> Remove image -> Save reverts cleanly to emoji + retained amber color.
    await page.getByTestId('bot-back').click()
    await page.locator('[data-testid="bot-row"]').filter({ hasText: 'Photo Bot' }).click()
    await page.getByTestId('bot-chat-title').waitFor()
    await page.getByTestId('bot-menu').click()
    await page.getByRole('menuitem', { name: 'Edit bot…' }).click()
    await page.getByTestId('bot-appearance-picker').waitFor()
    await page.getByTestId('bot-avatar-remove-btn').click()
    await page.getByRole('button', { name: 'Save changes' }).click()
    await expect.poll(() => photoHeaderAvatar.getAttribute('data-avatar-kind')).toBe('emoji')
    expect(await photoHeaderAvatar.getAttribute('data-avatar-color')).toBe('amber')

    // 7. Restart persistence: relaunch app and verify all customized avatars survived.
    await app.close()
    app = await launchApp({ userDataDir })
    page = app.page
    await page.getByTestId('welcome-view').waitFor()
    await page.getByTestId('welcome-bots').click()
    await page.getByTestId('bots-list').waitFor()

    const dinoAfter = page.locator('[data-testid="bot-row"]').filter({ hasText: 'Dino Bot' }).getByTestId('bot-avatar')
    expect(await dinoAfter.getAttribute('data-avatar-kind')).toBe('emoji')
    expect(await dinoAfter.getAttribute('data-avatar-color')).toBe('teal')
    expect(await dinoAfter.textContent()).toContain('🦖')

    const photoAfter = page.locator('[data-testid="bot-row"]').filter({ hasText: 'Photo Bot' }).getByTestId('bot-avatar')
    expect(await photoAfter.getAttribute('data-avatar-kind')).toBe('emoji')
    expect(await photoAfter.getAttribute('data-avatar-color')).toBe('amber')
  }, 120_000)
})
