import { promises as fs } from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { afterEach, describe, expect, test } from 'vitest'
import { cleanupFixtures, createFixture, type Fixture } from './fixture'
import { launchApp, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

const MAC = process.platform === 'darwin'
const SAVE = MAC ? 'Meta+s' : 'Control+s'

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
  const crcInput = Buffer.concat([typeBytes, data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(crcInput), 0)
  return Buffer.concat([len, typeBytes, data, crc])
}

/** Generate a valid RGBA PNG buffer with exact pixel dimensions. */
function makePng(width: number, height: number, rgba: readonly [number, number, number, number] = [77, 136, 235, 255]): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  const rowSize = 1 + width * 4
  const raw = Buffer.alloc(rowSize * height)
  for (let y = 0; y < height; y++) {
    const rowStart = y * rowSize
    raw[rowStart] = 0 // filter none
    for (let x = 0; x < width; x++) {
      const px = rowStart + 1 + x * 4
      raw[px] = rgba[0]
      raw[px + 1] = rgba[1]
      raw[px + 2] = rgba[2]
      raw[px + 3] = rgba[3]
    }
  }
  const idat = zlib.deflateSync(raw)
  return Buffer.concat([signature, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))])
}

const SVG_V1 = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><rect width="24" height="24" fill="#4d88eb" /></svg>\n'

async function openRepo(fixture: Fixture): Promise<LaunchedApp> {
  app = await launchApp({ openPath: fixture.dir })
  await app.page.getByTestId('repo-view').waitFor()
  await app.page.getByTestId('graph-row').first().waitFor()
  return app
}

describe('image viewer', () => {
  test('views a PNG from the file explorer with dimensions, metadata, zoom controls, and backdrop toggle', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# Images\n')
      await f.mkdir('assets')
      await fs.writeFile(path.join(f.dir, 'assets/logo.png'), makePng(2, 3))
      f.commit('Add logo image', '2026-11-01T10:00:00Z')
    })

    const { page, screenshot } = await openRepo(fixture)
    await page.getByTestId('toolbar-explorer').click()
    await page.getByTestId('file-explorer-panel').waitFor()

    const assetsFolder = page.locator('[data-explorer-folder="assets"]')
    await assetsFolder.waitFor()
    expect(await assetsFolder.getAttribute('aria-expanded')).toBe('false')
    const row = page.locator('[data-explorer-file="assets/logo.png"]')
    expect(await row.count()).toBe(0)
    await assetsFolder.click()
    await row.waitFor()
    // Raster images do not offer an inline text-edit hover button in the explorer.
    expect(await row.getByRole('button', { name: 'Edit file' }).count()).toBe(0)

    await row.click()
    await page.getByTestId('file-title').filter({ hasText: 'assets/logo.png' }).waitFor()
    await page.getByTestId('image-view').waitFor()

    const img = page.getByTestId('image-view-img')
    await expect.poll(() => img.evaluate((el: HTMLImageElement) => [el.naturalWidth, el.naturalHeight])).toEqual([2, 3])
    expect(await page.getByTestId('image-view-format').innerText()).toBe('PNG')
    expect(await page.getByTestId('image-view-dimensions').innerText()).toBe('2 × 3')
    expect(await page.getByTestId('image-view-size').innerText()).toMatch(/B|KB/)
    expect(await page.getByTestId('edit-file').count()).toBe(0)

    // Zoom controls update the displayed scale.
    expect(await page.getByTestId('image-zoom-readout').innerText()).toBe('100%')
    await page.getByTestId('image-zoom-in').click()
    expect(await page.getByTestId('image-zoom-readout').innerText()).toBe('150%')
    await page.getByTestId('image-zoom-out').click()
    expect(await page.getByTestId('image-zoom-readout').innerText()).toBe('100%')
    await page.getByTestId('image-zoom-in').click()
    await page.getByTestId('image-zoom-fit').click()
    expect(await page.getByTestId('image-zoom-readout').innerText()).toBe('100%')
    await page.getByTestId('image-zoom-actual').click()
    expect(await page.getByTestId('image-zoom-readout').innerText()).toBe('100%')

    // Backdrop switcher updates the frame backdrop attribute.
    const frame = page.getByTestId('image-view-frame')
    expect(await frame.getAttribute('data-backdrop')).toBe('checker')
    await page.getByRole('radio', { name: 'Dark' }).click()
    expect(await frame.getAttribute('data-backdrop')).toBe('dark')
    await page.getByRole('radio', { name: 'Light' }).click()
    expect(await frame.getAttribute('data-backdrop')).toBe('light')
    await page.getByRole('radio', { name: 'Grid' }).click()
    expect(await frame.getAttribute('data-backdrop')).toBe('checker')

    await screenshot('image-viewer-png')

    // Double-clicking a raster image in the explorer opens the viewer rather than an edit error.
    await page.getByTestId('close-view').click()
    await row.dblclick()
    await page.getByTestId('image-view').waitFor()
  })

  test('shows the image as it existed at an older commit revision', async () => {
    const fixture = await createFixture(async (f) => {
      await f.mkdir('assets')
      await fs.writeFile(path.join(f.dir, 'assets/banner.png'), makePng(2, 2, [255, 0, 0, 255]))
      f.commit('Add initial banner', '2026-11-01T10:00:00Z')
      await fs.writeFile(path.join(f.dir, 'assets/banner.png'), makePng(6, 4, [0, 255, 0, 255]))
      f.commit('Resize banner', '2026-11-01T11:00:00Z')
    })

    const { page } = await openRepo(fixture)
    await page.getByTestId('graph-row').filter({ hasText: 'Add initial banner' }).click()
    await page.getByTestId('diff-file-list').locator('[data-file="assets/banner.png"]').click()
    await page.getByRole('button', { name: 'View file' }).click()

    await page.getByTestId('image-view').waitFor()
    await expect
      .poll(() =>
        page
          .getByTestId('image-view-img')
          .evaluate((el: HTMLImageElement) => [el.naturalWidth, el.naturalHeight]),
      )
      .toEqual([2, 2])
    expect(await page.getByTestId('image-view-dimensions').innerText()).toBe('2 × 2')
  })

  test('syncs live when the working-tree image changes on disk and handles deletion', async () => {
    const fixture = await createFixture(async (f) => {
      await f.mkdir('assets')
      await fs.writeFile(path.join(f.dir, 'assets/live.png'), makePng(2, 2))
      f.commit('Add live image', '2026-11-01T10:00:00Z')
    })

    const { page } = await openRepo(fixture)
    await page.getByTestId('toolbar-explorer').click()
    await page.locator('[data-explorer-folder="assets"]').click()
    await page.locator('[data-explorer-file="assets/live.png"]').click()
    await expect.poll(() => page.getByTestId('image-view-dimensions').innerText()).toBe('2 × 2')

    // Replace the file on disk and verify live reload.
    await fs.writeFile(path.join(fixture.dir, 'assets/live.png'), makePng(5, 3))
    await expect.poll(() => page.getByTestId('image-view-dimensions').innerText()).toBe('5 × 3')

    // Delete the file on disk and verify File not found state.
    await fixture.remove('assets/live.png')
    await expect.poll(() => page.locator('.og-empty__title').innerText()).toBe('File not found')
  })

  test('renders SVG files in Preview mode with Source and Edit switching', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('assets/icon.svg', SVG_V1)
      f.commit('Add SVG icon', '2026-11-01T10:00:00Z')
    })

    const { page } = await openRepo(fixture)
    await page.getByTestId('toolbar-explorer').click()
    await page.locator('[data-explorer-folder="assets"]').click()
    await page.locator('[data-explorer-file="assets/icon.svg"]').click()

    await page.getByTestId('image-view').waitFor()
    expect(await page.getByTestId('image-view-format').innerText()).toBe('SVG')
    await expect
      .poll(() =>
        page
          .getByTestId('image-view-img')
          .evaluate((el: HTMLImageElement) => [el.naturalWidth, el.naturalHeight]),
      )
      .toEqual([24, 24])

    // Switch to Source mode.
    await page.getByRole('radio', { name: 'Source' }).click()
    await page.getByTestId('image-view').waitFor({ state: 'detached' })
    await expect.poll(() => page.locator('.og-code').first().innerText()).toContain('<svg')

    // Switch to Edit mode, change SVG dimensions, and preview unsaved edits before saving.
    await page.getByTestId('edit-file').click()
    const editor = page.getByRole('textbox', { name: 'File content' })
    await editor.waitFor()
    await editor.fill('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="16"><rect width="32" height="16" fill="#000" /></svg>\n')
    await page.keyboard.press(SAVE)
    await expect.poll(() => page.getByTestId('file-unsaved').count()).toBe(0)

    await page.getByTestId('close-view').click()
    await page.locator('[data-explorer-file="assets/icon.svg"]').click()
    await expect
      .poll(() =>
        page
          .getByTestId('image-view-img')
          .evaluate((el: HTMLImageElement) => [el.naturalWidth, el.naturalHeight]),
      )
      .toEqual([32, 16])
  })

  test('keeps non-image binary placeholder and shows Git LFS pointer files as text', async () => {
    const lfsPointer = [
      'version https://git-lfs.github.com/spec/v1',
      'oid sha256:4d7a214614ab2935c943f9e0ff69d22eadbb8f32b1258daaa5e2ca24d17e2393',
      'size 12345',
      '',
    ].join('\n')

    const fixture = await createFixture(async (f) => {
      await fs.writeFile(path.join(f.dir, 'blob.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03, 0xff]))
      await f.write('lfs-image.png', lfsPointer)
      f.commit('Add binary and LFS pointer', '2026-11-01T10:00:00Z')
    })

    const { page } = await openRepo(fixture)
    await page.getByTestId('toolbar-explorer').click()

    await page.locator('[data-explorer-file="blob.bin"]').click()
    await expect.poll(() => page.locator('.og-empty__title').innerText()).toBe('Binary file')
    expect(await page.locator('.og-empty').innerText()).toContain('This file is not shown as text.')

    await page.locator('[data-explorer-file="lfs-image.png"]').click()
    await expect.poll(() => page.locator('.og-code').first().innerText()).toContain('git-lfs.github.com/spec/v1')
  })
})
