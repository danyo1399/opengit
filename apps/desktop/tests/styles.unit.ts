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
  const folder = join(import.meta.dirname, '..', 'src', 'renderer', 'src')

  it('close every brace, comment and string they open', () => {
    const files = stylesheets(folder)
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
