import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures, type Fixture } from './fixture'
import { AI_KEY, configureAi, launchApp, standInAi, waitFor, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

const subjects = (fixture: Fixture) => fixture.git(['log', '--format=%s']).split('\n').filter(Boolean)

async function open(fixture: Fixture): Promise<LaunchedApp> {
  app = await launchApp({ openPath: fixture.dir })
  await app.page.getByTestId('repo-view').waitFor()
  await app.page.getByTestId('graph-row').first().waitFor()
  return app
}

describe('the menu of a tag label in the graph', () => {
  test('offers tag actions including fast-forward to current branch, rebase/interactive rebase, chat/explain, remote links, and patch creation', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('base.txt', 'base\n')
      f.commit('Base', '2026-11-01T09:00:00Z')
      f.git(['init', '--bare', '-q', '-b', 'main', f.path('origin.git')])
      f.git(['remote', 'add', 'origin', 'https://github.com/octocat/demo.git'])
      f.git(['tag', 'v0.1.0'])

      await f.write('a.txt', 'a\n')
      f.commit('Add a', '2026-11-01T10:00:00Z')
    })

    const tagSha = fixture.git(['rev-parse', 'v0.1.0^{commit}']).trim()
    const { page, electron } = await open(fixture)
    const previousClipboard = await electron.evaluate(({ clipboard }) => clipboard.readText())
    try {
      const tagLabel = page.locator('[data-ref-kind="tag"][data-ref-name="v0.1.0"]')
      await tagLabel.waitFor()
      await tagLabel.click({ button: 'right' })

      for (const item of [
        'Push v0.1.0 to origin',
        'Fast-forward v0.1.0 to main',
        'Merge v0.1.0 into main…',
        'Rebase main onto v0.1.0',
        'Interactive rebase main onto v0.1.0…',
        'View commit',
        'Checkout tag (detached HEAD)',
        'Create worktree from this tag…',
        'Add to chat',
        'Explain tag changes…',
        'Create branch here…',
        'Cherry-pick commit',
        'Reset main to this commit',
        'Revert commit',
        'Annotate v0.1.0…',
        'Delete tag…',
        'Copy tag name',
        'Copy commit sha',
        'Copy link to tag on remote: origin',
        'Copy link to this commit on remote: origin',
        'Create patch from commit…',
        'Hide',
        'Solo',
      ]) {
        await page.getByRole('menuitem', { name: item, exact: true }).waitFor()
      }

      await electron.evaluate(({ clipboard }) => clipboard.writeText(''))
      await page.getByRole('menuitem', { name: 'Copy link to tag on remote: origin', exact: true }).click()
      await expect.poll(() => electron.evaluate(({ clipboard }) => clipboard.readText())).toBe('https://github.com/octocat/demo/releases/tag/v0.1.0')

      await electron.evaluate(({ clipboard }) => clipboard.writeText(''))
      await tagLabel.click({ button: 'right' })
      await page.getByRole('menuitem', { name: 'Copy link to this commit on remote: origin', exact: true }).click()
      await expect.poll(() => electron.evaluate(({ clipboard }) => clipboard.readText())).toBe(`https://github.com/octocat/demo/commit/${tagSha}`)
    } finally {
      await electron.evaluate(({ clipboard }, text) => clipboard.writeText(text), previousClipboard).catch(() => undefined)
    }
  })

  test('fast-forwards both lightweight and annotated tags to the current branch and supports undo', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('base.txt', 'base\n')
      f.commit('Base', '2026-11-01T09:00:00Z')
      f.git(['tag', 'light-tag'])
      f.git(['tag', '-a', 'ann-tag', '-m', 'Annotated release'])

      await f.write('a.txt', 'a\n')
      f.commit('Add a', '2026-11-01T10:00:00Z')
    })

    const baseSha = fixture.git(['rev-parse', 'HEAD~1']).trim()
    const mainSha = fixture.git(['rev-parse', 'main']).trim()
    const { page } = await open(fixture)

    // Fast-forward lightweight tag to main.
    const lightLabel = page.locator('[data-ref-kind="tag"][data-ref-name="light-tag"]')
    await lightLabel.waitFor()
    await lightLabel.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Fast-forward light-tag to main', exact: true }).click()
    await waitFor(() => fixture.git(['rev-parse', 'light-tag^{commit}']).trim(), (sha) => sha === mainSha, 'light-tag to fast-forward to main')
    expect(fixture.git(['cat-file', '-t', 'light-tag']).trim()).toBe('commit')

    // Undo restores light-tag back to Base.
    await page.getByRole('button', { name: 'Undo', exact: true }).first().click()
    await page.getByRole('dialog').getByRole('button', { name: 'Undo', exact: true }).click()
    await waitFor(() => fixture.git(['rev-parse', 'light-tag^{commit}']).trim(), (sha) => sha === baseSha, 'light-tag to undo back to base')

    // Fast-forward annotated tag to main while preserving its type and message.
    const annLabel = page.locator('[data-ref-kind="tag"][data-ref-name="ann-tag"]')
    await annLabel.waitFor()
    await annLabel.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Fast-forward ann-tag to main', exact: true }).click()
    await waitFor(() => fixture.git(['rev-parse', 'ann-tag^{commit}']).trim(), (sha) => sha === mainSha, 'ann-tag to fast-forward to main')
    expect(fixture.git(['cat-file', '-t', 'ann-tag']).trim()).toBe('tag')
    expect(fixture.git(['tag', '-l', '--format=%(contents)', 'ann-tag']).trim()).toBe('Annotated release')
  })

  test('rebases directly onto a tag and opens interactive rebase when chosen', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('base.txt', 'base\n')
      f.commit('Base', '2026-11-01T09:00:00Z')

      // Tag sits on a side branch ahead of Base.
      f.git(['checkout', '-q', '-b', 'release'])
      await f.write('rel.txt', 'rel\n')
      f.commit('Release prep', '2026-11-01T10:00:00Z')
      f.git(['tag', 'v1.0.0'])

      // main advances separately so it is diverged from v1.0.0.
      f.git(['checkout', '-q', 'main'])
      await f.write('main.txt', 'main\n')
      f.commit('Main work', '2026-11-01T11:00:00Z')
    })

    const tagSha = fixture.git(['rev-parse', 'v1.0.0^{commit}']).trim()
    const { page } = await open(fixture)

    const tagLabel = page.locator('[data-ref-kind="tag"][data-ref-name="v1.0.0"]')
    await tagLabel.waitFor()

    // Interactive rebase opens the rebase view.
    await tagLabel.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Interactive rebase main onto v1.0.0…', exact: true }).click()
    await page.getByText('Interactive rebase').waitFor()
    await page.getByRole('button', { name: 'Cancel', exact: true }).click()

    // Direct rebase immediately replays main onto v1.0.0.
    await tagLabel.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Rebase main onto v1.0.0', exact: true }).click()
    await waitFor(() => fixture.git(['rev-parse', 'HEAD~1']).trim(), (sha) => sha === tagSha, 'main to rebase onto v1.0.0')
    expect(subjects(fixture)).toEqual(['Main work', 'Release prep', 'Base'])
  })

  test('explains tag changes in a new auto-sent agent chat with tag context', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('base.txt', 'base\n')
      f.commit('Base', '2026-11-01T09:00:00Z')
      f.git(['tag', '-a', 'v1.0.0', '-m', 'Initial release'])

      await f.write('a.txt', 'a\n')
      f.commit('Add a', '2026-11-01T10:00:00Z')
    })

    const endpoint = await standInAi(
      (prompt) => {
        if (prompt.includes('Generate sessionName')) return JSON.stringify({ sessionName: 'Explain v1.0.0' })
        return prompt.includes('Explain') ? 'Tag v1.0.0 marks the initial release commit.' : 'ok'
      },
      'openai',
    )
    try {
      const { page } = await open(fixture)
      await configureAi(page, endpoint.url, 'stand-in', 'openai', AI_KEY)

      const tagLabel = page.locator('[data-ref-kind="tag"][data-ref-name="v1.0.0"]')
      await tagLabel.waitFor()
      await tagLabel.click({ button: 'right' })
      await page.getByRole('menuitem', { name: 'Explain tag changes…', exact: true }).click()

      await page.getByTestId('chat-panel').waitFor()
      await page.getByTestId('chat-user').locator('[data-context-kind="tag"]').waitFor()
      expect(await page.getByTestId('chat-user').last().textContent()).toContain('Explain')
      await page.getByTestId('chat-assistant').last().getByText('Tag v1.0.0 marks the initial release commit.').waitFor()
    } finally {
      await endpoint.close()
    }
  })
})
