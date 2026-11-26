import { promises as fs } from 'node:fs'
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
})
