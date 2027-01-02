import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { BRANCH_PALETTE, BRANCH_PALETTE_DARK } from '@opengit/core'
import { themeBackgroundColor } from '../src/shared/settings'

/** Every stylesheet of the interface, recursively. */
function stylesheets(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const file = join(folder, entry.name)
    if (entry.isDirectory()) return stylesheets(file)
    return entry.name.endsWith('.css') ? [file] : []
  })
}

/**
 * What a stylesheet leaves open: a brace, a comment or a string. The browser
 * does not merely skip what follows: it throws rules away until it finds its
 * footing again, far past the mistake.
 */
function leftOpen(css: string): string | undefined {
  let depth = 0
  for (let at = 0; at < css.length; at++) {
    const char = css[at]
    if (char === '/' && css[at + 1] === '*') {
      const end = css.indexOf('*/', at + 2)
      if (end < 0) return `a comment opened at ${at} is never closed`
      at = end + 1
    } else if (char === '"' || char === "'") {
      let close = at + 1
      while (close < css.length && css[close] !== char) close += css[close] === '\\' ? 2 : 1
      if (close >= css.length) return `a string opened at ${at} is never closed`
      at = close
    } else if (char === '{') {
      depth++
    } else if (char === '}' && --depth < 0) {
      return `a brace closes at ${at} that nothing opened`
    }
  }
  return depth > 0 ? `${depth} brace(s) never closed` : undefined
}

describe('the stylesheets', () => {
  const desktopSrc = join(import.meta.dirname, '..', 'src')

  it('close every brace, comment and string they open', () => {
    const files = stylesheets(desktopSrc)
    expect(files.length).toBeGreaterThan(10)
    for (const file of files) expect(leftOpen(readFileSync(file, 'utf8')), file).toBeUndefined()
  })

  it('are read as the browser reads them, for what it is worth: a rule left open takes what follows', () => {
    // The mistake once made: a rule rewritten without its closing brace.
    const open = '.og-session {\n  display: grid;\n  font-size: 12px;\n\n/* a comment */\n.og-session > .og-btn__icon {\n  grid-row: 1 / span 2;\n}\n'
    expect(leftOpen(open)).toBe('1 brace(s) never closed')
    expect(leftOpen(open.replace('font-size: 12px;\n', 'font-size: 12px;\n}\n'))).toBeUndefined()
    expect(leftOpen('/* never closed\n.a { color: red }')).toMatch(/^a comment opened/)
    expect(leftOpen('.a::after { content: "unclosed } ; }\n.b { }')).toMatch(/^a string opened/)
    // Braces and comment marks inside strings are nothing.
    expect(leftOpen('.a { content: "};{/*" }\n.b::before { content: "{" }')).toBeUndefined()
    // An escaped quote inside a string is no end of it.
    const quote = "'"
    expect(leftOpen(`.a::after { content: ${quote}it${'\\'}${quote}s }${quote} }`)).toBeUndefined()
    expect(leftOpen(`.a { color: red }${'\n'}}${'\n'}`)).toMatch(/^a brace closes/)
  })
})

/** Extract custom property map (`--name: value`) inside `[data-theme='<theme>'] { ... }`. */
function themeTokens(css: string, theme: 'dark' | 'light'): Record<string, string> {
  const escaped = `[data-theme='${theme}']`
  const marker = css.indexOf(escaped)
  if (marker < 0) throw new Error(`missing block for ${escaped}`)
  const open = css.indexOf('{', marker)
  const close = css.indexOf('}', open)
  const block = css.slice(open + 1, close)
  const tokens: Record<string, string> = {}
  for (const match of block.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
    tokens[match[1]] = match[2].trim()
  }
  return tokens
}

describe('the themes', () => {
  const baseCss = readFileSync(join(import.meta.dirname, '..', 'src', 'renderer', 'src', 'styles', 'base.css'), 'utf8')

  it('define the exact same set of custom properties for dark and light modes', () => {
    const darkKeys = Object.keys(themeTokens(baseCss, 'dark')).sort()
    const lightKeys = Object.keys(themeTokens(baseCss, 'light')).sort()
    expect(darkKeys.length).toBeGreaterThan(20)
    expect(lightKeys).toEqual(darkKeys)
  })

  it('keep native window background colors aligned with theme surface tokens', () => {
    const darkTokens = themeTokens(baseCss, 'dark')
    const lightTokens = themeTokens(baseCss, 'light')
    const darkBg = themeBackgroundColor('dark')
    const lightBg = themeBackgroundColor('light')
    expect(darkBg).toMatch(/^#[0-9a-f]{6}$/i)
    expect(lightBg).toMatch(/^#[0-9a-f]{6}$/i)
    expect(darkBg.toLowerCase()).toBe(darkTokens['--bg-graph'].toLowerCase())
    expect(lightBg.toLowerCase()).toBe(lightTokens['--bg-panel'].toLowerCase())
  })

  it('keeps --branch-N and --branch-N-dark tokens in step with core palettes', () => {
    const primary: Record<number, string> = {}
    const dark: Record<number, string> = {}
    for (const match of baseCss.matchAll(/--branch-(\d+)\s*:\s*([^;]+);/g)) {
      primary[Number(match[1])] = match[2].trim()
    }
    for (const match of baseCss.matchAll(/--branch-(\d+)-dark\s*:\s*([^;]+);/g)) {
      dark[Number(match[1])] = match[2].trim()
    }
    expect(Object.keys(primary)).toHaveLength(BRANCH_PALETTE.length)
    expect(Object.keys(dark)).toHaveLength(BRANCH_PALETTE_DARK.length)
    for (let i = 0; i < BRANCH_PALETTE.length; i++) {
      expect(primary[i]).toMatch(/^#[0-9a-f]{6}$/i)
      expect(dark[i]).toMatch(/^#[0-9a-f]{6}$/i)
      expect(primary[i].toLowerCase()).toBe(BRANCH_PALETTE[i].toLowerCase())
      expect(dark[i].toLowerCase()).toBe(BRANCH_PALETTE_DARK[i].toLowerCase())
    }
  })
})

describe('diff view styles', () => {
  const diffCss = readFileSync(join(import.meta.dirname, '..', 'src', 'renderer', 'src', 'components', 'diff', 'DiffView.css'), 'utf8')

  it('does not style .og-diff__cell--context so unchanged lines keep the canvas background', () => {
    expect(diffCss).not.toMatch(/\.og-diff__cell--context(?![\w-])/)
    expect(diffCss).toContain('.og-diff__cell--context-target')
  })

  it('uses --bg-input rather than --bg-graph for diff surfaces', () => {
    expect(diffCss).not.toContain('var(--bg-graph)')
    expect(diffCss).toContain('background: var(--bg-input)')
    expect(diffCss).toContain('background-color: var(--bg-input)')
  })
})

describe('worktree card styles', () => {
  const panelsCss = readFileSync(join(import.meta.dirname, '..', 'src', 'renderer', 'src', 'styles', 'panels.css'), 'utf8')

  it('keeps the accent border on selected settled cards after settled border rules', () => {
    const settledRule = panelsCss.indexOf('.og-wtcard--settled {')
    const selectedRule = panelsCss.indexOf('.og-wtcard--selected,')
    expect(settledRule).toBeGreaterThan(-1)
    expect(selectedRule).toBeGreaterThan(settledRule)
    const selectedBlock = panelsCss.slice(selectedRule, panelsCss.indexOf('}', selectedRule) + 1)
    expect(selectedBlock).toContain('.og-wtcard--settled.og-wtcard--selected')
    expect(selectedBlock).toContain('border-color: var(--accent)')
  })
})

describe('menu styles', () => {
  const uiCss = readFileSync(join(import.meta.dirname, '..', 'src', 'renderer', 'src', 'styles', 'ui.css'), 'utf8')

  it('sizes the submenu chevron svg separately from its padded wrapper so border-box cannot collapse it', () => {
    const arrowMatch = uiCss.match(/^\.og-menu__arrow \{[^}]*\}/m)
    expect(arrowMatch).not.toBeNull()
    const arrowBlock = arrowMatch![0]
    expect(arrowBlock).toContain('flex: none;')
    expect(arrowBlock).not.toMatch(/^\s*width\s*:/m)

    const svgMatch = uiCss.match(/^\.og-menu__arrow svg \{[^}]*\}/m)
    expect(svgMatch).not.toBeNull()
    const svgBlock = svgMatch![0]
    expect(svgBlock).toContain('width: 12px;')
    expect(svgBlock).toContain('height: 12px;')
  })
})

/** Extract all declaration blocks matching an exact selector line in a CSS file. */
function ruleBlocks(css: string, selector: string): string[] {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`^${escaped}\\s*\\{([^}]*)\\}`, 'gm')
  return Array.from(css.matchAll(re), (match) => match[1])
}

/** Parse a px minimum height from either a literal `<n>px` or `var(--..., <n>px)` declaration. */
function parseDeclaredMinHeight(block: string): number | null {
  const match = block.match(/min-height\s*:\s*([^;]+);/)
  if (!match) return null
  const value = match[1].trim()
  const direct = value.match(/^(\d+(?:\.\d+)?)px$/)
  if (direct) return Number(direct[1])
  const fallback = value.match(/var\(--[\w-]+,\s*(\d+(?:\.\d+)?)px\)/)
  if (fallback) return Number(fallback[1])
  return null
}

/** Recursively collect `.tsx` files under `folder`. */
function tsxFiles(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const file = join(folder, entry.name)
    if (entry.isDirectory()) return tsxFiles(file)
    return entry.name.endsWith('.tsx') ? [file] : []
  })
}

describe('multiline textarea minimum heights', () => {
  const stylesDir = join(import.meta.dirname, '..', 'src', 'renderer', 'src', 'styles')
  const baseCss = readFileSync(join(stylesDir, 'base.css'), 'utf8')
  const uiCss = readFileSync(join(stylesDir, 'ui.css'), 'utf8')
  const preferencesCss = readFileSync(join(stylesDir, 'preferences.css'), 'utf8')
  const panelsCss = readFileSync(join(stylesDir, 'panels.css'), 'utf8')
  const viewsCss = readFileSync(join(stylesDir, 'views.css'), 'utf8')
  const issuesCss = readFileSync(join(stylesDir, 'issues.css'), 'utf8')
  const workflowsCss = readFileSync(join(stylesDir, 'workflows.css'), 'utf8')
  const botsCss = readFileSync(join(stylesDir, 'bots.css'), 'utf8')
  const agentChatCss = readFileSync(join(stylesDir, 'agentChat.css'), 'utf8')
  const remoteWebCss = readFileSync(join(import.meta.dirname, '..', 'src', 'remote-web', 'src', 'styles.css'), 'utf8')

  it('defines shared 120px minimum-height CSS tokens for Desktop and Remote Web', () => {
    expect(baseCss).toMatch(/--og-textarea-min-height\s*:\s*120px\s*;/)
    expect(remoteWebCss).toMatch(/--rw-textarea-min-height\s*:\s*120px\s*;/)
  })

  it('enforces >=120px via shared tokens on Desktop TextArea, dialog textareas, and dialog error text', () => {
    const textareaBlocks = ruleBlocks(uiCss, '.og-textarea')
    expect(textareaBlocks.length).toBeGreaterThan(0)
    expect(textareaBlocks.some((b) => b.includes('var(--og-textarea-min-height, 120px)'))).toBe(true)

    const dialogTextareaBlocks = ruleBlocks(uiCss, '.og-dialog__body > .og-field--textarea > .og-textarea')
    expect(dialogTextareaBlocks).toHaveLength(1)
    expect(dialogTextareaBlocks[0]).toContain('min-height: var(--og-textarea-min-height, 120px);')
    expect(dialogTextareaBlocks[0]).not.toContain('56px')

    const dialogFieldBlocks = ruleBlocks(uiCss, '.og-dialog__body > .og-field--textarea')
    expect(dialogFieldBlocks).toHaveLength(1)
    expect(dialogFieldBlocks[0]).toContain('var(--og-textarea-min-height, 120px)')
    expect(dialogFieldBlocks[0]).not.toContain('84px')

    expect(uiCss).toMatch(
      /\.og-dialog__body > \.og-field--textarea > \.og-error-text\s*\{\s*flex:\s*none;\s*\}/,
    )
  })

  it('enforces >=120px on every audited non-exempt specialized Desktop textarea selector', () => {
    const specialized: Array<{ css: string; selector: string; file: string }> = [
      { css: preferencesCss, selector: '.og-ai-prompt-block__textarea', file: 'preferences.css' },
      { css: panelsCss, selector: '.og-wip__description', file: 'panels.css' },
      { css: viewsCss, selector: '.og-rebase__message', file: 'views.css' },
      { css: issuesCss, selector: '.og-issue__comment-box', file: 'issues.css' },
      { css: workflowsCss, selector: '.og-workflows__textarea', file: 'workflows.css' },
      { css: workflowsCss, selector: '.og-workflows__json', file: 'workflows.css' },
    ]
    for (const { css, selector, file } of specialized) {
      const blocks = ruleBlocks(css, selector)
      expect(blocks.length, `${file} ${selector}`).toBeGreaterThan(0)
      const minHeights = blocks.map(parseDeclaredMinHeight).filter((v): v is number => v !== null)
      expect(minHeights.length, `${file} ${selector} min-height`).toBeGreaterThan(0)
      expect(Math.min(...minHeights), `${file} ${selector} min-height >= 120`).toBeGreaterThanOrEqual(120)
      expect(blocks.some((b) => b.includes('var(--og-textarea-min-height, 120px)')), `${file} ${selector} token`).toBe(
        true,
      )
    }
  })

  it('enforces >=120px on Remote Web .rw-textarea and prevents sheet body flex-shrink collapse', () => {
    const rwBlocks = ruleBlocks(remoteWebCss, '.rw-textarea')
    expect(rwBlocks.length).toBeGreaterThan(0)
    expect(rwBlocks.some((b) => b.includes('var(--rw-textarea-min-height, 120px)'))).toBe(true)
    expect(rwBlocks.some((b) => b.includes('flex-shrink: 0;'))).toBe(true)

    const sheetChildBlocks = ruleBlocks(remoteWebCss, '.rw-sheet__body > *')
    expect(sheetChildBlocks).toHaveLength(1)
    expect(sheetChildBlocks[0]).toContain('flex-shrink: 0;')
  })

  it('preserves existing larger Desktop editor floors and documented compact composer exemptions', () => {
    const largerFloors: Array<{ css: string; selector: string; min: number }> = [
      { css: preferencesCss, selector: '.og-pref__bots-about-textarea', min: 120 },
      { css: botsCss, selector: '.og-bots__skill-textarea', min: 140 },
      { css: issuesCss, selector: '.og-issue__body-textarea', min: 150 },
      { css: preferencesCss, selector: '.og-conflict-pref__field .og-textarea', min: 150 },
      { css: issuesCss, selector: '.og-create-issue__textarea', min: 160 },
      { css: workflowsCss, selector: '.og-workflows__code', min: 240 },
    ]
    for (const { css, selector, min } of largerFloors) {
      const blocks = ruleBlocks(css, selector)
      const declared = blocks.map(parseDeclaredMinHeight).filter((v): v is number => v !== null)
      expect(Math.max(...declared), selector).toBeGreaterThanOrEqual(min)
    }

    // Documented compact composer exemptions retain their existing floors.
    expect(parseDeclaredMinHeight(ruleBlocks(agentChatCss, '.og-chat__input')[0])).toBe(56)
    expect(parseDeclaredMinHeight(ruleBlocks(remoteWebCss, '.rw-composer__textarea')[0])).toBe(44)
    expect(parseDeclaredMinHeight(ruleBlocks(panelsCss, '.og-session-composer__input')[0])).toBe(80)
  })

  it('covers every raw <textarea> in Desktop and Remote Web with either a >=120px class or a documented exemption', () => {
    const auditedClasses = [
      // >=120px form/editor classes
      'og-textarea',
      'og-wip__description',
      'og-workflows__textarea',
      'og-bots__skill-textarea',
      'rw-textarea',
      // Documented exemptions (5 surfaces)
      'og-chat__input',
      'rw-composer__textarea',
      'og-session-composer__input',
      'og-editor__input',
      'og-merge-editor__input',
    ]
    const srcRoot = join(import.meta.dirname, '..', 'src')
    const files = tsxFiles(srcRoot)
    let textareaCount = 0
    for (const file of files) {
      const content = readFileSync(file, 'utf8')
      for (const match of content.matchAll(/<textarea\b[^>]*>/g)) {
        textareaCount++
        const tag = match[0]
        const hasAuditedClass = auditedClasses.some((cls) => tag.includes(cls))
        expect(hasAuditedClass, `Unaudited <textarea> in ${file}: ${tag}`).toBe(true)
      }
    }
    expect(textareaCount).toBeGreaterThanOrEqual(20)
  })
})

describe('team cards / boards styles (issue #254)', () => {
  const botsCss = readFileSync(
    join(import.meta.dirname, '..', 'src', 'renderer', 'src', 'styles', 'bots.css'),
    'utf8',
  )
  const remoteWebCss = readFileSync(
    join(import.meta.dirname, '..', 'src', 'remote-web', 'src', 'styles.css'),
    'utf8',
  )
  const boardsSubViewTsx = readFileSync(
    join(import.meta.dirname, '..', 'src', 'remote-web', 'src', 'components', 'BoardsSubView.tsx'),
    'utf8',
  )

  const desktopCardsSection = botsCss.slice(
    botsCss.indexOf('/* Team Cards / Boards sub-view') > -1
      ? botsCss.indexOf('/* Team Cards / Boards sub-view')
      : botsCss.indexOf('.og-cards-view {'),
  )
  const rwCardsStart = remoteWebCss.indexOf('.rw-cards-view {')
  const rwCardsEnd = remoteWebCss.indexOf('/* Remote Web Notifications bell', rwCardsStart)
  const rwCardsSection = remoteWebCss.slice(rwCardsStart, rwCardsEnd)

  it('uses only defined base.css tokens and no harsh var(--border) outlines in Cards sections', () => {
    for (const [label, section] of [
      ['bots.css Cards', desktopCardsSection],
      ['remote-web/src/styles.css Cards', rwCardsSection],
    ] as const) {
      expect(section.length, label).toBeGreaterThan(2000)
      expect(section, `${label} --bg-subtle`).not.toMatch(/--bg-subtle\b/)
      expect(section, `${label} --bg)`).not.toMatch(/--bg\)/)
      expect(section, `${label} --warn`).not.toMatch(/--warn\b/)
      expect(section, `${label} var(--border)`).not.toMatch(/var\(--border\)/)
    }
    // Preserve Remote Web push preferences section inside styles.css
    expect(rwCardsSection).toContain('.rw-push-prefs {')
    expect(rwCardsSection).toContain('.rw-push-pref-row {')
  })

  it('enforces the 3-tier surface ladder, canvas-height columns, quiet add-card, and 2px drop-before line', () => {
    expect(ruleBlocks(desktopCardsSection, '.og-cards-view')[0]).toContain('background: var(--bg-app);')
    expect(ruleBlocks(rwCardsSection, '.rw-cards-view')[0]).toContain('background: var(--bg-app);')

    const ogCol = ruleBlocks(desktopCardsSection, '.og-cards-column')[0]
    const rwCol = ruleBlocks(rwCardsSection, '.rw-cards-column')[0]
    for (const block of [ogCol, rwCol]) {
      expect(block).toContain('background: var(--bg-panel);')
      expect(block).toContain('border-radius: 12px;')
      expect(block).toContain('max-height: 100%;')
      expect(block).not.toContain('calc(100vh')
      expect(block).not.toContain('border-top: 3px')
    }

    const ogCard = ruleBlocks(desktopCardsSection, '.og-cards-card')[0]
    const rwCard = ruleBlocks(rwCardsSection, '.rw-cards-card')[0]
    for (const block of [ogCard, rwCard]) {
      expect(block).toContain('background: var(--bg-raised);')
      expect(block).toContain('border-radius: 8px;')
      expect(block).toContain('box-shadow:')
    }

    const ogList = ruleBlocks(desktopCardsSection, '.og-cards-column__list')[0]
    const rwList = ruleBlocks(rwCardsSection, '.rw-cards-column__list')[0]
    expect(ogList).not.toContain('min-height: 44px')
    expect(rwList).not.toContain('min-height: 44px')
    expect(ogList).toContain('padding: 6px 8px 6px;')
    expect(rwList).toContain('padding: 6px 8px 6px;')
    expect(ruleBlocks(desktopCardsSection, '.og-cards-column__list:empty')[0]).toContain('padding: 0;')
    expect(ruleBlocks(rwCardsSection, '.rw-cards-column__list:empty')[0]).toContain('padding: 0;')

    expect(ruleBlocks(desktopCardsSection, '.og-cards-add-card-trigger')[0]).not.toContain('dashed')
    expect(ruleBlocks(rwCardsSection, '.rw-cards-add-card-trigger')[0]).not.toContain('dashed')

    expect(ruleBlocks(desktopCardsSection, '.og-cards-card--drop-before::before')[0]).toContain('height: 2px;')
    expect(ruleBlocks(rwCardsSection, '.rw-cards-card--drop-before::before')[0]).toContain('height: 2px;')

    expect(ruleBlocks(desktopCardsSection, '.og-cards-due-badge--future')[0]).toContain('border-color: var(--border-soft);')
    expect(ruleBlocks(rwCardsSection, '.rw-cards-due-badge--future')[0]).toContain('border-color: var(--border-soft);')
    expect(ruleBlocks(desktopCardsSection, '.og-cards-reminder-chip')[0]).toContain('border: 1px solid var(--border-soft);')
    expect(ruleBlocks(rwCardsSection, '.rw-cards-reminder-chip')[0]).toContain('border: 1px solid var(--border-soft);')
  })

  it('aligns Remote Web Boards error banners to .rw-banner--danger (issue #245 follow-up)', () => {
    expect(boardsSubViewTsx).not.toContain('rw-banner--error')
    expect(boardsSubViewTsx).toContain('rw-banner rw-banner--danger')
    expect(remoteWebCss).toContain('.rw-banner--danger {')
  })
})
