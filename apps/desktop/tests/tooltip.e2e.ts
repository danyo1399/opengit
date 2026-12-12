import { afterEach, describe, expect, test } from 'vitest'
import { cleanupFixtures, createFixture } from './fixture'
import { launchApp, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

describe('tooltip positioning', () => {
  test('renders a right-edge button tooltip horizontally within the viewport', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })

    app = await launchApp({ openPath: fixture.dir })
    const { page, screenshot } = app

    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('toolbar-chat').click()
    await page.getByTestId('agent-chat').waitFor()

    const closeBtn = page.getByTestId('chat-close')
    await closeBtn.waitFor()
    const closeBox = await closeBtn.boundingBox()
    expect(closeBox).not.toBeNull()
    await closeBtn.hover()

    const tooltip = page.locator('.og-tooltip')
    await tooltip.waitFor({ state: 'visible' })
    await expect.poll(() => tooltip.innerText()).toBe('Close chat')
    await expect.poll(() => tooltip.evaluate((el) => getComputedStyle(el).opacity)).toBe('1')

    const box = await tooltip.boundingBox()
    expect(box).not.toBeNull()
    const viewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }))

    expect(box!.width).toBeGreaterThan(box!.height)
    expect(box!.height).toBeLessThan(40)
    expect(box!.y + box!.height).toBeLessThanOrEqual(closeBox!.y)
    expect(box!.x).toBeGreaterThanOrEqual(7.5)
    expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width - 7.5)
    expect(box!.y).toBeGreaterThanOrEqual(7.5)
    expect(box!.y + box!.height).toBeLessThanOrEqual(viewport.height - 7.5)

    await screenshot('tooltip-right-edge')
  })
})
