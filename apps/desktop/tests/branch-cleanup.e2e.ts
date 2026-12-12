import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures, type Fixture } from './fixture'
import { launchApp, waitFor, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

async function setupCleanupFixture(): Promise<{ fixture: Fixture; remoteDir: string }> {
  let remoteDir = ''
  const fixture = await createFixture(async (f) => {
    remoteDir = f.path('origin.git')
    f.git(['init', '--bare', '-q', '-b', 'main', remoteDir])
    f.git(['remote', 'add', 'origin', remoteDir])

    await f.write('base.txt', 'line 1\nline 2\nline 3\n')
    f.commit('Base commit', '2026-11-01T09:00:00Z')
    f.git(['push', '-q', '-u', 'origin', 'main'])

    // 1. Direct ancestor merged local branch
    f.git(['checkout', '-q', '-b', 'feat/merged-local'])
    await f.write('merged-local.txt', 'merged local\n')
    f.commit('Merged local change', '2026-11-01T10:00:00Z')
    f.git(['checkout', '-q', 'main'])
    f.git(['merge', '--no-ff', '-m', 'Merge feat/merged-local', 'feat/merged-local'])

    // 2. Rebased local branch (2 commits whose patches exist on main with different SHAs)
    f.git(['checkout', '-q', '-b', 'feat/rebased-local'])
    await f.write('rebased-1.txt', 'rebased part 1\n')
    const r1 = f.commit('Rebased part 1', '2026-11-01T11:00:00Z')
    await f.write('rebased-2.txt', 'rebased part 2\n')
    const r2 = f.commit('Rebased part 2', '2026-11-01T11:05:00Z')

    // 3. Squash-merged local branch (2 commits squashed into 1 on main)
    f.git(['checkout', '-q', 'main'])
    f.git(['checkout', '-q', '-b', 'feat/squashed-local'])
    await f.write('sq-1.txt', 'squash part 1\n')
    f.commit('Squash part 1', '2026-11-01T12:00:00Z')
    await f.write('sq-2.txt', 'squash part 2\n')
    f.commit('Squash part 2', '2026-11-01T12:05:00Z')

    // 4. Completely unmerged local branch
    f.git(['checkout', '-q', 'main'])
    f.git(['checkout', '-q', '-b', 'feat/unmerged'])
    await f.write('unmerged.txt', 'not merged yet\n')
    f.commit('Unmerged work', '2026-11-01T13:00:00Z')

    // 5. Partially rebased branch (1 commit on main + 1 commit NOT on main)
    f.git(['checkout', '-q', 'main'])
    f.git(['checkout', '-q', '-b', 'feat/partial-rebased'])
    await f.write('partial-1.txt', 'partial 1\n')
    const p1 = f.commit('Partial part 1', '2026-11-01T14:00:00Z')
    await f.write('partial-2.txt', 'partial 2\n')
    f.commit('Partial part 2', '2026-11-01T14:05:00Z')

    // 6. Remote-only rebased branch (push before advancing main, then delete local ref)
    f.git(['checkout', '-q', 'main'])
    f.git(['checkout', '-q', '-b', 'feat/rebased-remote'])
    await f.write('remote-rebased.txt', 'remote rebased\n')
    const rr1 = f.commit('Remote rebased work', '2026-11-01T15:00:00Z')
    f.git(['push', '-q', 'origin', 'feat/rebased-remote'])
    f.git(['checkout', '-q', 'main'])
    f.git(['branch', '-D', 'feat/rebased-remote'])

    // 7. Remote-only directly merged branch
    f.git(['push', '-q', 'origin', 'feat/merged-local:refs/heads/feat/merged-remote'])

    // Advance main with cherry-picked / squashed commits so SHAs differ
    await f.write('main-extra.txt', 'main moved\n')
    f.commit('Advance main', '2026-11-01T16:00:00Z')
    f.git(['cherry-pick', r1, r2, p1, rr1], {
      GIT_AUTHOR_DATE: '2026-11-01T11:00:00Z',
      GIT_COMMITTER_DATE: '2026-11-01T16:30:00Z',
    })
    f.git(['merge', '--squash', 'feat/squashed-local'])
    f.commit('Squash merge feat/squashed-local', '2026-11-01T17:00:00Z')
    f.git(['push', '-q', 'origin', 'main'])
    f.git(['fetch', '-q', 'origin'])
    f.git(['remote', 'set-head', 'origin', 'main'])
  })
  return { fixture, remoteDir }
}

async function open(fixture: Fixture): Promise<LaunchedApp> {
  app = await launchApp({ openPath: fixture.dir })
  await app.page.getByTestId('repo-view').waitFor()
  await app.page.getByTestId('graph-row').first().waitFor()
  return app
}

function localBranchNames(fixture: Fixture): string[] {
  return fixture
    .git(['for-each-ref', '--format=%(refname:short)', 'refs/heads'])
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
}

function remoteBranchNames(fixture: Fixture, remoteDir: string): string[] {
  return fixture
    .gitIn(remoteDir, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
}

describe('merged branch cleanup utility', () => {
  test('picks target branch, identifies ancestor/patch-id/squash merged local and remote branches, filters, and deletes only user-selected branches', async () => {
    const { fixture, remoteDir } = await setupCleanupFixture()
    const { page } = await open(fixture)

    // 1. Open cleanup view from the Local section header button.
    await page.getByTestId('cleanup-merged-branches-btn').click()
    await page.getByTestId('branch-cleanup-view').waitFor()
    await page.getByTestId('cleanup-choose-target').waitFor()

    // 2. Choose `main` as target via quick-pick.
    await page.locator('[data-testid="cleanup-quick-pick"][data-branch="main"]').click()
    await page.getByTestId('cleanup-table').waitFor()

    // 3. Verify matched rows and their match kinds.
    const row = (name: string) => page.locator(`[data-testid="cleanup-row"][data-branch="${name}"]`)
    await row('feat/merged-local').waitFor()
    expect(await row('feat/merged-local').getAttribute('data-kind')).toBe('local')
    expect(await row('feat/merged-local').getAttribute('data-match')).toBe('ancestor')

    expect(await row('feat/rebased-local').getAttribute('data-kind')).toBe('local')
    expect(await row('feat/rebased-local').getAttribute('data-match')).toBe('patch-id')

    expect(await row('feat/squashed-local').getAttribute('data-kind')).toBe('local')
    expect(await row('feat/squashed-local').getAttribute('data-match')).toBe('squash')

    expect(await row('origin/feat/merged-remote').getAttribute('data-kind')).toBe('remote')
    expect(await row('origin/feat/merged-remote').getAttribute('data-match')).toBe('ancestor')

    expect(await row('origin/feat/rebased-remote').getAttribute('data-kind')).toBe('remote')
    expect(await row('origin/feat/rebased-remote').getAttribute('data-match')).toBe('patch-id')

    // 4. Unmerged, partially rebased, and target itself must not appear.
    expect(await row('main').count()).toBe(0)
    expect(await row('feat/unmerged').count()).toBe(0)
    expect(await row('feat/partial-rebased').count()).toBe(0)

    // 5. Nothing is selected initially; Delete button is disabled.
    const deleteBtn = page.getByTestId('cleanup-delete-btn')
    expect(await deleteBtn.isDisabled()).toBe(true)

    // 6. Test scope filter (Local / Remote / All) and text filter.
    await page.getByTestId('cleanup-toolbar').getByRole('radio', { name: /^Remote/ }).click()
    expect(await row('feat/merged-local').count()).toBe(0)
    expect(await row('origin/feat/merged-remote').count()).toBe(1)

    await page.getByTestId('cleanup-toolbar').getByRole('radio', { name: /^Local/ }).click()
    expect(await row('feat/merged-local').count()).toBe(1)
    expect(await row('origin/feat/merged-remote').count()).toBe(0)

    await page.getByTestId('cleanup-toolbar').getByRole('radio', { name: /^All/ }).click()
    await page.getByTestId('cleanup-filter').fill('rebased')
    expect(await row('feat/rebased-local').count()).toBe(1)
    expect(await row('origin/feat/rebased-remote').count()).toBe(1)
    expect(await row('feat/merged-local').count()).toBe(0)
    await page.getByTestId('cleanup-filter').fill('')

    // 7. Select only `feat/rebased-local` and `origin/feat/merged-remote`.
    await row('feat/rebased-local').getByTestId('cleanup-row-checkbox').check()
    await row('origin/feat/merged-remote').getByTestId('cleanup-row-checkbox').check()

    expect(await deleteBtn.isDisabled()).toBe(false)
    expect(await deleteBtn.textContent()).toContain('Delete 2 branches')

    // 8. Trigger deletion and verify confirmation dialog warns about remote deletion and lists both branches.
    await deleteBtn.click()
    const dialog = page.getByRole('dialog')
    await dialog.waitFor()
    await dialog.getByTestId('cleanup-confirm-remote-warning').waitFor()
    const confirmListText = await dialog.getByTestId('cleanup-confirm-list').textContent()
    expect(confirmListText).toContain('feat/rebased-local')
    expect(confirmListText).toContain('origin/feat/merged-remote')

    await dialog.getByRole('button', { name: 'Delete 2 branches' }).click()

    // 9. Wait for deletion to finish and verify only selected branches were deleted in git and UI.
    await waitFor(
      async () => localBranchNames(fixture),
      (names) => !names.includes('feat/rebased-local'),
      'feat/rebased-local deleted locally',
    )
    await waitFor(
      async () => remoteBranchNames(fixture, remoteDir),
      (names) => !names.includes('feat/merged-remote'),
      'feat/merged-remote deleted on remote',
    )

    expect(localBranchNames(fixture)).toEqual(
      expect.arrayContaining(['main', 'feat/merged-local', 'feat/squashed-local', 'feat/unmerged', 'feat/partial-rebased']),
    )
    expect(remoteBranchNames(fixture, remoteDir)).toEqual(expect.arrayContaining(['main', 'feat/rebased-remote']))

    // Table refreshes and removes only the deleted rows.
    await waitFor(
      async () => await row('feat/rebased-local').count(),
      (count) => count === 0,
      'feat/rebased-local removed from table',
    )
    expect(await row('origin/feat/merged-remote').count()).toBe(0)
    await row('feat/merged-local').waitFor()
    await row('feat/squashed-local').waitFor()
    await row('origin/feat/rebased-remote').waitFor()
  })
})
