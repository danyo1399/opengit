/**
 * The Atlassian Document Format, in which Jira keeps the text of a work item
 * and of its comments: a tree of nodes, each of a type, with marks on its
 * text. Read here as the Markdown the app shows. What has no place in
 * Markdown, as an attachment, is left out; a link that is not of its own, or a
 * mention, is its text alone.
 */
interface Node {
  type?: string
  text?: string
  attrs?: Record<string, unknown> | null
  content?: Node[] | null
  marks?: { type?: string; attrs?: Record<string, unknown> | null }[] | null
}

const text = (value: unknown): string => (typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value))
const nodes = (value: unknown): Node[] => (Array.isArray(value) ? (value as Node[]) : [])

/** A link that is of its own: none, where it would be relative to the service. */
const linkTo = (href: unknown): string => (typeof href === 'string' && /^(?:https?:|mailto:)/i.test(href) ? href.replace(/\)/g, '%29') : '')

/** What a run of nodes says on a line, with its marks. */
function inline(list: Node[]): string {
  let out = ''
  for (const node of list) {
    const marks = new Set((node.marks ?? []).map((mark) => mark.type))
    let said = ''
    switch (node.type) {
      case 'text':
        said = node.text ?? ''
        break
      case 'hardBreak':
        out += '\n'
        continue
      case 'mention':
      case 'inlineCard':
        said = text(node.attrs?.text) || linkTo(node.attrs?.url)
        break
      case 'emoji':
        said = text(node.attrs?.shortName)
        break
      case 'status':
        said = text(node.attrs?.text)
        break
      case 'placeholder':
        continue
      default:
        said = inline(nodes(node.content))
    }
    if (!said) continue
    if (marks.has('code')) said = `\`${said}\``
    else {
      if (marks.has('strong')) said = `**${said}**`
      if (marks.has('em')) said = `*${said}*`
      if (marks.has('strike')) said = `~~${said}~~`
    }
    const href = linkTo(node.marks?.find((mark) => mark.type === 'link')?.attrs?.href)
    out += href ? `[${said}](${href})` : said
  }
  return out
}

const PANELS: Record<string, string> = { info: 'Info', note: 'Note', warning: 'Warning', error: 'Error', success: 'Success' }

/** The lines of a list, each item under the ones it is nested in. */
function list(items: Node[], depth: number, ordered: boolean, start: number): string[] {
  const lines: string[] = []
  items.forEach((item, index) => {
    const pad = '  '.repeat(depth)
    const first = item.type === 'taskItem' ? `- [${item.attrs?.state === 'DONE' ? 'x' : ' '}] ` : ordered ? `${start + index}. ` : '- '
    blocks(nodes(item.content), depth + 1).forEach((block, at) => {
      // The item's first block follows its marker; the rest are indented under it, a list within it by its own lines.
      const under = at === 0 ? pad + first : /^\s/.test(block) ? '' : '  '.repeat(depth + 1)
      // A further paragraph of the item is set apart, so it is not read as the line above going on.
      if (at > 0 && !/^\s/.test(block)) lines.push('')
      lines.push(...block.split('\n').map((line, index) => (index === 0 ? under + line : line)))
    })
  })
  return lines
}

/** What a table says: a row a line, with a header row as Markdown tables need one. */
function table(node: Node): string {
  const rows = nodes(node.content).map((row) =>
    nodes(row.content).map((cell) => blocks(nodes(cell.content), 0).join('<br>').replace(/\|/g, '\\|').replace(/\n/g, ' ')),
  )
  if (rows.length === 0) return ''
  const width = Math.max(...rows.map((row) => row.length))
  const line = (row: string[]): string => `| ${[...row, ...Array(width - row.length).fill('')].join(' | ')} |`
  return [line(rows[0]), `| ${Array(width).fill('---').join(' | ')} |`, ...rows.slice(1).map(line)].join('\n')
}

/** A block as a quote, as Markdown writes one: every line under `> `, a blank one as the mark alone. */
const quoted = (block: string): string => block.split('\n').map((line) => (line ? `> ${line}` : '>')).join('\n')

/** The blocks of a document, each as it is written on its own, in order. */
function blocks(sequence: Node[], depth: number): string[] {
  const out: string[] = []
  for (const node of sequence) {
    const content = nodes(node.content)
    switch (node.type) {
      case 'paragraph': {
        const said = inline(content)
        if (said) out.push(said)
        break
      }
      case 'text':
        out.push(inline([node]))
        break
      case 'heading': {
        const level = Number(node.attrs?.level)
        out.push(`${'#'.repeat(Number.isInteger(level) && level >= 1 && level <= 6 ? level : 1)} ${inline(content)}`.trim())
        break
      }
      case 'bulletList':
      case 'taskList':
        out.push(list(content, depth, false, 1).join('\n'))
        break
      case 'orderedList':
      case 'decisionList':
        out.push(list(content, depth, true, Number(node.attrs?.order) || 1).join('\n'))
        break
      case 'codeBlock': {
        const said = content.map((child) => child.text ?? '').join('')
        const language = text(node.attrs?.language)
        out.push([`\`\`\`${language}`, said, '```'].join('\n'))
        break
      }
      case 'blockquote':
        out.push(quoted(blocks(content, depth).join('\n\n')))
        break
      case 'panel': {
        const title = PANELS[text(node.attrs?.panelType)] ?? text(node.attrs?.panelType)
        out.push(quoted([title && `**${title}**`, ...blocks(content, depth)].filter(Boolean).join('\n\n')))
        break
      }
      case 'rule':
        out.push('---')
        break
      case 'table':
        out.push(table(node))
        break
      case 'expand': {
        const title = text(node.attrs?.title)
        out.push([title && `**${title}**`, ...blocks(content, depth)].filter(Boolean).join('\n\n'))
        break
      }
      case 'mediaSingle':
      case 'mediaGroup':
        out.push(...blocks(content, depth))
        break
      case 'media':
      case 'mediaInline':
        // An attachment is had by the service alone: only what it says of itself is shown.
        out.push(text(node.attrs?.alt))
        break
      case 'listItem':
        out.push(...list([node], depth, false, 1))
        break
      default:
        out.push(...blocks(content, depth))
    }
  }
  return out.filter(Boolean)
}

/** A document as Markdown; a text that is not a document is given back as it is. */
export function adfToMarkdown(document: unknown): string {
  if (typeof document === 'string') return document
  const root: Node | null = document && typeof document === 'object' ? (document as Node) : null
  if (!root) return ''
  if (root.type !== 'doc') return text(root.text ?? root.content)
  return blocks(nodes(root.content), 0).join('\n\n').replace(/\n{3,}/g, '\n\n').trim()
}

/**
 * Convert plain text into a minimal Atlassian Document Format document so
 * Jira Cloud REST API v3 requests can send descriptions and comments.
 */
export function textToAdf(input: string): Record<string, unknown> {
  const normalized = input.replace(/\r\n/g, '\n').trim()
  if (!normalized) return { type: 'doc', version: 1, content: [] }
  const paragraphs = normalized
    .split(/\n{2,}/)
    .map((block) => block.split('\n'))
    .filter((lines) => lines.some((line) => line.length > 0))
    .map((lines) => {
      const content: Record<string, unknown>[] = []
      lines.forEach((line, index) => {
        if (index > 0) content.push({ type: 'hardBreak' })
        if (line.length > 0) content.push({ type: 'text', text: line })
      })
      return { type: 'paragraph', content }
    })
  return { type: 'doc', version: 1, content: paragraphs }
}
