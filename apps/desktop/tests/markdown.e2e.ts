import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures, type Fixture } from './fixture'
import { launchApp, openChanges, waitFor, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

const MAC = process.platform === 'darwin'
const SAVE = MAC ? 'Meta+s' : 'Control+s'
const FUZZY = MAC ? 'Meta+p' : 'Control+p'

/** A 1×1 PNG. */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')

const README = [
  '# Demo',
  '',
  'A **bold** word and `inline code`.',
  '',
  '## Install',
  '',
  '- [x] Done thing',
  '- [ ] Todo thing',
  '',
  '1. First',
  '2. Second',
  '',
  '```ts',
  'const answer = 42',
  '```',
  '',
  '| Option | Meaning |',
  '| --- | --- |',
  '| `--all` | Everything |',
  '',
  '> A quote.',
  '',
  'See the [guide](docs/guide.md) and [the web](https://example.com/web). Raw <b>html</b> stays as text.',
  '',
  '![A diagram](img/diagram.png)',
  '',
].join('\n')

const GUIDE = ['# Guide', '', 'Back to the [README](../README.md).', ''].join('\n')

async function project(): Promise<Fixture> {
  return createFixture(async (fixture) => {
    await fixture.write('README.md', README)
    await fixture.write('docs/guide.md', GUIDE)
    await fixture.mkdir('img')
    await fs.writeFile(fixture.path('repo/img/diagram.png'), PNG)
    fixture.commit('Write the documentation', '2026-11-01T10:00:00Z')
  })
}

type Page = LaunchedApp['page']

async function open(fixture: Fixture, picks: string[] = []): Promise<LaunchedApp> {
  app = await launchApp({ openPath: fixture.dir, picks })
  await app.page.getByTestId('repo-view').waitFor()
  await app.page.getByTestId('graph-row').first().waitFor()
  return app
}

/** From the commit, through the file's diff, to the file itself. */
async function showFile(page: Page, file: string): Promise<void> {
  await page.getByTestId('graph-row').first().click()
  await page.getByTestId('diff-file-list').locator(`[data-file="${file}"]`).click()
  await page.getByRole('button', { name: 'View file' }).click()
  await page.getByTestId('file-title').filter({ hasText: file }).waitFor()
}

describe('Markdown preview', () => {
  test('shows a Markdown file rendered, with its code coloured, its tables, links and images; its text is a switch away', async () => {
    const fixture = await project()
    const { page, screenshot } = await open(fixture)
    await showFile(page, 'README.md')
    const view = page.getByTestId('markdown-view')
    await view.waitFor()

    // The document's structure, as elements.
    expect(await view.getByRole('heading', { level: 1 }).innerText()).toBe('Demo')
    expect(await view.getByRole('heading', { level: 2 }).innerText()).toBe('Install')
    expect(await view.locator('strong').innerText()).toBe('bold')
    expect(await view.locator('code.og-markdown__inline').allInnerTexts()).toEqual(['inline code', '--all'])
    // A task list: two boxes, the first ticked, neither to be ticked here.
    const boxes = view.getByRole('checkbox')
    expect(await boxes.count()).toBe(2)
    expect(await boxes.nth(0).isDisabled()).toBe(true)
    expect(await boxes.nth(0).isChecked()).toBe(true)
    expect(await boxes.nth(1).isChecked()).toBe(false)
    // A table with a header and a row.
    expect(await view.getByRole('table').innerText()).toContain('Everything')
    expect(await view.getByRole('columnheader', { name: 'Option' }).count()).toBe(1)
    expect(await view.getByRole('cell', { name: 'Everything' }).count()).toBe(1)
    expect(await view.locator('blockquote').innerText()).toBe('A quote.')
    // Fenced code is shown as code, with the colours of its language.
    const block = view.locator('pre .og-markdown__code')
    expect(await block.innerText()).toContain('const answer = 42')
    await expect.poll(() => block.locator('span[style]').count()).toBeGreaterThan(0)

    // Links: to the web, with its address; to a file of the repository, by its path.
    const web = view.getByRole('link', { name: 'the web' })
    expect(await web.getAttribute('href')).toBe('https://example.com/web')
    expect(await view.getByRole('link', { name: 'guide' }).getAttribute('title')).toBe('docs/guide.md')
    // HTML in the file is text, not markup.
    expect(await view.locator('b').count()).toBe(0)
    expect(await view.innerText()).toContain('Raw <b>html</b> stays as text.')

    // An image next to the file is read and shown.
    const image = view.getByRole('img', { name: 'A diagram' })
    await expect.poll(() => image.evaluate((element: HTMLImageElement) => [element.naturalWidth, element.src.slice(0, 22)])).toEqual([1, 'data:image/png;base64,'])
    await screenshot('markdown-preview')

    // The text of the file, and the rendering again.
    await page.getByRole('radio', { name: 'Source' }).click()
    await view.waitFor({ state: 'detached' })
    await expect.poll(() => page.locator('.og-code').first().innerText()).toContain('# Demo')
    await page.getByRole('radio', { name: 'Preview' }).click()
    await view.waitFor()

    // A link to another file opens that file where this one is, and its link comes back.
    await view.getByRole('link', { name: 'guide' }).click()
    await page.getByTestId('file-title').filter({ hasText: 'docs/guide.md' }).waitFor()
    await expect.poll(() => page.getByTestId('markdown-view').getByRole('heading', { level: 1 }).innerText()).toBe('Guide')
    await page.getByTestId('markdown-view').getByRole('link', { name: 'README' }).click()
    await page.getByTestId('file-title').filter({ hasText: 'README.md' }).waitFor()
    await expect.poll(() => page.getByTestId('markdown-view').getByRole('heading', { level: 1 }).innerText()).toBe('Demo')
  })

  test('opens https links via left-click and right-click Open link in browser without navigating the app window', async () => {
    const fixture = await project()
    const { page, userDataDir } = await open(fixture)
    await showFile(page, 'README.md')
    const view = page.getByTestId('markdown-view')
    await view.waitFor()

    const openedLinksPath = path.join(userDataDir, 'opened-links.txt')
    const initialUrl = page.url()
    const web = view.getByRole('link', { name: 'the web' })

    await web.click()
    await expect.poll(() => fs.readFile(openedLinksPath, 'utf8').catch(() => '')).toBe('https://example.com/web\n')
    expect(page.url()).toBe(initialUrl)
    expect(await page.locator('.og-toast--error').count()).toBe(0)

    await web.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Open link in browser' }).click()
    await expect
      .poll(() => fs.readFile(openedLinksPath, 'utf8').catch(() => ''))
      .toBe('https://example.com/web\nhttps://example.com/web\n')
    expect(page.url()).toBe(initialUrl)
    expect(await page.locator('.og-toast--error').count()).toBe(0)
  })

  test('an image that is missing is said to be, rather than shown broken', async () => {
    const fixture = await project()
    await fixture.write('docs/picture.md', '# With a picture\n\n![A logo](img/logo.png)\n')
    fixture.commit('Add a page', '2026-11-01T11:00:00Z')
    const { page } = await open(fixture)
    await showFile(page, 'docs/picture.md')
    const missing = page.getByTestId('markdown-view').getByRole('img', { name: 'A logo (not found)' })
    await missing.waitFor()
    expect(await missing.innerText()).toContain('A logo')
    expect(await page.getByTestId('markdown-view').locator('img').count()).toBe(0)
  })

  test('"Edit a file…" in the fuzzy finder opens the file picked for editing, and the preview follows the save', async () => {
    const fixture = await project()
    const readme = path.join(await fs.realpath(fixture.dir), 'README.md')
    const { page } = await open(fixture, [readme])

    await page.keyboard.press(FUZZY)
    await page.locator('.og-fuzzy__input').fill('Edit a file')
    await page.getByRole('dialog', { name: 'Fuzzy finder' }).getByRole('option', { name: /Edit a file/ }).click()
    const editor = page.getByRole('textbox', { name: 'File content' })
    await editor.waitFor()
    expect(await page.getByTestId('file-title').innerText()).toContain('README.md')
    expect(await editor.inputValue()).toContain('# Demo')

    // A heading is added and saved.
    await page.keyboard.press(MAC ? 'Meta+ArrowDown' : 'Control+End')
    await page.keyboard.press('ArrowLeft')
    await page.keyboard.type('\n## Added from the app')
    await page.keyboard.press(SAVE)
    await waitFor(() => fixture.read('README.md'), (text) => text.endsWith('## Added from the app\n'), 'the file to be saved')

    // Left, and opened again from its change, the working tree's file shows the addition rendered.
    await page.keyboard.press('Escape')
    await page.getByTestId('graph-row').first().waitFor()
    await openChanges(page)
    await page.locator('[data-testid="unstaged-files"] [data-file="README.md"]').click()
    await page.getByRole('button', { name: 'View file' }).click()
    await page.getByTestId('markdown-view').getByRole('heading', { level: 2, name: 'Added from the app' }).waitFor()
  })

  test('renders safe HTML img tags while keeping other HTML and fenced img tags as text', async () => {
    const fixture = await project()
    await fixture.write(
      'docs/screenshots.md',
      [
        '# Screenshots',
        '',
        '<img width="100" height="50" alt="Local HTML diagram" src="../img/diagram.png" />',
        '',
        'Inline <img alt="Inline diagram" src="/img/diagram.png" /> and raw <b>html</b> stays as text.',
        '',
        '```html',
        '<img src="../img/diagram.png" alt="In code block" />',
        '```',
        '',
      ].join('\n'),
    )
    fixture.commit('Add HTML image examples', '2026-11-01T12:00:00Z')
    const { page } = await open(fixture)
    await showFile(page, 'docs/screenshots.md')
    const view = page.getByTestId('markdown-view')
    await view.waitFor()

    const htmlImage = view.getByRole('img', { name: 'Local HTML diagram' })
    await expect.poll(() => htmlImage.evaluate((element: HTMLImageElement) => [element.naturalWidth, element.getAttribute('width'), element.src.slice(0, 22)])).toEqual([1, '100', 'data:image/png;base64,'])

    const inlineImage = view.getByRole('img', { name: 'Inline diagram' })
    await expect.poll(() => inlineImage.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(1)

    expect(await view.locator('b').count()).toBe(0)
    expect(await view.innerText()).toContain('raw <b>html</b> stays as text.')
    expect(await view.locator('pre .og-markdown__code').innerText()).toContain('<img src="../img/diagram.png" alt="In code block" />')
  })

  test('renders YAML frontmatter as a collapsible metadata card without affecting Source mode', async () => {
    const fixture = await project()
    await fixture.write(
      'docs/spec.md',
      [
        '---',
        'title: Design Spec',
        'version: 2',
        'draft: false',
        'homepage: https://example.com/spec',
        'tags:',
        '  - markdown',
        '  - frontmatter',
        'owner:',
        '  team: Desktop',
        '---',
        '# Specification',
        '',
        'Details here.',
        '',
      ].join('\n'),
    )
    fixture.commit('Add frontmatter document', '2026-11-01T13:00:00Z')
    const { page } = await open(fixture)
    await showFile(page, 'docs/spec.md')

    const view = page.getByTestId('markdown-view')
    const fm = view.getByTestId('markdown-frontmatter')
    await fm.waitFor()

    expect(await fm.innerText()).toContain('title')
    expect(await fm.innerText()).toContain('Design Spec')
    expect(await fm.innerText()).toContain('2')
    expect(await fm.innerText()).toContain('false')
    expect(await fm.innerText()).toContain('markdown')
    expect(await fm.innerText()).toContain('frontmatter')
    expect(await fm.innerText()).toContain('Desktop')
    expect(await fm.getByRole('link', { name: 'https://example.com/spec' }).getAttribute('href')).toBe('https://example.com/spec')

    // Frontmatter must not be interpreted as a Setext heading or Markdown table.
    expect(await view.getByRole('heading', { level: 1 }).innerText()).toBe('Specification')
    expect(await view.getByRole('heading', { level: 2 }).count()).toBe(0)
    expect(await view.getByRole('table').count()).toBe(0)

    // Collapse and re-expand the frontmatter card.
    const toggle = fm.getByTestId('markdown-frontmatter-toggle')
    expect(await toggle.getAttribute('aria-expanded')).toBe('true')
    await toggle.click()
    expect(await toggle.getAttribute('aria-expanded')).toBe('false')
    expect(await fm.locator('.og-markdown__fm-grid').count()).toBe(0)
    await toggle.click()
    expect(await toggle.getAttribute('aria-expanded')).toBe('true')
    expect(await fm.locator('.og-markdown__fm-grid').count()).toBe(1)

    // Source view preserves raw frontmatter text.
    await page.getByRole('radio', { name: 'Source' }).click()
    await view.waitFor({ state: 'detached' })
    await expect.poll(() => page.locator('.og-code').first().innerText()).toContain('title: Design Spec')
    await page.getByRole('radio', { name: 'Preview' }).click()
    await fm.waitFor()
  })

  test('shows an error banner and raw YAML when frontmatter is malformed', async () => {
    const fixture = await project()
    await fixture.write(
      'docs/bad-fm.md',
      [
        '---',
        'title: [unclosed',
        'author: Ada',
        '---',
        '# Body still renders',
        '',
      ].join('\n'),
    )
    fixture.commit('Add malformed frontmatter document', '2026-11-01T14:00:00Z')
    const { page } = await open(fixture)
    await showFile(page, 'docs/bad-fm.md')

    const view = page.getByTestId('markdown-view')
    const fmError = view.getByTestId('markdown-frontmatter-error')
    await fmError.waitFor()
    expect(await fmError.innerText()).toContain('Invalid YAML frontmatter')
    expect(await view.getByTestId('markdown-frontmatter').innerText()).toContain('title: [unclosed')
    expect(await view.getByRole('heading', { level: 1 }).innerText()).toBe('Body still renders')
  })

  test('renders Mermaid diagrams alongside highlighted code, supports Source toggle and theme switching', async () => {
    const fixture = await project()
    await fixture.write(
      'docs/diagrams.md',
      [
        '# Architecture',
        '',
        '```mermaid',
        'flowchart TD',
        '  A[Start] --> B[Finish]',
        '```',
        '',
        '```ts',
        'export const ready = true',
        '```',
        '',
        '```mermaid',
        'sequenceDiagram',
        '  Alice->>Bob: Hello',
        '```',
        '',
      ].join('\n'),
    )
    fixture.commit('Add mermaid diagrams', '2026-11-01T15:00:00Z')
    const { page } = await open(fixture)
    await showFile(page, 'docs/diagrams.md')

    const view = page.getByTestId('markdown-view')
    await view.waitFor()
    const diagrams = view.getByTestId('markdown-mermaid')
    await expect.poll(() => diagrams.count()).toBe(2)

    for (let i = 0; i < 2; i++) {
      const svg = diagrams.nth(i).getByTestId('markdown-mermaid-svg').locator('svg')
      await svg.waitFor()
      await expect
        .poll(() =>
          svg.evaluate((el) => {
            const rect = el.getBoundingClientRect()
            return rect.width > 0 && rect.height > 0
          }),
        )
        .toBe(true)
    }

    expect(await diagrams.nth(0).getByTestId('markdown-mermaid-svg').innerText()).toContain('Start')
    expect(await diagrams.nth(0).getByTestId('markdown-mermaid-svg').innerText()).toContain('Finish')
    expect(await diagrams.nth(1).getByTestId('markdown-mermaid-svg').innerText()).toContain('Alice')
    expect(await diagrams.nth(1).getByTestId('markdown-mermaid-svg').innerText()).toContain('Bob')

    // Regular code block still renders with syntax highlighting.
    const tsCode = view.locator('pre .og-markdown__code')
    expect(await tsCode.innerText()).toContain('export const ready = true')
    await expect.poll(() => tsCode.locator('span[style]').count()).toBeGreaterThan(0)

    // Toggle first diagram to Source and back to Diagram.
    const toggle = diagrams.nth(0).getByTestId('markdown-mermaid-toggle')
    await toggle.click()
    expect(await toggle.getAttribute('aria-pressed')).toBe('true')
    expect(await diagrams.nth(0).locator('pre .og-markdown__code').innerText()).toContain('flowchart TD')
    await toggle.click()
    expect(await toggle.getAttribute('aria-pressed')).toBe('false')
    await diagrams.nth(0).getByTestId('markdown-mermaid-svg').locator('svg').waitFor()

    // Switching theme re-renders diagrams cleanly.
    const darkSvg = await diagrams.nth(0).getByTestId('markdown-mermaid-svg').innerHTML()
    await page.getByRole('button', { name: 'Application menu' }).click()
    await page.getByRole('menuitem', { name: 'Switch to light theme' }).click()
    await waitFor(
      () => page.evaluate(() => document.documentElement.dataset.theme),
      (theme) => theme === 'light',
      'light theme',
    )
    await expect
      .poll(async () => {
        const lightSvg = await diagrams.nth(0).getByTestId('markdown-mermaid-svg').innerHTML()
        return lightSvg !== darkSvg && lightSvg.includes('<svg')
      })
      .toBe(true)
    await expect
      .poll(() =>
        diagrams
          .nth(0)
          .getByTestId('markdown-mermaid-svg')
          .locator('svg')
          .evaluate((el) => {
            const rect = el.getBoundingClientRect()
            return rect.width > 0 && rect.height > 0
          }),
      )
      .toBe(true)
  })

  test('falls back to error message and source when a Mermaid diagram is invalid', async () => {
    const fixture = await project()
    await fixture.write(
      'docs/bad-mermaid.md',
      [
        '# Broken Diagram',
        '',
        '```mermaid',
        'flowchart TD',
        '  A --> [broken',
        '```',
        '',
        '## After broken diagram',
        '',
      ].join('\n'),
    )
    fixture.commit('Add invalid mermaid diagram', '2026-11-01T16:00:00Z')
    const { page } = await open(fixture)
    await showFile(page, 'docs/bad-mermaid.md')

    const view = page.getByTestId('markdown-view')
    const mermaid = view.getByTestId('markdown-mermaid')
    const err = mermaid.getByTestId('markdown-mermaid-error')
    await err.waitFor()
    expect(await err.innerText()).toContain('Could not render Mermaid diagram')
    expect(await mermaid.locator('pre .og-markdown__code').innerText()).toContain('A --> [broken')
    expect(await view.getByRole('heading', { level: 2, name: 'After broken diagram' }).count()).toBe(1)

    // Mermaid must not leave orphan error SVGs attached directly to document.body.
    expect(await page.evaluate(() => document.querySelectorAll('body > svg, body > div[id^="dog-mermaid-"]').length)).toBe(0)
  })
})
