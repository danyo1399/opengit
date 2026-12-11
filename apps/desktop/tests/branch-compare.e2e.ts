import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures, type Fixture } from './fixture'
import { launchApp, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

async function setupDivergedWithCherryPick(): Promise<Fixture> {
  return createFixture(async (f) => {
    await f.write('base.txt', 'base\n')
    f.commit('Base', '2026-11-01T09:00:00Z')

    f.git(['checkout', '-q', '-b', 'feature'])
    await f.write('shared.txt', 'shared line\n')
    const sharedFeatureSha = f.commit('Shared change', '2026-11-01T10:00:00Z')
    await f.write('feature-only.txt', 'feature line\n')
    f.commit('Feature only change', '2026-11-01T11:00:00Z')

    f.git(['checkout', '-q', 'main'])
    await f.write('main-only.txt', 'main line\n')
    f.commit('Main only change', '2026-11-01T12:00:00Z')
    f.git(['cherry-pick', sharedFeatureSha], {
      GIT_AUTHOR_DATE: '2026-11-01T10:00:00Z',
      GIT_COMMITTER_DATE: '2026-11-01T13:00:00Z',
    })

    // Leave an uncommitted working-tree change on main for Option 3 verification.
    await f.write('base.txt', 'base\nworking edit\n')
  })
}

async function open(fixture: Fixture): Promise<LaunchedApp> {
  app = await launchApp({ openPath: fixture.dir })
  await app.page.getByTestId('repo-view').waitFor()
  await app.page.getByTestId('graph-row').first().waitFor()
  return app
}

describe('branch commit comparison', () => {
  test('compares two branches, marks rebased/cherry-picked commits as applied, filters them, scopes diffs, swaps, and compares with working tree', async () => {
    const fixture = await setupDivergedWithCherryPick()
    const { page } = await open(fixture)

    // 1. Open two-way Compare view from the feature branch context menu.
    await page.locator('[data-ref-kind="local"][data-ref-name="feature"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Compare with main', exact: true }).click()
    await page.getByTestId('compare-view').waitFor()

    const aheadSection = page.getByTestId('compare-section-ahead')
    const behindSection = page.getByTestId('compare-section-behind')

    // 2. Verify rebased/cherry-picked commit on ahead side is marked applied and unique commit is unapplied.
    const aheadShared = aheadSection.locator('[data-testid="compare-commit"]', { hasText: 'Shared change' })
    const aheadUnique = aheadSection.locator('[data-testid="compare-commit"]', { hasText: 'Feature only change' })
    await aheadShared.waitFor()
    await aheadUnique.waitFor()
    expect(await aheadShared.getAttribute('data-applied')).toBe('true')
    await aheadShared.getByTestId('compare-applied-badge').waitFor()
    expect(await aheadUnique.getAttribute('data-applied')).toBe('false')

    // 3. Verify behind side also marks its cherry-picked counterpart applied and main-only commit unapplied.
    const behindShared = behindSection.locator('[data-testid="compare-commit"]', { hasText: 'Shared change' })
    const behindUnique = behindSection.locator('[data-testid="compare-commit"]', { hasText: 'Main only change' })
    await behindShared.waitFor()
    await behindUnique.waitFor()
    expect(await behindShared.getAttribute('data-applied')).toBe('true')
    expect(await behindUnique.getAttribute('data-applied')).toBe('false')

    // 4. Toggle "Hide applied" and verify applied commits disappear while unapplied ones stay.
    await page.getByTestId('compare-hide-applied').click()
    expect(await aheadSection.locator('[data-testid="compare-commit"]').count()).toBe(1)
    expect(await behindSection.locator('[data-testid="compare-commit"]').count()).toBe(1)
    await aheadUnique.waitFor()
    await behindUnique.waitFor()

    // 5. Click the unapplied commit on feature and inspect its scoped file list and diff.
    await aheadUnique.getByRole('button').first().click()
    await page.getByTestId('compare-files').locator('[data-file="feature-only.txt"]').waitFor()
    await page.getByTestId('compare-diff').getByText('feature line').waitFor()

    // 6. Swap branches and verify base/compare selectors flip.
    await page.getByTestId('compare-swap').click()
    expect(await page.getByTestId('compare-base-select').getAttribute('data-value')).toBe('feature')
    expect(await page.getByTestId('compare-target-select').getAttribute('data-value')).toBe('main')
    await page.getByTestId('compare-section-ahead').locator('[data-testid="compare-commit"]', { hasText: 'Main only change' }).waitFor()

    // 7. Close Compare view and test "Compare with working directory" from branch menu (Option 3).
    await page.getByTestId('close-view').click()
    await page.locator('[data-ref-kind="local"][data-ref-name="feature"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Compare with working directory', exact: true }).click()
    await page.getByTestId('diff-title').waitFor()
    expect(await page.getByTestId('diff-title').textContent()).toContain('feature compared with the working directory')
    await page.locator('[data-file="base.txt"]').click()
    await page.getByText('working edit').waitFor()
  })
})
