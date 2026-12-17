import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures, type Fixture } from './fixture'
import { configureAi, ensureSectionOpen, launchApp, standInAgentModel, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  await app?.close()
  app = null
  for (const cleanup of cleanups.splice(0)) await cleanup()
  await cleanupFixtures()
})

const ago = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString()

async function setupGitHubFixture(): Promise<Fixture> {
  return createFixture(async (f) => {
    await f.write('README.md', '# demo\n')
    const first = f.commit('First', '2026-11-01T10:00:00Z')
    f.git(['remote', 'add', 'origin', 'https://github.com/octocat/demo.git'])
    f.git(['update-ref', 'refs/remotes/origin/main', first])
    f.git(['branch', '--set-upstream-to=origin/main', 'main'])

    const issue7 = {
      number: 7,
      title: 'Nothing works',
      state: 'OPEN',
      stateReason: '',
      author: { login: 'linus' },
      url: 'https://github.com/octocat/demo/issues/7',
      createdAt: ago(400),
      updatedAt: ago(50),
      labels: [{ name: 'bug' }],
      assignees: [{ login: 'ada' }],
    }
    const issue12 = {
      number: 12,
      title: 'Crash on merge',
      state: 'OPEN',
      stateReason: '',
      author: { login: 'grace' },
      url: 'https://github.com/octocat/demo/issues/12',
      createdAt: ago(300),
      updatedAt: ago(20),
      labels: [{ name: 'ready' }],
      assignees: [{ login: 'ada' }],
    }

    await fs.mkdir(f.path('bin'), { recursive: true })
    await fs.writeFile(f.path('issues.json'), JSON.stringify([issue7, issue12]))
    await fs.writeFile(f.path('ready.json'), JSON.stringify([issue12]))
    await fs.writeFile(
      f.path('issue-7.json'),
      JSON.stringify({
        ...issue7,
        body: 'Initial **issue** description for #7.',
        comments: [
          {
            author: { login: 'ada' },
            createdAt: ago(10),
            url: 'https://github.com/octocat/demo/issues/7#issuecomment-1',
            body: 'Reproduced on main branch.',
          },
        ],
      }),
    )
    await fs.writeFile(
      f.path('issue-12.json'),
      JSON.stringify({
        ...issue12,
        body: 'Merge dialog crashes after resolving conflicts.',
        comments: [],
      }),
    )

    const ghScript = `#!/bin/sh
D='${f.root}'
case "$1 $2" in
  'api user') echo ada ;;
  'auth status') echo '{"hosts":{"github.com":[{"state":"success","active":true,"host":"github.com","login":"ada"}]}}' ;;
  'pr list') echo '[]' ;;
  'run list') echo '[]' ;;
  'issue list')
    case "$*" in
      *label:ready*) cat "$D/ready.json" ;;
      *) cat "$D/issues.json" ;;
    esac ;;
  'issue view') cat "$D/issue-$3.json" ;;
  *) echo '[]' ;;
esac
`
    await fs.writeFile(path.join(f.path('bin'), 'gh'), ghScript, { mode: 0o755 })
  })
}

describe('GitHub issue Add to chat', () => {
  test('attaches GitHub issues from default list and saved filters, deduplicates chips, and delivers full issue details to chat', async () => {
    const model = await standInAgentModel({
      streamText: async (emit) => {
        emit('I reviewed issue #7 and its comment.')
      },
    })
    cleanups.push(model.close)

    const fixture = await setupGitHubFixture()
    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, model.url)
    await ensureSectionOpen(page, 'issues')

    // Verify chat starts closed so Add to chat proves it opens chat automatically.
    expect(await page.getByTestId('chat-panel').count()).toBe(0)

    // 1. Right-click a GitHub issue in the default list -> Add to chat sits below Assign to agent…
    const issue7Row = page.getByTestId('issue-7')
    await issue7Row.waitFor()
    await issue7Row.click({ button: 'right' })
    const menuItems = await page.getByRole('menuitem').allInnerTexts()
    const triageIdx = menuItems.findIndex((text) => text.includes('Triage with agent…'))
    const assignIdx = menuItems.findIndex((text) => text.includes('Assign to agent…'))
    const addToChatIdx = menuItems.findIndex((text) => text.trim() === 'Add to chat')
    expect(triageIdx).toBeGreaterThanOrEqual(0)
    expect(assignIdx).toBe(triageIdx + 1)
    expect(addToChatIdx).toBe(assignIdx + 1)

    await page.getByRole('menuitem', { name: 'Add to chat', exact: true }).click()
    await page.getByTestId('chat-panel').waitFor()

    const pending = page.getByTestId('chat-context')
    const chip = pending.locator('[data-context-kind="issue"]')
    await chip.waitFor()
    expect(await chip.textContent()).toContain('#7 Nothing works')
    expect(await chip.getAttribute('title')).toContain('GitHub Issue octocat/demo#7: Nothing works')
    expect(await chip.getAttribute('title')).toContain('Labels: bug')
    await expect.poll(() => page.getByTestId('chat-input').evaluate((el) => document.activeElement === el)).toBe(true)

    // 2. Adding the same issue again deduplicates the chip.
    await issue7Row.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Add to chat', exact: true }).click()
    expect(await pending.locator('[data-context-kind="issue"]').count()).toBe(1)

    // 3. Create a saved filter group and verify Add to chat works on saved-filter issue items too.
    await page.getByTestId('issue-filter-create').click()
    const dialog = page.getByTestId('github-filter-dialog')
    await dialog.waitFor()
    await dialog.getByTestId('github-filter-name').fill('Ready')
    await dialog.getByTestId('github-filter-query').fill('label:ready')
    await dialog.getByTestId('github-filter-submit').click()
    await expect.poll(() => dialog.count()).toBe(0)

    const savedIssue12 = page.getByTestId('saved-filter-issue-12')
    await savedIssue12.waitFor()
    await savedIssue12.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Add to chat', exact: true }).click()
    expect(await pending.locator('[data-context-kind="issue"]').count()).toBe(2)
    expect(await pending.locator('[data-context-kind="issue"]').nth(1).textContent()).toContain('#12 Crash on merge')

    // Remove the #12 chip so only #7 is sent.
    await pending.locator('[data-context-kind="issue"]').nth(1).locator('button').click()
    expect(await pending.locator('[data-context-kind="issue"]').count()).toBe(1)

    // 4. Send a message and verify full GitHub issue details (body + comments) reach the model and transcript renders the chip.
    await expect.poll(() => page.getByTestId('chat-model').inputValue()).toBe('standin/stand-in')
    await page.getByTestId('chat-input').fill('Investigate this issue')
    await page.getByTestId('chat-input').press('Enter')

    await page.getByTestId('chat-user').locator('[data-context-kind="issue"]').waitFor()
    expect(await page.getByTestId('chat-user').locator('[data-context-kind="issue"]').textContent()).toContain('#7 Nothing works')
    await expect.poll(() => page.getByTestId('chat-context').count()).toBe(0)
    await page.getByTestId('chat-assistant').filter({ hasText: 'I reviewed issue #7 and its comment.' }).waitFor()

    expect(model.requests.length).toBeGreaterThanOrEqual(1)
    const sent = JSON.stringify(model.requests[0])
    expect(sent).toContain('<git-context kind=\\"issue\\" number=\\"7\\" repo=\\"octocat/demo\\" state=\\"open\\"')
    expect(sent).toContain('Initial **issue** description for #7.')
    expect(sent).toContain('Reproduced on main branch.')

    // 5. Follow-up message must not re-send the already delivered issue context.
    const requestsBefore = model.requests.length
    await page.getByTestId('chat-input').fill('Follow up')
    await page.getByTestId('chat-input').press('Enter')
    await expect.poll(() => model.requests.length).toBeGreaterThan(requestsBefore)
    const followUpLastMsg = JSON.stringify((model.requests[requestsBefore] as { messages?: unknown[] })?.messages?.slice(-1))
    expect(followUpLastMsg).not.toContain('<git-context kind=\\"issue\\"')
  })
})
