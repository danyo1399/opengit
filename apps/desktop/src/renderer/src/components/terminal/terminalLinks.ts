import type { IBuffer, IBufferCell, IBufferLine, IBufferRange, ILink, ILinkHandler, ILinkProvider } from '@xterm/xterm'
import type { TooltipState } from '@renderer/state/uiStore'

export interface TextLinkMatch {
  url: string
  start: number
  end: number
}

export interface TerminalLinkOptions {
  hasSelection: () => boolean
  openExternal: (url: string) => void
  showTooltip: (tooltip: TooltipState | null) => void
  getTooltip: () => TooltipState | null
}

export interface TerminalLinks {
  linkHandler: ILinkHandler
  createWebLinkProvider: (getBuffer: () => IBuffer) => ILinkProvider
  clearTooltip: () => void
}

const WEB_URL_PATTERN = /https?:\/\/[^\s<>"'`\u0000-\u001f\u007f]+/gi
const TRAILING_PUNCTUATION = /[.,;:!?]$/
const CLOSING_DELIMITERS: Record<string, string> = {
  ')': '(',
  ']': '[',
  '}': '{',
}
const MAX_WRAPPED_SPAN = 20

/** Whether `value` is a syntactically valid `http:` or `https:` URL with a hostname. */
export function isWebUrl(value: string): boolean {
  try {
    const parsed = new URL(value)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname.length > 0
  } catch {
    return false
  }
}

function countOccurrences(text: string, needle: string): number {
  let count = 0
  for (let i = 0; i < text.length; i++) {
    if (text[i] === needle) count++
  }
  return count
}

/**
 * Strip trailing sentence punctuation and unbalanced closing delimiters from a
 * matched URL candidate while preserving balanced delimiters such as `Electron_(software)`.
 */
export function trimUrlMatch(raw: string): string {
  let trimmed = raw
  while (trimmed.length > 0) {
    if (TRAILING_PUNCTUATION.test(trimmed)) {
      trimmed = trimmed.slice(0, -1)
      continue
    }
    const last = trimmed[trimmed.length - 1]
    const open = CLOSING_DELIMITERS[last]
    if (open && countOccurrences(trimmed, last) > countOccurrences(trimmed, open)) {
      trimmed = trimmed.slice(0, -1)
      continue
    }
    break
  }
  return trimmed
}

/** Find all valid `http://` and `https://` URLs inside `text` with `[start, end)` indices. */
export function findWebLinksInText(text: string): TextLinkMatch[] {
  const matches: TextLinkMatch[] = []
  WEB_URL_PATTERN.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = WEB_URL_PATTERN.exec(text)) !== null) {
    const url = trimUrlMatch(match[0])
    if (!url || !isWebUrl(url)) continue
    matches.push({
      url,
      start: match.index,
      end: match.index + url.length,
    })
  }
  return matches
}

interface CellPosition {
  startX: number
  endX: number
  y: number
}

function lastNonEmptyColumn(line: IBufferLine, reusableCell?: IBufferCell): number {
  let last = -1
  for (let col = line.length - 1; col >= 0; col--) {
    const cell = line.getCell(col, reusableCell)
    if (!cell) continue
    if (cell.getChars() !== '' || cell.getWidth() === 0) {
      last = col
      break
    }
  }
  return last
}

function collectWrappedLineSpan(
  buffer: IBuffer,
  lineIndex: number,
): { text: string; positions: CellPosition[] } | null {
  const targetLine = buffer.getLine(lineIndex)
  if (!targetLine) return null

  let startLine = lineIndex
  while (startLine > 0 && lineIndex - startLine < MAX_WRAPPED_SPAN) {
    const current = buffer.getLine(startLine)
    if (!current?.isWrapped) break
    startLine--
  }

  let endLine = lineIndex
  while (endLine - lineIndex < MAX_WRAPPED_SPAN) {
    const next = buffer.getLine(endLine + 1)
    if (!next?.isWrapped) break
    endLine++
  }

  let text = ''
  const positions: CellPosition[] = []
  let reusableCell: IBufferCell | undefined

  for (let row = startLine; row <= endLine; row++) {
    const line = buffer.getLine(row)
    if (!line) continue
    if (!reusableCell && line.length > 0) {
      reusableCell = line.getCell(0)
    }
    const maxCol = row === endLine ? lastNonEmptyColumn(line, reusableCell) : line.length - 1
    for (let col = 0; col <= maxCol; col++) {
      const cell = line.getCell(col, reusableCell)
      if (!cell) continue
      const width = cell.getWidth()
      if (width === 0) continue
      const chars = cell.getChars() || ' '
      const pos: CellPosition = {
        startX: col + 1,
        endX: col + Math.max(1, width),
        y: row + 1,
      }
      text += chars
      for (let i = 0; i < chars.length; i++) {
        positions.push(pos)
      }
    }
  }

  return { text, positions }
}

/**
 * Create OSC 8 link handling, plain-text web link detection, and hover tooltip
 * management for an xterm `Terminal` instance.
 */
export function createTerminalLinks(options: TerminalLinkOptions): TerminalLinks {
  let activeTooltip: TooltipState | null = null

  const clearTooltip = () => {
    if (activeTooltip && options.getTooltip() === activeTooltip) {
      options.showTooltip(null)
    }
    activeTooltip = null
  }

  const showLinkTooltip = (event: MouseEvent, uri: string) => {
    if (!isWebUrl(uri)) return
    const tip: TooltipState = {
      text: uri,
      x: event.clientX,
      top: event.clientY - 10,
      bottom: event.clientY + 10,
    }
    activeTooltip = tip
    options.showTooltip(tip)
  }

  const activateLink = (event: MouseEvent, uri: string) => {
    if (event.button !== 0) return
    if (options.hasSelection()) return
    if (!isWebUrl(uri)) return
    clearTooltip()
    options.openExternal(uri)
  }

  const linkHandler: ILinkHandler = {
    activate: activateLink,
    hover: showLinkTooltip,
    leave: clearTooltip,
  }

  const createWebLinkProvider = (getBuffer: () => IBuffer): ILinkProvider => ({
    provideLinks(bufferLineNumber: number, callback: (links: ILink[] | undefined) => void): void {
      const buffer = getBuffer()
      const lineIndex = bufferLineNumber - 1
      const span = collectWrappedLineSpan(buffer, lineIndex)
      if (!span || !span.text) {
        callback(undefined)
        return
      }

      const links: ILink[] = []
      for (const match of findWebLinksInText(span.text)) {
        const startPos = span.positions[match.start]
        const endPos = span.positions[match.end - 1]
        if (!startPos || !endPos) continue
        const range: IBufferRange = {
          start: { x: startPos.startX, y: startPos.y },
          end: { x: endPos.endX, y: endPos.y },
        }
        if (range.start.y <= bufferLineNumber && range.end.y >= bufferLineNumber) {
          links.push({
            range,
            text: match.url,
            activate: activateLink,
            hover: showLinkTooltip,
            leave: clearTooltip,
          })
        }
      }

      callback(links.length > 0 ? links : undefined)
    },
  })

  return {
    linkHandler,
    createWebLinkProvider,
    clearTooltip,
  }
}
