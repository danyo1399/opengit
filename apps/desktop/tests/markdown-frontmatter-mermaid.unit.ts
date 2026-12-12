import { createElement, type ComponentProps } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { describe, expect, it } from 'vitest'
import { findCodeChild, hastClassName, isFencedCodeBlock, type HastNode } from '../src/renderer/src/util/markdownCode'
import {
  extractFrontmatter,
  isHttpUrl,
  isPlainRecord,
  isScalarArray,
} from '../src/renderer/src/util/markdownFrontmatter'
import { isMermaidLanguage, mermaidConfigForTheme } from '../src/renderer/src/util/mermaidRender'

describe('extractFrontmatter', () => {
  it('parses valid YAML frontmatter with scalars, arrays, nested objects, multi-line strings, dates, URLs, and comments', () => {
    const source = [
      '---',
      '# Document metadata',
      'title: Architecture Guide',
      'order: 3',
      'published: true',
      'date: 2026-12-13',
      'homepage: https://example.com/docs',
      'tags:',
      '  - markdown',
      '  - mermaid',
      'author:',
      '  name: Ada Lovelace',
      '  links:',
      '    github: https://github.com/ada',
      'summary: |',
      '  First line',
      '  Second line',
      '---',
      '# Body Heading',
      '',
      'Body text.',
    ].join('\n')

    const result = extractFrontmatter(source)
    expect(result.body).toBe('# Body Heading\n\nBody text.')
    expect(result.frontmatter).not.toBeNull()
    expect(result.frontmatter?.error).toBeUndefined()
    expect(result.frontmatter?.entries).toEqual([
      { key: 'title', value: 'Architecture Guide' },
      { key: 'order', value: 3 },
      { key: 'published', value: true },
      { key: 'date', value: '2026-12-13' },
      { key: 'homepage', value: 'https://example.com/docs' },
      { key: 'tags', value: ['markdown', 'mermaid'] },
      {
        key: 'author',
        value: {
          name: 'Ada Lovelace',
          links: { github: 'https://github.com/ada' },
        },
      },
      { key: 'summary', value: 'First line\nSecond line\n' },
    ])
  })

  it('handles CRLF line endings, UTF-8 BOM, ... closing delimiter, and frontmatter-only files', () => {
    const crlf = '\uFEFF---\r\ntitle: Windows\r\ncount: 2\r\n...\r\n# After'
    const res1 = extractFrontmatter(crlf)
    expect(res1.frontmatter?.entries).toEqual([
      { key: 'title', value: 'Windows' },
      { key: 'count', value: 2 },
    ])
    expect(res1.body).toBe('# After')

    const onlyFm = '---\ntitle: Only metadata\n---'
    const res2 = extractFrontmatter(onlyFm)
    expect(res2.frontmatter?.entries).toEqual([{ key: 'title', value: 'Only metadata' }])
    expect(res2.body).toBe('')
  })

  it('does not match indented --- inside YAML block scalars as the closing delimiter', () => {
    const source = [
      '---',
      'title: With divider',
      'notes: |',
      '  line one',
      '  ---',
      '  line two',
      '---',
      '# Real body',
    ].join('\n')

    const result = extractFrontmatter(source)
    expect(result.frontmatter?.entries).toEqual([
      { key: 'title', value: 'With divider' },
      { key: 'notes', value: 'line one\n---\nline two\n' },
    ])
    expect(result.body).toBe('# Real body')
  })

  it('leaves non-frontmatter documents untouched', () => {
    const cases = [
      '---\nHeading\n---\n\nText',
      '---\n---',
      '---\n   \n---',
      '----\ntitle: Four dashes\n----',
      '\n---\ntitle: Leading blank line\n---',
      '  ---\ntitle: Indented\n---',
      '# Title\n\n---\ntitle: Mid document\n---',
      '---\ntitle: Unclosed',
      '---\n- item one\n- item two\n---',
      '---\njust a scalar string\n---',
    ]

    for (const source of cases) {
      const result = extractFrontmatter(source)
      expect(result.frontmatter, source).toBeNull()
      expect(result.body, source).toBe(source)
    }
  })

  it('returns an error entry and stripped body for malformed YAML that looks like frontmatter', () => {
    const source = ['---', 'title: [unclosed', 'author: Ada', '---', '# Still renders'].join('\n')
    const result = extractFrontmatter(source)
    expect(result.body).toBe('# Still renders')
    expect(result.frontmatter).not.toBeNull()
    expect(result.frontmatter?.entries).toBeNull()
    expect(result.frontmatter?.error).toBeTruthy()
    expect(result.frontmatter?.error).not.toContain('\n')
    expect(result.frontmatter?.raw).toBe('title: [unclosed\nauthor: Ada')
  })

  it('does not misclassify markdown prose between --- dividers containing fenced code blocks as malformed frontmatter', () => {
    const source = [
      '---',
      'Note: this has a colon',
      '',
      '```ts',
      'const x = [1, 2',
      '```',
      '---',
      '# Next section',
    ].join('\n')

    const result = extractFrontmatter(source)
    expect(result.frontmatter).toBeNull()
    expect(result.body).toBe(source)
  })

  it('preserves accurate fenced vs indented code block offsets when extracted.body is passed to ReactMarkdown', () => {
    const source = [
      '---',
      'title: Code offsets',
      'tags: [a, b]',
      '---',
      '# Heading',
      '',
      '```mermaid',
      'flowchart TD',
      '  A --> B',
      '```',
      '',
      '    indented code',
    ].join('\n')

    const { frontmatter, body } = extractFrontmatter(source)
    expect(frontmatter?.entries).toHaveLength(2)

    const observed: { fenced: boolean; className: string | undefined }[] = []
    renderToStaticMarkup(
      createElement(
        ReactMarkdown,
        {
          remarkPlugins: [remarkGfm],
          components: {
            pre: ({ node, children }: ComponentProps<'pre'> & { node?: HastNode }) => {
              const codeNode = findCodeChild(node)
              if (codeNode) {
                observed.push({
                  fenced: isFencedCodeBlock(body, node?.position?.start?.offset ?? codeNode.position?.start?.offset),
                  className: hastClassName(codeNode),
                })
              }
              return createElement('pre', null, children)
            },
          },
        },
        body,
      ),
    )

    expect(observed).toEqual([
      { fenced: true, className: 'language-mermaid' },
      { fenced: false, className: undefined },
    ])
  })

  it('validates frontmatter value helpers', () => {
    expect(isHttpUrl('https://example.com')).toBe(true)
    expect(isHttpUrl('  http://localhost:3000/a?b=1  ')).toBe(true)
    expect(isHttpUrl('javascript:alert(1)')).toBe(false)
    expect(isHttpUrl('not a url')).toBe(false)

    expect(isPlainRecord({ a: 1 })).toBe(true)
    expect(isPlainRecord(null)).toBe(false)
    expect(isPlainRecord([1, 2])).toBe(false)
    expect(isPlainRecord(new Date())).toBe(false)

    expect(isScalarArray(['a', 1, true])).toBe(true)
    expect(isScalarArray([])).toBe(false)
    expect(isScalarArray([{ a: 1 }])).toBe(false)
  })
})

describe('mermaid helpers', () => {
  it('matches language-mermaid case-insensitively and rejects other languages', () => {
    expect(isMermaidLanguage('language-mermaid')).toBe(true)
    expect(isMermaidLanguage('language-MERMAID')).toBe(true)
    expect(isMermaidLanguage('og-markdown__code language-Mermaid')).toBe(true)
    expect(isMermaidLanguage('language-ts')).toBe(false)
    expect(isMermaidLanguage('language-mermaidjs')).toBe(false)
    expect(isMermaidLanguage(undefined)).toBe(false)
  })

  it('builds strict theme-synchronized Mermaid configuration', () => {
    const dark = mermaidConfigForTheme('dark')
    expect(dark.startOnLoad).toBe(false)
    expect(dark.securityLevel).toBe('strict')
    expect(dark.suppressErrorRendering).toBe(true)
    expect(dark.theme).toBe('dark')
    expect(dark.themeVariables.darkMode).toBe(true)

    const light = mermaidConfigForTheme('light')
    expect(light.startOnLoad).toBe(false)
    expect(light.securityLevel).toBe('strict')
    expect(light.suppressErrorRendering).toBe(true)
    expect(light.theme).toBe('default')
    expect(light.themeVariables.darkMode).toBe(false)
  })
})
