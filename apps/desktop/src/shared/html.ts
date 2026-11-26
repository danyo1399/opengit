/**
 * The HTML Azure Boards keeps a work item's text in, as the Markdown the app
 * shows. Only what its own editor writes is translated: paragraphs, line
 * breaks, headings, emphasis, links, images, lists, code and rules. Every
 * other tag is dropped, so no markup of the service's reaches a page of the
 * app as markup.
 */
import { NAMED } from './entities'

const ENTITY = /&(#x[0-9a-f]+|#\d+|[a-z]+);/gi

/** What the text says, with its entities read. */
export function decodeEntities(text: string): string {
  return text.replace(ENTITY, (whole, body: string) => {
    const named = NAMED[body.toLowerCase()]
    if (named !== undefined) return named
    if (body[0] !== '#') return whole
    const code = body[1].toLowerCase() === 'x' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10)
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
  })
}

const BLOCKS = new Set(['p', 'div', 'tr', 'table', 'blockquote', 'section', 'article', 'header', 'footer', 'body', 'html'])
const HEADINGS: Record<string, number> = { h1: 1, h2: 2, h3: 3, h4: 4, h5: 5, h6: 6 }
const EMPHASIS: Record<string, [string, string]> = {
  b: ['**', '**'],
  strong: ['**', '**'],
  i: ['*', '*'],
  em: ['*', '*'],
  s: ['~~', '~~'],
  strike: ['~~', '~~'],
  del: ['~~', '~~'],
}
/** The value of an attribute of a tag, read as text. */
const attr = (name: string, tag: string): string | undefined => {
  const found = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag)
  const value = found?.slice(1).find((part) => part !== undefined)
  return value === undefined ? undefined : decodeEntities(value)
}

/** `project` is kept out of a link, as its address would be relative to the service. */
const linkTo = (href: string | undefined): string => (href && /^(?:https?:|mailto:)/i.test(href) ? href.replace(/\)/g, '%29') : '')

/** One item of a list: how its first line starts, how a further line of it is indented, and whether it has text yet. */
interface Item {
  prefix: string
  indent: string
  hasText: boolean
}

/**
 * Lines of Markdown. A line of text starts with whatever it is inside: the
 * quotes, a list item's marker or, once the item has text, the indentation
 * that keeps a further line within it. A blank line separates blocks outside
 * a list, and inside one only a further paragraph of an item from its text;
 * and code is kept in a fence as it is written.
 */
function linesOf(html: string): string[] {
  const lines: string[] = []
  let line = ''
  const lists: { ordered: boolean; count: number; item: Item | null }[] = []
  // The item being written, the innermost one.
  let item: Item | null = null
  let quote = 0
  let fenced = false
  let link = ''
  // The tag whose content is not text, as a script's: left out until it closes.
  let dropped = ''
  let cells = 0

  const quotes = (): string => '> '.repeat(quote)
  /** Starts the line, if it is not started, with what it is inside. */
  const start = (): void => {
    if (line !== '') return
    line = quotes() + (item && item.hasText ? item.indent : (item?.prefix ?? ''))
  }
  const flush = (): void => {
    if (line.trim() || fenced) lines.push(line)
    line = ''
  }
  /** A block starts: the line before is ended, and a blank one follows outside a list, or inside one where its item already has text. */
  const openBlock = (): void => {
    flush()
    if (lines.length === 0 || lines[lines.length - 1] === '') return
    if (lists.length === 0 || item?.hasText) lines.push('')
  }
  /** A block ends: its line is ended, and a blank one follows outside a list. Inside one, what separates an item's paragraphs is the next one's start. */
  const closeBlock = (): void => {
    flush()
    if (lists.length === 0 && lines.length > 0 && lines[lines.length - 1] !== '') lines.push('')
  }
  /** Writes text or a mark: the line is started first, and the item it is in has text from then on. */
  const write = (value: string): void => {
    if (dropped || value === '') return
    start()
    line += value
    if (item) item.hasText = true
  }
  const rest = (source: string): void => {
    if (dropped) return
    if (fenced) {
      line += decodeEntities(source)
      return
    }
    const value = decodeEntities(source).replace(/\s+/g, ' ')
    // A `>` that would start a line is escaped, so it is not read as a quote.
    write(value.startsWith('>') && line === '' ? '\\' + value : value)
  }
  /** A line broken where it is: the next one starts as a further line of what it is in. */
  const lineBreak = (): void => {
    line += '\n' + quotes() + (item?.indent ?? '')
  }
  /** A list item: marked under the ones it is nested in, at the count of its list. */
  const listItem = (): void => {
    flush()
    const list = lists[lists.length - 1]
    const marker = list?.ordered ? `${++list.count}. ` : '- '
    const pad = '  '.repeat(Math.max(0, lists.length - 1))
    item = { prefix: pad + marker, indent: ' '.repeat(pad.length + marker.length), hasText: false }
    if (list) list.item = item
  }

  // Comments and the like are not shown, and may hold a `>` of their own.
  const markup = html.replace(/<!--[\s\S]*?-->|<\?[\s\S]*?\?>/g, '')
  const tag = /<([^>]+)>/g
  let at = 0
  for (let found = tag.exec(markup); found; found = tag.exec(markup)) {
    rest(markup.slice(at, found.index))
    at = found.index + found[0].length
    const whole = found[1]
    const closing = whole[0] === '/'
    const body = (closing ? whole.slice(1) : whole).trim()
    const name = /^([a-z0-9-]+)/i.exec(body)?.[1]?.toLowerCase() ?? ''
    if (fenced) {
      // Only the end of the block ends it; the tags within, as the `<code>` it opens with, are not its text.
      if (closing && name === 'pre') {
        flush()
        line = '```'
        flush()
        fenced = false
      }
      continue
    }
    if (dropped) {
      if (closing && name === dropped) dropped = ''
      continue
    }
    if (closing) {
      const marks = EMPHASIS[name]
      if (marks) write(marks[1])
      else if (name === 'code') write('`')
      else if (name === 'a' && link) {
        write(`](${link})`)
        link = ''
      } else if (name === 'ul' || name === 'ol') {
        const outermost = lists.length === 1
        lists.pop()
        // What follows is in the item the list was in, if any.
        item = lists[lists.length - 1]?.item ?? null
        flush()
        if (outermost) closeBlock()
      } else if (BLOCKS.has(name) || HEADINGS[name]) closeBlock()
      else if (name === 'blockquote') {
        closeBlock()
        quote--
      }
      continue
    }
    if (name === 'br') lineBreak()
    else if (name === 'hr') {
      openBlock()
      line = '---'
      flush()
    } else if (name === 'pre') {
      openBlock()
      line = '```'
      flush()
      fenced = true
    } else if (name === 'script' || name === 'style') dropped = name
    // A row ends with its line, and the next starts another.
    else if (name === 'tr') {
      cells = 0
      flush()
    } else if (name === 'td' || name === 'th') {
      // A table's cells on one line, kept apart; a table of Markdown needs a header row that is not known to be one.
      if (cells > 0) line += ' | '
      cells++
      start()
    } else if (HEADINGS[name]) {
      openBlock()
      write('#'.repeat(HEADINGS[name]) + ' ')
    } else if (name === 'ul' || name === 'ol') {
      // A list within a list item follows it directly; any other follows a blank line.
      if (lists.length > 0) flush()
      else openBlock()
      lists.push({ ordered: name === 'ol', count: 0, item: null })
    } else if (name === 'li') listItem()
    else if (name === 'blockquote') {
      openBlock()
      quote++
    } else if (BLOCKS.has(name)) openBlock()
    else {
      const marks = EMPHASIS[name]
      if (marks) write(marks[0])
      else if (name === 'code') write('`')
      else if (name === 'a' && (link = linkTo(attr('href', body) ?? ''))) write('[')
      else if (name === 'img') {
        const source = linkTo(attr('src', body) ?? '')
        if (source) write(`![${attr('alt', body) ?? ''}](${source})`)
      } else if (name === 'input' && /^checkbox$/i.test(attr('type', body) ?? '')) write(/\bchecked\b/i.test(body) ? '[x]' : '[ ]')
    }
  }
  rest(markup.slice(at))
  if (fenced) {
    flush()
    line = '```'
  }
  flush()
  return lines
}

/** A `<` outside code is escaped, so nothing that reads as a tag is taken for one by the Markdown. */
const escaped = (line: string): string => {
  let out = ''
  let code = false
  for (let at = 0; at < line.length; at++) {
    if (line[at] === '`') code = !code
    out += line[at] === '<' && !code ? '\\<' : line[at]
  }
  return out
}

/** HTML as Markdown. */
export function htmlToMarkdown(html: string): string {
  const text: string[] = []
  let fenced = false
  for (const line of linesOf(html)) {
    if (line.trim() === '```') {
      fenced = !fenced
      text.push(line)
    } else text.push(fenced ? line : escaped(line))
  }
  // One blank line between blocks, none at either end.
  return text.join('\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+|\n+$/g, '')
}
