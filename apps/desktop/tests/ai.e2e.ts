import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures } from './fixture'
import { AI_KEY, configureAi, launchApp, openChanges, standInAi, waitFor, type AiForm, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

/** The two forms of endpoint the app speaks, each named for a test's title. */
const FORMS: readonly [AiForm, string][] = [
  ['openai', 'OpenAI-compatible'],
  ['anthropic', 'Anthropic'],
]

describe('AI assistance', () => {
  for (const [form, named] of FORMS) {
    test(`writes the commit message from the staged changes, and explains a commit, through the ${named} form of the endpoint`, async () => {
      const fixture = await createFixture(async (f) => {
        await f.write('README.md', '# demo\n')
        f.commit('First', '2026-11-01T10:00:00Z')
      })
      // A stand-in for the endpoint: it answers as a model would to the two things asked of it here.
      const endpoint = await standInAi(
        (prompt) => (prompt.includes('Explain this commit') ? 'This commit adds `answer.txt`, which holds the answer to everything.' : 'feat: add the answer file'),
        form,
      )
      try {
        app = await launchApp({ openPath: fixture.dir })
        const { page } = app
        await page.getByTestId('repo-view').waitFor()
        await page.getByTestId('graph-row').first().waitFor()
        // Told of the endpoint, as the preferences would.
        await configureAi(page, endpoint.url, 'stand-in', form, AI_KEY)

        // A change staged, then described by the model for the commit message.
        await fixture.write('answer.txt', '42\n')
        // The changes are on the right panel, which opens from the graph's WIP row.
        await openChanges(page)
        const file = page.locator('[data-testid="unstaged-files"] [data-file="answer.txt"]')
        await file.waitFor()
        await page.getByTestId('stage-all').click()
        await page.getByRole('button', { name: 'Generate commit message' }).click()
        const message = page.getByRole('textbox', { name: 'Commit summary' })
        await waitFor(() => message.inputValue(), (text) => text === 'feat: add the answer file', 'the message to come from the endpoint')
        expect(endpoint.asked[0]).toMatchObject({ model: 'stand-in' })
        expect(endpoint.asked[0].prompt).toContain('answer.txt')
        expect(endpoint.asked[0].system.length).toBeGreaterThan(10)

        // Committed with it, and then explained.
        await page.getByTestId('commit-button').click()
        await waitFor(() => fixture.git(['log', '--format=%s', '-1']).trim(), (subject) => subject === 'feat: add the answer file', 'the commit to be made')
        await page.getByTestId('graph-row').first().click()
        await page.getByTestId('explain-commit').click()
        const explanation = page.getByTestId('commit-explanation')
        await explanation.getByText('This commit adds `answer.txt`, which holds the answer to everything.').waitFor()
        expect(endpoint.asked[1].prompt).toContain('Explain this commit')
        // Each request was in the form the endpoint has: nothing was asked of it in the other one's shape.
        expect(endpoint.violations()).toEqual([])
      } finally {
        await endpoint.close()
      }
    })
  }

  test('keeps the caret where the user types in the middle of a setting, as each keystroke is saved', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, 'http://localhost:11434/v1', 'llama')
    await page.getByRole('tablist', { name: 'Open repositories' }).getByRole('button', { name: 'Preferences', exact: true }).click()
    await page.getByTestId('preferences').waitFor()
    await page.locator('.og-pref__nav').getByRole('button', { name: 'AI', exact: true }).click()

    // Typed after the second letter: each key lands where the caret is, and the caret stays after it.
    const model = page.getByRole('textbox', { name: 'Model' })
    await model.click()
    await model.evaluate((input: HTMLInputElement) => input.setSelectionRange(2, 2))
    await model.pressSequentially('XYZ', { delay: 30 })
    expect(await model.inputValue()).toBe('llXYZama')
    expect(await model.evaluate((input: HTMLInputElement) => input.selectionStart)).toBe(5)
    // And saved as typed.
    await waitFor(
      () => page.evaluate(() => window.opengit.invoke('app.getSettings', []) as Promise<unknown>),
      (saved) => JSON.stringify(saved).includes('"model":"llXYZama"'),
      'the model to be saved as typed',
    )
  })
})
