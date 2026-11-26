import { afterAll, expect, test } from 'vitest'
import type { AppInfo } from '../src/shared/types'
import { cleanupFixtures } from './fixture'
import { launchApp } from './harness'

afterAll(cleanupFixtures)

test('the app starts, talks to the main process and shows the welcome screen', async () => {
  const app = await launchApp()
  try {
    await app.page.getByTestId('welcome-view').waitFor()
    // Ask the main process directly: the bridge must carry structured results.
    const info = await app.page.evaluate(() => window.opengit.invoke<AppInfo>('app.getInfo', []))
    if (!info.ok) throw new Error(info.error.message)
    expect(info.value.git).toMatch(/^git version \d+\.\d+\.\d+/)
    expect(info.value.platform).toBe('darwin')
    expect(await app.page.title()).toBe('opengit')
  } finally {
    await app.close()
  }
})
