/**
 * Utilities for inspecting Markdown code block hast nodes rendered by react-markdown.
 */

export interface HastPosition {
  start?: {
    offset?: number
  }
}

export interface HastNode {
  type: string
  tagName?: string
  value?: string
  properties?: {
    className?: unknown
  }
  children?: readonly HastNode[]
  position?: HastPosition
}

const FENCE_PREFIX = /^ {0,3}(?:`{3,}|~{3,})/

/**
 * Returns true when the `<pre>` / `<code>` node at `startOffset` in `source`
 * was written as a fenced code block (backticks or tildes) rather than an
 * indented code block.
 */
export function isFencedCodeBlock(source: string, startOffset: number | undefined): boolean {
  if (startOffset === undefined || startOffset < 0 || startOffset >= source.length) return false
  return FENCE_PREFIX.test(source.slice(startOffset))
}

/** Returns the first direct `<code>` element child of a `<pre>` hast node, if any. */
export function findCodeChild(preNode: HastNode | undefined): HastNode | null {
  if (!preNode?.children) return null
  for (const child of preNode.children) {
    if (child.type === 'element' && child.tagName === 'code') return child
  }
  return null
}

/** Normalizes a hast node's `className` property into a space-separated string. */
export function hastClassName(node: HastNode | undefined): string | undefined {
  const raw = node?.properties?.className
  if (Array.isArray(raw)) {
    const joined = raw.filter((item): item is string => typeof item === 'string' && item.length > 0).join(' ')
    return joined || undefined
  }
  if (typeof raw === 'string' && raw.length > 0) return raw
  return undefined
}

function collectText(node: HastNode): string {
  if (node.type === 'text') return node.value ?? ''
  if (!node.children) return ''
  let out = ''
  for (const child of node.children) out += collectText(child)
  return out
}

/**
 * Extracts the raw text of a `<pre><code>` hast node, stripping only the single
 * trailing newline that `mdast-util-to-hast` appends after block code.
 */
export function extractCodeBlockText(codeNode: HastNode): string {
  return collectText(codeNode).replace(/\n$/, '')
}
