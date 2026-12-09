import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { parseTooltipPills, serializeTooltipPills, TooltipContent } from '../src/renderer/src/ui/Tooltip'

describe('serializeTooltipPills and parseTooltipPills', () => {
  it('returns undefined for empty or whitespace-only pill arrays', () => {
    expect(serializeTooltipPills([])).toBeUndefined()
    expect(serializeTooltipPills(['', '   ', '\t\n'])).toBeUndefined()
  })

  it('trims values, omits blank entries, and round-trips special characters', () => {
    const raw = serializeTooltipPills(['  bug  ', '', 'a, b', 'needs "triage"', 'area/ui', 'line1\nline2', '   '])
    expect(raw).toBeDefined()
    expect(parseTooltipPills(raw ?? null)).toEqual(['bug', 'a, b', 'needs "triage"', 'area/ui', 'line1\nline2'])
  })

  it('returns an empty list for missing, malformed, or non-array inputs', () => {
    expect(parseTooltipPills(null)).toEqual([])
    expect(parseTooltipPills('')).toEqual([])
    expect(parseTooltipPills('{not valid json')).toEqual([])
    expect(parseTooltipPills('{}')).toEqual([])
    expect(parseTooltipPills('123')).toEqual([])
    expect(parseTooltipPills(JSON.stringify(['bug', 42, null, '  ', 'docs']))).toEqual(['bug', 'docs'])
  })
})

describe('TooltipContent', () => {
  it('renders text only without pill markup when pills are omitted or empty', () => {
    const html = renderToStaticMarkup(createElement(TooltipContent, { text: 'Issue title' }))
    expect(html).toContain('<div class="og-tooltip__text">Issue title</div>')
    expect(html).not.toContain('og-tooltip__pills')
    expect(html).not.toContain('og-tooltip__pill')

    const emptyPillsHtml = renderToStaticMarkup(createElement(TooltipContent, { text: 'Issue title', pills: [] }))
    expect(emptyPillsHtml).toContain('<div class="og-tooltip__text">Issue title</div>')
    expect(emptyPillsHtml).not.toContain('og-tooltip__pills')
  })

  it('renders text and one pill element per label when both are provided', () => {
    const html = renderToStaticMarkup(createElement(TooltipContent, { text: 'Issue title', pills: ['bug', 'enhancement'] }))
    expect(html).toContain('<div class="og-tooltip__text">Issue title</div>')
    expect(html).toContain('class="og-tooltip__pills"')
    expect(html).toContain('<span class="og-badge og-tooltip__pill">bug</span>')
    expect(html).toContain('<span class="og-badge og-tooltip__pill">enhancement</span>')
  })

  it('renders pills only without text markup when text is empty', () => {
    const html = renderToStaticMarkup(createElement(TooltipContent, { text: '', pills: ['priority', 'ux'] }))
    expect(html).not.toContain('og-tooltip__text')
    expect(html).toContain('class="og-tooltip__pills"')
    expect(html).toContain('<span class="og-badge og-tooltip__pill">priority</span>')
    expect(html).toContain('<span class="og-badge og-tooltip__pill">ux</span>')
  })
})
