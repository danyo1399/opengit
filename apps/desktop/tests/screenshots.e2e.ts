/**
 * The screenshots in the README, taken from the built app showing a small but
 * lifelike project. The test rewrites files in the repository, so it only runs
 * when asked to:
 *
 *   OPENGIT_SCREENSHOTS=1 pnpm --filter opengit e2e tests/screenshots.e2e.ts
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { expect, test } from 'vitest'
import { createFixture, cleanupFixtures, type Fixture } from './fixture'
import { launchApp, waitFor } from './harness'

const outputDir = path.join(import.meta.dirname, '..', '..', '..', 'docs', 'screenshots')

/** A moment in the project's history; fixed dates keep the graph in a known order. */
const at = (day: number, hour: number) => `2026-11-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:00:00Z`

const SEARCH = (extra: string) => `import { tokenize } from './tokenize'

/** Every line of \`lines\` that contains every token of \`query\`. */
export function search(lines: readonly string[], query: string): number[] {
  const tokens = tokenize(query)
  const found: number[] = []
  lines.forEach((line, index) => {
    if (tokens.every((token) => line.includes(token))) found.push(index)
  })
  return found
}
${extra}`

const GRAPH = (gap: string) => `/** Vertical distance between two rows of the commit graph. */
export const ROW_HEIGHT = 28

/** Lanes are drawn with this much room between them. */
export const LANE_GAP = ${gap}

export function laneX(lane: number): number {
  return 24 + lane * LANE_GAP
}
`

/** Two weeks of work on three branches, a merge, a release and a remote. */
async function project(): Promise<Fixture> {
  return createFixture(async (f) => {
    await f.write('README.md', '# opengit demo\n\nA small project for screenshots.\n')
    await f.write('package.json', JSON.stringify({ name: 'demo', version: '1.0.0', private: true }, null, 2) + '\n')
    await f.write('src/index.ts', "export const answer = 41\n")
    f.commit('Initial commit', at(14, 9))
    await f.write('src/greeting.ts', 'export function greet(name: string): string {\n  return `Hello, ${name}!`\n}\n')
    f.commit('Add a greeting', at(15, 10), ['Grace Hopper', 'grace@example.com'])

    await f.git(['checkout', '-q', '-b', 'feature/search'])
    await f.write('src/tokenize.ts', "export function tokenize(query: string): string[] {\n  return query.toLowerCase().split(/\\s+/).filter(Boolean)\n}\n")
    await f.write('src/search.ts', SEARCH(''))
    f.commit('Add a search index builder', at(17, 11), ['Mary Jackson', 'mary@example.com'])
    await f.write('src/highlight.ts', 'export function highlight(line: string, tokens: readonly string[]): string {\n  for (const token of tokens) line = line.replaceAll(token, `**${token}**`)\n  return line\n}\n')
    await f.write('src/search.ts', SEARCH("export { highlight } from './highlight'\n"))
    f.commit('Highlight matches in the results', at(18, 14), ['Mary Jackson', 'mary@example.com'])

    await f.git(['checkout', '-q', 'main'])
    await f.write('src/index.ts', 'export const answer = 42\n')
    f.commit('Fix the answer', at(19, 9))
    // Committed by hand so that the merge gets a date of its own.
    await f.git(['merge', '--no-commit', '-q', 'feature/search'])
    await f.git(['commit', '-q', '-m', "Merge branch 'feature/search'"], { GIT_AUTHOR_DATE: at(20, 16), GIT_COMMITTER_DATE: at(20, 16) })
    await f.git(['tag', '-a', 'v1.0.0', '-m', 'First stable release'])

    // Both of these change the same lines of the graph module, so merging them conflicts.
    await f.git(['checkout', '-q', '-b', 'feature/compact'])
    await f.write('src/graph.ts', GRAPH('18'))
    f.commit('Compact the graph rows', at(22, 10), ['Linus Torvalds', 'linus@example.com'])
    await f.write('src/graph.ts', GRAPH('16'))
    await f.write('README.md', '# opengit demo\n\nA small project for screenshots. Rows of the graph are 28 pixels apart.\n')
    f.commit('Speed up the lane assignment', at(23, 11), ['Linus Torvalds', 'linus@example.com'])

    await f.git(['checkout', '-q', 'main'])
    await f.write('src/graph.ts', GRAPH('22'))
    await f.write('src/toolbar.ts', 'export const TOOLBAR_HEIGHT = 44\n')
    f.commit('Tidy the toolbar', at(24, 15))

    await f.git(['init', '--bare', '-q', '-b', 'main', f.path('origin.git')])
    await f.git(['remote', 'add', 'origin', f.path('origin.git')])
    await f.git(['push', '-q', '-u', 'origin', 'main', 'feature/search'])
    await f.git(['remote', 'set-head', 'origin', '-a'])
  })
}

/** Work in progress: one change staged, one not, and a new file. */
async function workInProgress(f: Fixture): Promise<void> {
  await f.write('src/search.ts', SEARCH("export { fuzzy } from './fuzzy'\n"))
  await f.git(['add', 'src/search.ts'])
  await f.write('src/graph.ts', GRAPH('20'))
  await f.write('src/fuzzy.ts', '/** A score for how well `candidate` matches `query`, from 0 to 1. */\nexport function fuzzy(candidate: string, query: string): number {\n  const hits = [...query].filter((letter) => candidate.includes(letter)).length\n  return query.length === 0 ? 1 : hits / query.length\n}\n')
}

test.skipIf(!process.env.OPENGIT_SCREENSHOTS)('the README screenshots', { timeout: 120_000 }, async () => {
  const fixture = await project()
  const app = await launchApp({ openPath: fixture.dir })
  try {
    const { page } = app
    await fs.mkdir(outputDir, { recursive: true })
    // A larger window than the tests use, so that nothing is cramped.
    await (await app.electron.browserWindow(page)).evaluate((window) => window.setContentSize(1680, 1000))
    const shot = (name: string) => page.screenshot({ path: path.join(outputDir, `${name}.png`) })
    const row = (sha: string) => page.locator(`[data-testid="graph-row"][data-sha="${sha}"]`)
    const subject = (text: string) => fixture.git(['log', '--all', '--format=%H', '--grep=^' + text + '$']).trim().split('\n')[0]

    await page.getByTestId('repo-view').waitFor()
    await page.locator('[data-branch="origin/feature/search"]').waitFor()
    await row(subject('Speed up the lane assignment')).waitFor()

    // A commit's changes, on both sides of the diff.
    await row(subject('Speed up the lane assignment')).click()
    await page.getByTestId('commit-title').waitFor()
    await page.getByTestId('diff-view').waitFor()
    await shot('commit-view')
    await page.keyboard.press('Escape')
    await page.getByTestId('graph-row').first().waitFor()

    // Planning a rebase.
    await row(subject('Fix the answer')).click({ button: 'right' })
    await page.getByRole('menuitem', { name: /Rebase main onto this commit/ }).click()
    await page.getByTestId('rebase-title').waitFor()
    await shot('interactive-rebase')
    await page.getByRole('button', { name: 'Cancel', exact: true }).click()

    // Resolving a conflict in the merge tool.
    await page.locator('[data-branch="feature/compact"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: /Merge feature\/compact into main/ }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Merge', exact: true }).click()
    await page.getByTestId('resolve-conflicts').waitFor()
    await page.getByTestId('resolve-conflicts').click()
    await page.getByTestId('merge-tool').waitFor()
    await page.getByTestId('take-theirs').first().waitFor()
    // The toast about the conflicts would sit over the output: wait for it to go.
    await page.locator('.og-toast').waitFor({ state: 'detached', timeout: 15_000 })
    await shot('merge-tool')
    await page.getByTestId('merge-tool').getByRole('button', { name: 'Abort', exact: true }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Abort merge' }).click()
    await waitFor(async () => page.getByTestId('operation-banner').count(), (count) => count === 0, 'the merge to be aborted')
    expect(fixture.git(['status', '--porcelain']).trim()).toBe('')

    // The repository view: the graph, the panels, and work in progress waiting for a commit.
    // The app picks up files changed outside it.
    await workInProgress(fixture)
    await page.locator('[data-testid="staged-files"] [data-file="src/search.ts"]').waitFor()
    await page.locator('[data-testid="unstaged-files"] [data-file="src/fuzzy.ts"]').waitFor()
    await page.getByRole('textbox', { name: 'Commit summary' }).fill('Add fuzzy matching to the search')
    await page.waitForTimeout(600)
    await shot('repo-view')

    // Nothing in the repository itself was changed by taking the screenshots.
    expect(fixture.git(['status', '--porcelain'])).toBe(' M src/graph.ts\nM  src/search.ts\n?? src/fuzzy.ts\n')
    expect(fixture.git(['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe('main')
  } finally {
    await app.close()
    await cleanupFixtures()
  }
})
