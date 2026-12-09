import type { IBuffer, IBufferCell, IBufferLine, ILink } from '@xterm/xterm'
import { describe, expect, it, vi } from 'vitest'
import type { TooltipState } from '../src/renderer/src/state/uiStore'
import { createTerminalLinks, findWebLinksInText, isWebUrl, trimUrlMatch } from '../src/renderer/src/components/terminal/terminalLinks'

interface MockCellSpec {
  chars: string
  width: number
}

function makeMockLine(cells: MockCellSpec[], isWrapped = false): IBufferLine {
  return {
    isWrapped,
    length: cells.length,
    getCell(x: number): IBufferCell | undefined {
      const spec = cells[x]
      if (!spec) return undefined
      return {
        getChars: () => spec.chars,
        getWidth: () => spec.width,
      } as IBufferCell
    },
    translateToString: () => cells.map((cell) => cell.chars).join(''),
  } as unknown as IBufferLine
}

function cellsFromText(text: string, cols = text.length): MockCellSpec[] {
  const cells: MockCellSpec[] = []
  for (const ch of text) {
    const isWide = ch.codePointAt(0)! > 0xff
    cells.push({ chars: ch, width: isWide ? 2 : 1 })
    if (isWide) {
      cells.push({ chars: '', width: 0 })
    }
  }
  while (cells.length < cols) {
    cells.push({ chars: '', width: 1 })
  }
  return cells
}

function makeMockBuffer(lines: IBufferLine[]): IBuffer {
  return {
    getLine: (y: number) => lines[y],
  } as unknown as IBuffer
}

function provideLinksAt(provider: ReturnType<ReturnType<typeof createTerminalLinks>['createWebLinkProvider']>, lineNumber: number): ILink[] | undefined {
  let result: ILink[] | undefined
  provider.provideLinks(lineNumber, (links) => {
    result = links
  })
  return result
}

describe('isWebUrl', () => {
  it('accepts http and https URLs with hostnames', () => {
    expect(isWebUrl('https://github.com/google-antigravity/antigravity-cli/issues/new')).toBe(true)
    expect(isWebUrl('http://localhost:3000/callback?code=123')).toBe(true)
  })

  it('rejects non-HTTP protocols and malformed URLs', () => {
    expect(isWebUrl('javascript:alert(1)')).toBe(false)
    expect(isWebUrl('file:///etc/passwd')).toBe(false)
    expect(isWebUrl('data:text/html,<h1>hi</h1>')).toBe(false)
    expect(isWebUrl('mailto:user@example.com')).toBe(false)
    expect(isWebUrl('not-a-url')).toBe(false)
    expect(isWebUrl('https://')).toBe(false)
  })
})

describe('trimUrlMatch & findWebLinksInText', () => {
  it('strips trailing sentence punctuation such as .,;:!?', () => {
    expect(trimUrlMatch('https://github.com/google-antigravity/antigravity-cli/issues/new.')).toBe(
      'https://github.com/google-antigravity/antigravity-cli/issues/new',
    )
    expect(trimUrlMatch('https://example.com/a,')).toBe('https://example.com/a')
    expect(trimUrlMatch('https://example.com/a;')).toBe('https://example.com/a')
    expect(trimUrlMatch('https://example.com/a:')).toBe('https://example.com/a')
    expect(trimUrlMatch('https://example.com/a!')).toBe('https://example.com/a')
    expect(trimUrlMatch('https://example.com/a?')).toBe('https://example.com/a')
    expect(trimUrlMatch('https://example.com/a?!.')).toBe('https://example.com/a')
  })

  it('keeps balanced parentheses and strips unbalanced surrounding delimiters', () => {
    expect(trimUrlMatch('https://en.wikipedia.org/wiki/Electron_(software)')).toBe(
      'https://en.wikipedia.org/wiki/Electron_(software)',
    )
    expect(trimUrlMatch('https://example.com/fn(a(b))')).toBe('https://example.com/fn(a(b))')
    expect(trimUrlMatch('https://example.com/path),')).toBe('https://example.com/path')
    expect(trimUrlMatch('https://example.com/path]).')).toBe('https://example.com/path')
    expect(trimUrlMatch('https://example.com/path}')).toBe('https://example.com/path')
  })

  it('finds URLs inside punctuation, brackets, quotes, and multiple links on one line', () => {
    const line =
      'See (https://en.wikipedia.org/wiki/Electron_(software)), [https://example.com/one], <https://example.com/two>, "https://example.com/three".'
    expect(findWebLinksInText(line)).toEqual([
      {
        url: 'https://en.wikipedia.org/wiki/Electron_(software)',
        start: 5,
        end: 54,
      },
      {
        url: 'https://example.com/one',
        start: 58,
        end: 81,
      },
      {
        url: 'https://example.com/two',
        start: 85,
        end: 108,
      },
      {
        url: 'https://example.com/three',
        start: 112,
        end: 137,
      },
    ])
  })
})

describe('createTerminalLinks', () => {
  it('activates http/https links only on primary click without selection', () => {
    let hasSelection = false
    let tooltip: TooltipState | null = null
    const openExternal = vi.fn()
    const showTooltip = vi.fn((next: TooltipState | null) => {
      tooltip = next
    })

    const links = createTerminalLinks({
      hasSelection: () => hasSelection,
      openExternal,
      showTooltip,
      getTooltip: () => tooltip,
    })

    const range = { start: { x: 1, y: 1 }, end: { x: 10, y: 1 } }

    // Ignores right click and middle click.
    links.linkHandler.activate({ button: 2 } as MouseEvent, 'https://example.com', range)
    links.linkHandler.activate({ button: 1 } as MouseEvent, 'https://example.com', range)
    expect(openExternal).not.toHaveBeenCalled()

    // Ignores click when terminal has active text selection.
    hasSelection = true
    links.linkHandler.activate({ button: 0 } as MouseEvent, 'https://example.com', range)
    expect(openExternal).not.toHaveBeenCalled()

    // Ignores non-HTTP protocols.
    hasSelection = false
    links.linkHandler.activate({ button: 0 } as MouseEvent, 'javascript:alert(1)', range)
    links.linkHandler.activate({ button: 0 } as MouseEvent, 'file:///tmp/test', range)
    expect(openExternal).not.toHaveBeenCalled()

    // Opens valid http/https links on primary click.
    links.linkHandler.activate({ button: 0 } as MouseEvent, 'https://github.com/google-antigravity/antigravity-cli/issues/new', range)
    expect(openExternal).toHaveBeenCalledTimes(1)
    expect(openExternal).toHaveBeenCalledWith('https://github.com/google-antigravity/antigravity-cli/issues/new')
  })

  it('manages hover tooltip ownership and clears only its own active tooltip', () => {
    let tooltip: TooltipState | null = null
    const showTooltip = vi.fn((next: TooltipState | null) => {
      tooltip = next
    })

    const links = createTerminalLinks({
      hasSelection: () => false,
      openExternal: vi.fn(),
      showTooltip,
      getTooltip: () => tooltip,
    })

    const range = { start: { x: 1, y: 1 }, end: { x: 10, y: 1 } }
    const mouseEvent = { clientX: 120, clientY: 240 } as MouseEvent

    // Rejects non-HTTP hover tooltip.
    links.linkHandler.hover?.(mouseEvent, 'javascript:alert(1)', range)
    expect(tooltip).toBeNull()

    // Shows tooltip for valid URL.
    links.linkHandler.hover?.(mouseEvent, 'https://example.com/docs', range)
    expect(tooltip).toEqual({
      text: 'https://example.com/docs',
      x: 120,
      top: 230,
      bottom: 250,
    })

    // Does not clear if another tooltip replaced ours.
    const externalTooltip: TooltipState = { text: 'Other', x: 10, top: 10, bottom: 20 }
    tooltip = externalTooltip
    links.linkHandler.leave?.(mouseEvent, 'https://example.com/docs', range)
    expect(tooltip).toBe(externalTooltip)

    // Clears when our tooltip is still active.
    links.linkHandler.hover?.(mouseEvent, 'https://example.com/docs', range)
    expect(tooltip?.text).toBe('https://example.com/docs')
    links.clearTooltip()
    expect(tooltip).toBeNull()
  })
})

describe('createWebLinkProvider', () => {
  it('computes 1-based inclusive single-line range and excludes trailing period', () => {
    const links = createTerminalLinks({
      hasSelection: () => false,
      openExternal: vi.fn(),
      showTooltip: vi.fn(),
      getTooltip: () => null,
    })

    const line = 'Visit https://example.com/path.'
    const buffer = makeMockBuffer([makeMockLine(cellsFromText(line, 40))])
    const provider = links.createWebLinkProvider(() => buffer)

    const result = provideLinksAt(provider, 1)
    expect(result).toHaveLength(1)
    expect(result![0]!.text).toBe('https://example.com/path')
    expect(result![0]!.range).toEqual({
      start: { x: 7, y: 1 },
      end: { x: 30, y: 1 },
    })
  })

  it('handles soft-wrapped URLs across wrapped buffer lines', () => {
    const links = createTerminalLinks({
      hasSelection: () => false,
      openExternal: vi.fn(),
      showTooltip: vi.fn(),
      getTooltip: () => null,
    })

    const row1 = makeMockLine(cellsFromText('Open https://example.com/very-'), false)
    const row2 = makeMockLine(cellsFromText('long-wrapped-path/issues/new.', 30), true)
    const buffer = makeMockBuffer([row1, row2])
    const provider = links.createWebLinkProvider(() => buffer)

    const expectedRange = {
      start: { x: 6, y: 1 },
      end: { x: 28, y: 2 },
    }

    const onLine1 = provideLinksAt(provider, 1)
    expect(onLine1).toHaveLength(1)
    expect(onLine1![0]!.text).toBe('https://example.com/very-long-wrapped-path/issues/new')
    expect(onLine1![0]!.range).toEqual(expectedRange)

    const onLine2 = provideLinksAt(provider, 2)
    expect(onLine2).toHaveLength(1)
    expect(onLine2![0]!.range).toEqual(expectedRange)
  })

  it('accounts for wide characters preceding a URL', () => {
    const links = createTerminalLinks({
      hasSelection: () => false,
      openExternal: vi.fn(),
      showTooltip: vi.fn(),
      getTooltip: () => null,
    })

    // '界' takes 2 cells (cols 1-2), space is col 3, URL starts at col 4.
    const buffer = makeMockBuffer([makeMockLine(cellsFromText('界 https://example.com', 30))])
    const provider = links.createWebLinkProvider(() => buffer)

    const result = provideLinksAt(provider, 1)
    expect(result).toHaveLength(1)
    expect(result![0]!.text).toBe('https://example.com')
    expect(result![0]!.range).toEqual({
      start: { x: 4, y: 1 },
      end: { x: 22, y: 1 },
    })
  })
})
