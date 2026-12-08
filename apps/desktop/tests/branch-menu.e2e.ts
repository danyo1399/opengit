import { promises as fs } from 'node:fs'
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

/** Four commits on main, the first of them pushed to a bare "origin" that main tracks. */
async function fourCommits(): Promise<Fixture> {
  return createFixture(async (f) => {
    await f.write('base.txt', 'base\n')
    f.commit('Base', '2026-11-01T09:00:00Z')
    f.git(['init', '--bare', '-q', '-b', 'main', f.path('origin.git')])
    f.git(['remote', 'add', 'origin', f.path('origin.git')])
    f.git(['push', '-q', '-u', 'origin', 'main'])
    await f.write('a.txt', 'a\n')
    f.commit('Add a', '2026-11-01T10:00:00Z')
    await f.write('b.txt', 'b\n')
    f.commit('Add b', '2026-11-01T11:00:00Z')
    await f.write('c.txt', 'c\n')
    f.commit('Add c', '2026-11-01T12:00:00Z')
  })
}

async function open(fixture: Fixture, picks?: string[]): Promise<LaunchedApp> {
  app = await launchApp({ openPath: fixture.dir, picks })
  await app.page.getByTestId('repo-view').waitFor()
  await app.page.getByTestId('graph-row').first().waitFor()
  return app
}

describe('the menu of a branch label in the graph', () => {
  test('offers what can be done with the branch and with the commit at its tip', async () => {
    const fixture = await fourCommits()
    const { page } = await open(fixture)
    await page.locator('[data-ref-kind="local"][data-ref-name="main"]').click({ button: 'right' })
    for (const item of [
      'Pull',
      'Push',
      'Force push…',
      'Set upstream',
      'Unset upstream',
      'Checkout this commit',
      'Create worktree from this commit…',
      'Create branch here…',
      'Edit commit message…',
      'Revert commit',
      'Drop commit…',
      'Move commit down',
      'Apply patch…',
      'Rename branch…',
      'Delete branch…',
      'Copy branch name',
      'Copy commit sha',
      'Create patch from commit…',
      'Solo',
      'Create tag here…',
      'Create annotated tag here…',
    ]) {
      await page.getByRole('menuitem', { name: item, exact: true }).waitFor()
    }
    // The tip is HEAD: the current branch is not reset to it, nor is it picked onto itself.
    expect(await page.getByRole('menuitem', { name: 'Cherry-pick commit' }).count()).toBe(0)
    expect(await page.getByRole('menuitem', { name: /^Reset main/ }).count()).toBe(0)
    // The upstream it has is the one checked in the list of remote branches.
    await page.getByRole('menuitem', { name: 'Set upstream', exact: true }).hover()
    await page.getByRole('menuitemcheckbox', { name: 'origin/main' }).or(page.getByRole('menuitem', { name: 'origin/main' })).first().waitFor()
  })

  test('edits a commit message, moves a commit down and drops one, each replaying the commits above it', async () => {
    const fixture = await fourCommits()
    const { page } = await open(fixture)
    const label = page.locator('[data-ref-kind="local"][data-ref-name="main"]')

    await label.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Edit commit message…' }).click()
    const form = page.getByRole('dialog')
    await form.getByLabel('Message', { exact: true }).fill('Add c, properly')
    await form.getByRole('button', { name: 'Save message' }).click()
    await waitFor(async () => subjects(fixture), (list) => list[0] === 'Add c, properly', 'the reworded commit')
    expect(subjects(fixture)).toEqual(['Add c, properly', 'Add b', 'Add a', 'Base'])
    await page.locator('[data-testid="graph-row"]', { hasText: 'Add c, properly' }).waitFor()

    const b = fixture.git(['rev-parse', 'HEAD~1']).trim()
    await page.locator(`[data-testid="graph-row"][data-sha="${b}"]`).click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Move commit down' }).click()
    await waitFor(async () => subjects(fixture), (list) => list[1] === 'Add a', 'the commit moved down')
    expect(subjects(fixture)).toEqual(['Add c, properly', 'Add a', 'Add b', 'Base'])
    const movedTip = fixture.git(['rev-parse', 'HEAD']).trim()
    await page.locator(`[data-testid="graph-row"][data-sha="${movedTip}"]`).waitFor()

    await label.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Drop commit…' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Drop commit', exact: true }).click()
    await waitFor(async () => subjects(fixture), (list) => list.length === 3, 'the dropped commit gone')
    expect(subjects(fixture)).toEqual(['Add a', 'Add b', 'Base'])
    expect(await fixture.exists('c.txt')).toBe(false)
  })

  test('saves the commit at the tip as a patch, and applies a patch file to the working tree', async () => {
    const fixture = await fourCommits()
    const patch = fixture.path('add-c.patch')
    const { page } = await open(fixture, [patch, patch])
    const label = page.locator('[data-ref-kind="local"][data-ref-name="main"]')

    await label.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Create patch from commit…' }).click()
    await page.getByText('Patch saved').waitFor()
    expect(await fs.readFile(patch, 'utf8')).toContain('Subject: [PATCH] Add c')

    fixture.git(['reset', '-q', '--hard', 'HEAD~1'])
    await label.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Apply patch…' }).click()
    await page.getByText('Patch applied').waitFor()
    expect(await fixture.read('c.txt')).toBe('c\n')
    expect(subjects(fixture)[0]).toBe('Add b')
  })

  test('offers worktree actions on a linked worktree branch label: open, fast-forward, remove worktree, and remove worktree and delete branch', async () => {
    const fixture = await fourCommits()
    const footerPath = fixture.path('repo.worktrees/footer')
    const topicPath = fixture.path('repo.worktrees/topic')
    // Start footer behind main so "Fast-forward footer to main" is offered, and topic on its own commit so it never overflows into "+N".
    fixture.git(['worktree', 'add', '-b', 'footer', footerPath, 'HEAD~1'])
    fixture.git(['worktree', 'add', '-b', 'topic', topicPath, 'HEAD~2'])
    const realMain = await fs.realpath(fixture.dir)
    const realFooter = await fs.realpath(footerPath)
    const realTopic = await fs.realpath(topicPath)

    const { page } = await open(fixture)
    const footerLabel = page.locator('[data-ref-kind="local"][data-ref-name="footer"]')
    await footerLabel.waitFor()
    await footerLabel.click({ button: 'right' })

    for (const item of [
      'Pull',
      'Push',
      'Force push…',
      'Set upstream',
      'Fast-forward footer to main',
      'Merge footer into main…',
      'Rebase main onto footer…',
      'Open worktree from footer',
      'Checkout this commit',
      'Create worktree from this commit…',
      'Create branch here…',
      'Cherry-pick commit',
      'Revert commit',
      'Rename branch…',
      'Remove this worktree…',
      'Remove worktree and delete branch…',
      'Copy branch name',
      'Copy commit sha',
      'Create patch from commit…',
      'Solo',
      'Create tag here…',
      'Create annotated tag here…',
    ]) {
      await page.getByRole('menuitem', { name: item, exact: true }).waitFor()
    }
    // Checkout and Delete branch are replaced by Open worktree and Remove worktree actions.
    expect(await page.getByRole('menuitem', { name: 'Checkout', exact: true }).count()).toBe(0)
    expect(await page.getByRole('menuitem', { name: 'Delete branch…', exact: true }).count()).toBe(0)

    // Fast-forward footer to main updates both the ref and the linked worktree cleanly.
    await page.getByRole('menuitem', { name: 'Fast-forward footer to main', exact: true }).click()
    const mainSha = fixture.git(['rev-parse', 'main']).trim()
    await waitFor(() => fixture.git(['rev-parse', 'footer']).trim(), (sha) => sha === mainSha, 'footer to fast-forward to main')
    expect(fixture.git(['-C', footerPath, 'status', '--porcelain']).trim()).toBe('')

    // Open worktree from footer switches the repository tab in place.
    await footerLabel.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Open worktree from footer', exact: true }).click()
    const footerTab = page.locator(`[data-tab-id="repo:${realFooter}"]`)
    await footerTab.waitFor()
    await expect.poll(() => footerTab.getAttribute('aria-selected')).toBe('true')
    expect(await page.locator('[data-tab-id^="repo:"]').count()).toBe(1)

    // Inside the linked worktree: main offers Open worktree and disables Delete branch (main worktree cannot be removed).
    await page.locator('[data-ref-kind="local"][data-ref-name="main"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Open worktree from main', exact: true }).waitFor()
    expect(await page.getByRole('menuitem', { name: 'Remove this worktree…', exact: true }).count()).toBe(0)
    expect(await page.getByRole('menuitem', { name: 'Remove worktree and delete branch…', exact: true }).count()).toBe(0)
    expect(await page.getByRole('menuitem', { name: 'Delete branch…', exact: true }).getAttribute('aria-disabled')).toBe('true')

    // Returning to main via Open worktree from main switches the same tab back to main.
    await page.getByRole('menuitem', { name: 'Open worktree from main', exact: true }).click()
    const mainTab = page.locator(`[data-tab-id="repo:${realMain}"]`)
    await expect.poll(() => mainTab.getAttribute('aria-selected')).toBe('true')
    expect(await page.locator('[data-tab-id^="repo:"]').count()).toBe(1)

    // Remove this worktree removes the folder while keeping the branch.
    await footerLabel.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Remove this worktree…', exact: true }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Remove worktree', exact: true }).click()
    await waitFor(() => fixture.git(['worktree', 'list', '--porcelain']), (list) => !list.includes(realFooter), 'footer worktree to be removed')
    await expect.poll(() => footerTab.count()).toBe(0)
    expect(fixture.git(['branch', '--list', 'footer']).trim()).toBe('footer')

    // Open topic in the same tab, then choose "Remove worktree and delete branch…" from its own current branch label.
    const topicLabel = page.locator('[data-ref-kind="local"][data-ref-name="topic"]')
    await topicLabel.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Open worktree from topic', exact: true }).click()
    const topicTab = page.locator(`[data-tab-id="repo:${realTopic}"]`)
    await topicTab.waitFor()
    await expect.poll(() => topicTab.getAttribute('aria-selected')).toBe('true')
    expect(await page.locator('[data-tab-id^="repo:"]').count()).toBe(1)

    await page.locator('[data-ref-kind="local"][data-ref-name="topic"]').click({ button: 'right' })
    expect(await page.getByRole('menuitem', { name: 'Open worktree from topic', exact: true }).count()).toBe(0)
    await page.getByRole('menuitem', { name: 'Remove worktree and delete branch…', exact: true }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Remove and delete branch', exact: true }).click()
    await waitFor(() => fixture.git(['worktree', 'list', '--porcelain']), (list) => !list.includes(realTopic), 'topic worktree to be removed')
    await waitFor(() => fixture.git(['branch', '--list', 'topic']).trim(), (list) => list === '', 'topic branch to be deleted')
    await expect.poll(() => topicTab.count()).toBe(0)
    await expect.poll(() => mainTab.getAttribute('aria-selected')).toBe('true')
    expect(await page.locator('[data-tab-id^="repo:"]').count()).toBe(1)
    expect(await page.locator('.og-toast--error').count()).toBe(0)
  })

  test('offers optional deletion of linked remote branches when removing a worktree and deleting its branch', async () => {
    const fixture = await fourCommits()
    const originDir = fixture.path('origin.git')
    const forkDir = fixture.path('fork.git')
    fixture.git(['init', '--bare', '-q', '-b', 'main', forkDir])
    fixture.git(['remote', 'add', 'fork', forkDir])

    const keepRemotePath = fixture.path('repo.worktrees/keep-remote')
    const topicPath = fixture.path('repo.worktrees/topic')
    fixture.git(['worktree', 'add', '-b', 'keep-remote', keepRemotePath, 'HEAD~1'])
    fixture.git(['push', '-q', 'origin', 'keep-remote'])
    fixture.git(['worktree', 'add', '-b', 'topic', topicPath, 'HEAD~2'])
    fixture.git(['push', '-q', '-u', 'origin', 'topic'])
    fixture.git(['push', '-q', 'fork', 'topic'])

    const realKeepRemote = await fs.realpath(keepRemotePath)
    const realTopic = await fs.realpath(topicPath)

    const { page } = await open(fixture)

    // Leaving the remote checkbox unchecked keeps the remote branch intact.
    const keepLabel = page.locator('[data-ref-kind="local"][data-ref-name="keep-remote"]')
    await keepLabel.waitFor()
    await keepLabel.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Remove worktree and delete branch…', exact: true }).click()
    const keepDialog = page.getByRole('dialog')
    const keepRemoteCheck = keepDialog.getByLabel('Also delete remote branch "origin/keep-remote"')
    await keepRemoteCheck.waitFor()
    expect(await keepRemoteCheck.isChecked()).toBe(false)
    await keepDialog.getByRole('button', { name: 'Remove and delete branch', exact: true }).click()
    await waitFor(() => fixture.git(['worktree', 'list', '--porcelain']), (list) => !list.includes(realKeepRemote), 'keep-remote worktree to be removed')
    await waitFor(() => fixture.git(['branch', '--list', 'keep-remote']).trim(), (list) => list === '', 'keep-remote local branch to be deleted')
    expect(fixture.gitIn(originDir, ['branch', '--list', 'keep-remote']).trim()).toBe('keep-remote')
    expect(fixture.git(['branch', '-r', '--list', 'origin/keep-remote']).trim()).toBe('origin/keep-remote')

    // Checking a linked remote branch deletes it on the remote as well, while unchecked remotes stay untouched.
    const topicLabel = page.locator('[data-ref-kind="local"][data-ref-name="topic"]')
    await topicLabel.waitFor()
    await topicLabel.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Remove worktree and delete branch…', exact: true }).click()
    const topicDialog = page.getByRole('dialog')
    const originCheck = topicDialog.getByLabel('Also delete remote branch "origin/topic"')
    const forkCheck = topicDialog.getByLabel('Also delete remote branch "fork/topic"')
    await originCheck.waitFor()
    await forkCheck.waitFor()
    expect(await originCheck.isChecked()).toBe(false)
    expect(await forkCheck.isChecked()).toBe(false)
    await originCheck.check()
    await topicDialog.getByRole('button', { name: 'Remove and delete branch', exact: true }).click()
    await waitFor(() => fixture.git(['worktree', 'list', '--porcelain']), (list) => !list.includes(realTopic), 'topic worktree to be removed')
    await waitFor(() => fixture.git(['branch', '--list', 'topic']).trim(), (list) => list === '', 'topic local branch to be deleted')
    await waitFor(() => fixture.gitIn(originDir, ['branch', '--list', 'topic']).trim(), (list) => list === '', 'origin/topic remote branch to be deleted')
    expect(fixture.git(['branch', '-r', '--list', 'origin/topic']).trim()).toBe('')
    expect(fixture.gitIn(forkDir, ['branch', '--list', 'topic']).trim()).toBe('topic')
    expect(fixture.git(['branch', '-r', '--list', 'fork/topic']).trim()).toBe('fork/topic')
    expect(await page.locator('.og-toast--error').count()).toBe(0)
  })

  test('offers full remote branch label actions including remote links, worktree creation, Pin to Left, and Explain branch changes', async () => {
    const fixture = await fourCommits()
    const baseSha = fixture.git(['rev-parse', 'origin/main']).trim()
    const tipSha = fixture.git(['rev-parse', 'main']).trim()
    // Add a GitHub-hosted remote pointing at the same base commit to test remote web link actions.
    fixture.git(['remote', 'add', 'github', 'https://github.com/octocat/demo.git'])
    fixture.git(['update-ref', 'refs/remotes/github/main', baseSha])

    const endpoint = await standInAi(
      (prompt) => {
        if (prompt.includes('Generate sessionName')) return JSON.stringify({ sessionName: 'Explain main' })
        return prompt.includes('Explain') ? 'This branch adds files a, b, and c on top of Base.' : 'ok'
      },
      'openai',
    )
    try {
      const { page } = await open(fixture)
      await configureAi(page, endpoint.url, 'stand-in', 'openai', AI_KEY)

      // Stand in for the clipboard so we can verify copied links and shas.
      await page.evaluate(() => {
        const holder = window as unknown as { copied?: string }
        Object.defineProperty(navigator, 'clipboard', {
          value: { writeText: async (text: string) => void (holder.copied = text), readText: async () => '' },
          configurable: true,
        })
      })
      const copied = () => page.evaluate(() => (window as unknown as { copied?: string }).copied)

      const remoteLabel = page.locator('[data-ref-kind="remote"][data-ref-name="github/main"]')
      await remoteLabel.waitFor()
      await remoteLabel.click({ button: 'right' })

      for (const item of [
        'Checkout main',
        'Merge github/main into main…',
        'Pull github/main into main…',
        'Rebase main onto github/main…',
        'Checkout this commit',
        'Create worktree from github/main…',
        'Create worktree from this commit…',
        'Create branch here…',
        'Cherry-pick commit',
        'Reset main to this commit',
        'Revert commit',
        'Explain branch changes…',
        'Delete on remote…',
        'Copy branch name',
        'Copy commit sha',
        'Copy link to branch: github/main',
        'Copy link to this commit on remote: github',
        'Create patch from commit…',
        'Pin to Left',
        'Hide',
        'Solo',
        'Create tag here…',
        'Create annotated tag here…',
      ]) {
        await page.getByRole('menuitem', { name: item, exact: true }).waitFor()
      }

      // Copy link to remote branch and commit on GitHub.
      await page.getByRole('menuitem', { name: 'Copy link to branch: github/main', exact: true }).click()
      expect(await copied()).toBe('https://github.com/octocat/demo/tree/main')

      await remoteLabel.click({ button: 'right' })
      await page.getByRole('menuitem', { name: 'Copy link to this commit on remote: github', exact: true }).click()
      expect(await copied()).toBe(`https://github.com/octocat/demo/commit/${baseSha}`)

      // Pin to Left moves github/main's commit to lane 0 and pushes newer unpinned commits to lane 1.
      const baseRow = page.locator(`[data-testid="graph-row"][data-sha="${baseSha}"]`)
      const tipRow = page.locator(`[data-testid="graph-row"][data-sha="${tipSha}"]`)
      await expect.poll(() => tipRow.getAttribute('data-lane')).toBe('0')

      await remoteLabel.click({ button: 'right' })
      await page.getByRole('menuitem', { name: 'Pin to Left', exact: true }).click()
      await expect.poll(() => baseRow.getAttribute('data-lane')).toBe('0')
      await expect.poll(() => tipRow.getAttribute('data-lane')).toBe('1')
      await expect.poll(() => remoteLabel.getAttribute('data-ref-pinned')).toBe('true')

      // Unpin from Left restores lane 0 to the newest commit.
      await remoteLabel.click({ button: 'right' })
      await page.getByRole('menuitem', { name: 'Unpin from Left', exact: true }).click()
      await expect.poll(() => tipRow.getAttribute('data-lane')).toBe('0')
      await expect.poll(() => remoteLabel.getAttribute('data-ref-pinned')).toBeNull()

      // Explain branch changes opens a new agent chat with branch context and auto-sends.
      await page.locator('[data-ref-kind="local"][data-ref-name="main"]').click({ button: 'right' })
      await page.getByRole('menuitem', { name: 'Explain branch changes…', exact: true }).click()
      await page.getByTestId('chat-panel').waitFor()
      await page.getByTestId('chat-user').locator('[data-context-kind="branch"]').waitFor()
      expect(await page.getByTestId('chat-user').last().textContent()).toContain('Explain')
      await page.getByTestId('chat-assistant').last().getByText('This branch adds files a, b, and c on top of Base.').waitFor()
      await page.getByTestId('chat-close').click()
      await page.getByTestId('chat-panel').waitFor({ state: 'detached' })

      // Create worktree from github/main creates a linked worktree on a new branch at github/main.
      const wtPath = fixture.path('repo.worktrees/from-remote')
      await remoteLabel.click({ button: 'right' })
      await page.getByRole('menuitem', { name: 'Create worktree from github/main…', exact: true }).click()
      const dialog = page.getByRole('dialog')
      await dialog.getByRole('textbox', { name: 'Folder' }).fill(wtPath)
      await dialog.getByLabel('New branch name').fill('from-remote')
      await dialog.getByRole('button', { name: 'Create worktree', exact: true }).click()
      await waitFor(() => fixture.git(['worktree', 'list']), (list) => list.includes('[from-remote]'), 'the worktree from github/main')
      expect(fixture.git(['rev-parse', 'from-remote']).trim()).toBe(baseSha)
    } finally {
      await endpoint.close()
    }
  })

  test('force pushes a rebased non-current branch from its graph label, both directly and after a rejected push', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('base.txt', 'base\n')
      f.commit('Base', '2026-11-01T09:00:00Z')
      f.git(['init', '--bare', '-q', '-b', 'main', f.path('origin.git')])
      f.git(['remote', 'add', 'origin', f.path('origin.git')])
      f.git(['push', '-q', '-u', 'origin', 'main'])

      f.git(['checkout', '-q', '-b', 'feature'])
      await f.write('feature.txt', 'feature\n')
      f.commit('Feature work', '2026-11-01T10:00:00Z')
      f.git(['push', '-q', '-u', 'origin', 'feature'])

      f.git(['checkout', '-q', '-b', 'topic', 'main'])
      await f.write('topic.txt', 'topic\n')
      f.commit('Topic work', '2026-11-01T11:00:00Z')
      f.git(['push', '-q', '-u', 'origin', 'topic'])

      f.git(['checkout', '-q', 'main'])
      await f.write('main.txt', 'main\n')
      f.commit('Main advance', '2026-11-01T12:00:00Z')

      // Rebase both non-current branches onto the advanced main so their histories diverge from origin.
      f.git(['rebase', '-q', 'main', 'feature'], { GIT_AUTHOR_DATE: '2026-11-01T13:00:00Z', GIT_COMMITTER_DATE: '2026-11-01T13:00:00Z' })
      f.git(['rebase', '-q', 'main', 'topic'], { GIT_AUTHOR_DATE: '2026-11-01T14:00:00Z', GIT_COMMITTER_DATE: '2026-11-01T14:00:00Z' })
      f.git(['checkout', '-q', 'main'])
    })

    const origin = fixture.path('origin.git')
    const featureSha = fixture.git(['rev-parse', 'feature']).trim()
    const topicSha = fixture.git(['rev-parse', 'topic']).trim()
    const mainSha = fixture.git(['rev-parse', 'main']).trim()
    expect(fixture.gitIn(origin, ['rev-parse', 'feature']).trim()).not.toBe(featureSha)
    expect(fixture.gitIn(origin, ['rev-parse', 'topic']).trim()).not.toBe(topicSha)

    const { page } = await open(fixture)

    // 1. Direct "Force push…" from the rebased non-current branch's graph label.
    const featureLabel = page.locator('[data-ref-kind="local"][data-ref-name="feature"]')
    await featureLabel.waitFor()
    await featureLabel.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Force push…', exact: true }).click()
    const directDialog = page.getByRole('dialog')
    await directDialog.getByRole('heading', { name: 'Force push "feature"?' }).waitFor()
    await directDialog.getByRole('button', { name: 'Force push', exact: true }).click()
    await waitFor(
      () => fixture.gitIn(origin, ['rev-parse', 'feature']).trim(),
      (sha) => sha === featureSha,
      'the direct force push to update origin/feature',
    )
    await page.locator('.og-toast', { hasText: 'Force pushed feature' }).waitFor()
    expect(fixture.git(['symbolic-ref', '--short', 'HEAD']).trim()).toBe('main')
    expect(fixture.git(['rev-parse', 'HEAD']).trim()).toBe(mainSha)

    // 2. Plain "Push" on a rebased non-current branch offers a force push when the remote rejects it.
    const topicLabel = page.locator('[data-ref-kind="local"][data-ref-name="topic"]')
    await topicLabel.waitFor()
    await topicLabel.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Push', exact: true }).click()
    const rejectedDialog = page.getByRole('dialog')
    await rejectedDialog.getByRole('heading', { name: 'Push rejected' }).waitFor()
    await rejectedDialog.getByRole('button', { name: 'Force push', exact: true }).click()
    await waitFor(
      () => fixture.gitIn(origin, ['rev-parse', 'topic']).trim(),
      (sha) => sha === topicSha,
      'the rejected-push force push to update origin/topic',
    )
    await page.locator('.og-toast', { hasText: 'Force pushed topic' }).waitFor()
    expect(fixture.git(['symbolic-ref', '--short', 'HEAD']).trim()).toBe('main')
    expect(fixture.git(['rev-parse', 'HEAD']).trim()).toBe(mainSha)
  })
})
