/**
 * Remark plugin and HTML `<img>` scanner for MarkdownView.
 *
 * Converts safe `<img ...>` HTML tags (such as GitHub issue/PR screenshots) into
 * standard mdast `image` nodes while leaving all other HTML (e.g. `<b>`, `<script>`)
 * untouched as literal text.
 */
import { decodeEntities } from '@shared/html'

export interface ParsedHtmlImg {
  src: string
  alt: string
  title?: string
  width?: number
  height?: number
}

export interface MdastNode {
  type: string
  value?: string
  children?: MdastNode[]
}

export interface MdastTextNode extends MdastNode {
  type: 'text'
  value: string
}

export interface MdastImageNode extends MdastNode {
  type: 'image'
  url: string
  alt: string
  title: string | null
  data?: {
    hProperties?: {
      width?: number
      height?: number
    }
  }
}

export type MdastPhrasingNode = MdastTextNode | MdastImageNode

const FLOW_CONTAINERS = new Set(['root', 'blockquote', 'listItem', 'footnoteDefinition'])

/**
 * Only `http:`, `https:`, or scheme-less (repository-relative) image URLs are allowed.
 * Rejects `javascript:`, `vbscript:`, `data:`, `file:`, and empty values.
 */
export function isSafeImageSrc(src: string): boolean {
  const trimmed = src.trim()
  if (!trimmed) return false
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^[a-z]:[\\/]/i.test(trimmed)) {
    return /^https?:/i.test(trimmed)
  }
  return true
}

function parsePositiveDimension(raw: string | undefined): number | undefined {
  if (!raw) return undefined
  const match = /^(\d+)(?:px)?$/i.exec(raw.trim())
  if (!match) return undefined
  const value = Number(match[1])
  return Number.isFinite(value) && value > 0 ? value : undefined
}

/**
 * Parse a single `<img ...>` tag using a linear quote-aware scanner.
 * Returns null if the tag is not a valid `<img>` or lacks a safe `src`.
 */
export function parseHtmlImgTag(tag: string): ParsedHtmlImg | null {
  if (!tag.startsWith('<') || !tag.endsWith('>')) return null
  if (tag.slice(1, 4).toLowerCase() !== 'img') return null
  const afterName = tag[4]
  if (afterName !== undefined && afterName !== '>' && afterName !== '/' && !/\s/.test(afterName)) {
    return null
  }

  const attrs: Record<string, string> = {}
  let i = 4
  const end = tag.length - 1

  while (i < end) {
    while (i < end && (/\s/.test(tag[i]) || tag[i] === '/')) i++
    if (i >= end) break

    const nameStart = i
    while (i < end && !/\s/.test(tag[i]) && tag[i] !== '=' && tag[i] !== '/') i++
    const name = tag.slice(nameStart, i).toLowerCase()
    if (!name) break

    while (i < end && /\s/.test(tag[i])) i++
    let value = ''
    if (i < end && tag[i] === '=') {
      i++
      while (i < end && /\s/.test(tag[i])) i++
      if (i < end && (tag[i] === '"' || tag[i] === "'")) {
        const quote = tag[i++]
        const valStart = i
        while (i < end && tag[i] !== quote) i++
        value = tag.slice(valStart, i)
        if (i < end && tag[i] === quote) i++
      } else {
        const valStart = i
        while (i < end && !/\s/.test(tag[i])) i++
        value = tag.slice(valStart, i)
      }
    }
    if (!(name in attrs)) {
      attrs[name] = decodeEntities(value)
    }
  }

  const rawSrc = attrs.src?.trim()
  if (!rawSrc || !isSafeImageSrc(rawSrc)) return null

  const alt = attrs.alt ?? ''
  const title = attrs.title
  const width = parsePositiveDimension(attrs.width)
  const height = parsePositiveDimension(attrs.height)

  return {
    src: rawSrc,
    alt,
    ...(title !== undefined ? { title } : {}),
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
  }
}

/** Find the closing `>` of a tag starting at `start` (`<`), respecting quoted attribute values. */
function findTagEnd(input: string, start: number): number {
  let quote: '"' | "'" | null = null
  for (let i = start + 1; i < input.length; i++) {
    const ch = input[i]
    if (quote) {
      if (ch === quote) quote = null
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '>') {
      return i
    }
  }
  return -1
}

function pushText(nodes: MdastPhrasingNode[], value: string): void {
  if (!value) return
  const last = nodes[nodes.length - 1]
  if (last && last.type === 'text') {
    last.value += value
  } else {
    nodes.push({ type: 'text', value })
  }
}

/**
 * Split an HTML string into phrasing nodes, turning safe `<img ...>` tags into
 * mdast `image` nodes and leaving everything else as literal text.
 */
export function splitHtmlImages(html: string): MdastPhrasingNode[] {
  const nodes: MdastPhrasingNode[] = []
  let cursor = 0
  let i = 0

  while (i < html.length) {
    const lt = html.indexOf('<', i)
    if (lt === -1) break

    if (html.slice(lt + 1, lt + 4).toLowerCase() === 'img') {
      const next = html[lt + 4]
      if (next === '>' || next === '/' || (next !== undefined && /\s/.test(next))) {
        const gt = findTagEnd(html, lt)
        if (gt !== -1) {
          const tag = html.slice(lt, gt + 1)
          const parsed = parseHtmlImgTag(tag)
          if (parsed) {
            pushText(nodes, html.slice(cursor, lt))
            const hProperties: { width?: number; height?: number } = {}
            if (parsed.width !== undefined) hProperties.width = parsed.width
            if (parsed.height !== undefined) hProperties.height = parsed.height
            nodes.push({
              type: 'image',
              url: parsed.src,
              alt: parsed.alt,
              title: parsed.title ?? null,
              ...(Object.keys(hProperties).length > 0 ? { data: { hProperties } } : {}),
            })
            cursor = gt + 1
            i = cursor
            continue
          }
        }
      }
    }
    i = lt + 1
  }

  pushText(nodes, html.slice(cursor))
  return nodes
}

function isWhitespaceText(node: MdastPhrasingNode | undefined): boolean {
  return node?.type === 'text' && node.value.trim() === ''
}

function trimEdgeWhitespaceText(nodes: MdastPhrasingNode[]): MdastPhrasingNode[] {
  let start = 0
  let end = nodes.length
  while (start < end && isWhitespaceText(nodes[start])) start++
  while (end > start && isWhitespaceText(nodes[end - 1])) end--
  return nodes.slice(start, end)
}

function transformNode(node: MdastNode): void {
  if (node.type === 'code' || node.type === 'inlineCode' || !Array.isArray(node.children)) return

  const isFlow = FLOW_CONTAINERS.has(node.type)
  const nextChildren: MdastNode[] = []

  for (const child of node.children) {
    if (child.type === 'html' && typeof child.value === 'string') {
      const split = splitHtmlImages(child.value)
      if (split.some((part) => part.type === 'image')) {
        if (isFlow) {
          const trimmed = trimEdgeWhitespaceText(split)
          if (trimmed.length > 0) {
            nextChildren.push({ type: 'paragraph', children: trimmed })
          }
        } else {
          nextChildren.push(...split)
        }
        continue
      }
    }
    transformNode(child)
    nextChildren.push(child)
  }

  node.children = nextChildren
}

/**
 * Remark plugin that converts safe HTML `<img>` nodes into Markdown image nodes
 * while preserving the invariant that all other HTML renders as literal text.
 */
export function remarkHtmlImages(): (tree: MdastNode) => void {
  return (tree: MdastNode) => {
    transformNode(tree)
  }
}
