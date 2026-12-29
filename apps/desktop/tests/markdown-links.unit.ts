import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createElement, type ComponentProps, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { MenuItem } from '@renderer/state/uiStore'

const {
  openExternalMock,
  openPathMock,
  showItemInFolderMock,
  readImageMock,
  writeClipboardTextMock,
  toastMock,
  openContextMenuMock,
} = vi.hoisted(() => ({
  openExternalMock: vi.fn<(url: string) => Promise<void>>(),
  openPathMock: vi.fn<(path: string) => Promise<void>>(),
  showItemInFolderMock: vi.fn<(path: string) => Promise<void>>(),
  readImageMock: vi.fn<(path: string) => Promise<string | null>>(),
  writeClipboardTextMock: vi.fn<(text: string) => Promise<void>>(),
  toastMock: vi.fn(),
  openContextMenuMock: vi.fn(),
}))

vi.mock('@renderer/api/client', () => ({
  api: {
    app: {
      openExternal: openExternalMock,
      openPath: openPathMock,
      showItemInFolder: showItemInFolderMock,
      readImage: readImageMock,
      writeClipboardText: writeClipboardTextMock,
    },
  },
  errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
}))

vi.mock('@renderer/state/uiStore', () => ({
  toast: toastMock,
  openContextMenu: openContextMenuMock,
  openDropdown: vi.fn(),
  openDropup: vi.fn(),
}))

import {
  attachLinkContextMenuItems,
  buildMarkdownLinkContextMenuItems,
  combineLinkAndMessageMenuItems,
  consumeLinkContextMenuItems,
  extractFallbackLinkTarget,
  markdownUrlTransform,
  openMarkdownLink,
  parseFileUrl,
  resolveMarkdownImage,
  resolveMarkdownLink,
  type MarkdownLinkContextMenuActions,
} from '../src/renderer/src/util/markdownLinks'
import { createMarkdownLinkActions, openMarkdownLinkContextMenu } from '../src/renderer/src/util/markdownLinkActions'
import { openExternalUrl } from '../src/renderer/src/util/externalLinks'

const { MarkdownView, MARKDOWN_COMPONENTS } = await import('@renderer/components/code/MarkdownView')

function makeActions(overrides: Partial<MarkdownLinkContextMenuActions> = {}): MarkdownLinkContextMenuActions {
  return {
    openExternal: vi.fn(async () => undefined),
    openPath: vi.fn(async () => undefined),
    showItemInFolder: vi.fn(async () => undefined),
    onOpenFile: vi.fn(),
    copyText: vi.fn(async () => undefined),
    onError: vi.fn(),
    ...overrides,
  }
}

describe('parseFileUrl', () => {
  it('decodes POSIX file:// URLs including percent-encoded spaces, unicode, and special characters', () => {
    expect(parseFileUrl('file:///Users/alice/report.html')).toBe('/Users/alice/report.html')
    expect(parseFileUrl('file:///Users/alice/My%20Docs/final%20report.html')).toBe(
      '/Users/alice/My Docs/final report.html',
    )
    expect(parseFileUrl('file:///Users/alice/caf%C3%A9/%231.md')).toBe('/Users/alice/café/#1.md')
    expect(parseFileUrl('file:///Users/alice/folder/')).toBe('/Users/alice/folder/')
    expect(parseFileUrl('FILE:///Users/alice/report.html')).toBe('/Users/alice/report.html')
    expect(parseFileUrl('file://localhost/Users/alice/index.html')).toBe('/Users/alice/index.html')
    expect(parseFileUrl('file://LOCALHOST/Users/alice/My%20File.txt')).toBe('/Users/alice/My File.txt')
  })

  it('strips line-number fragments (#L...) and query strings from file:// URLs', () => {
    expect(parseFileUrl('file:///Users/alice/src/app.ts#L42')).toBe('/Users/alice/src/app.ts')
    expect(parseFileUrl('file:///Users/alice/src/app.ts#L10-L25')).toBe('/Users/alice/src/app.ts')
    expect(parseFileUrl('file:///Users/alice/report.html?tab=summary#section-2')).toBe('/Users/alice/report.html')
  })

  it('decodes Windows drive-letter file:// URLs into Windows paths', () => {
    expect(parseFileUrl('file:///C:/Users/Alice/My%20Report.html')).toBe('C:\\Users\\Alice\\My Report.html')
    expect(parseFileUrl('file:///c:/project/src/index.ts#L12')).toBe('c:\\project\\src\\index.ts')
    expect(parseFileUrl('file:///C%3A/Users/Alice/report.html')).toBe('C:\\Users\\Alice\\report.html')
    expect(parseFileUrl('file://C:/Users/Alice/report.html')).toBe('C:\\Users\\Alice\\report.html')
    expect(parseFileUrl('file://localhost/C:/Users/Alice/report.html')).toBe('C:\\Users\\Alice\\report.html')
    expect(parseFileUrl('file:///C:/')).toBe('C:\\')
  })

  it('rejects non-file schemes, non-local hosts, relative file: URLs, empty paths, and malformed encodings', () => {
    expect(parseFileUrl('https://example.com/index.html')).toBeNull()
    expect(parseFileUrl('javascript:alert(1)')).toBeNull()
    expect(parseFileUrl('file://')).toBeNull()
    expect(parseFileUrl('file:')).toBeNull()
    expect(parseFileUrl('file:relative/path.txt')).toBeNull()
    expect(parseFileUrl('file://attacker.example/share/file.html')).toBeNull()
    expect(parseFileUrl('file:////attacker.example/share/evil.exe')).toBeNull()
    expect(parseFileUrl('file://localhost//attacker.example/share/evil.exe')).toBeNull()
    expect(parseFileUrl('file:///\\\\attacker.example\\share\\evil.exe')).toBeNull()
    expect(parseFileUrl('file:///%5C%5Cattacker.example%5Cshare%5Cevil.exe')).toBeNull()
    expect(parseFileUrl('file://localhost:8080/Users/alice/index.html')).toBeNull()
    expect(parseFileUrl('file:///tmp/bad%E0%A4%A.txt')).toBeNull()
    expect(parseFileUrl('file:///tmp/nul%00byte.txt')).toBeNull()
    expect(parseFileUrl('file:///tmp/a%2Fb.txt')).toBeNull()
    expect(parseFileUrl('file:///tmp/a%5Cb.txt')).toBeNull()
  })
})

describe('markdownUrlTransform', () => {
  it('preserves file:// URLs alongside allowed http(s) protocols and relative paths', () => {
    expect(markdownUrlTransform('https://example.com/docs?a=1#top', 'href')).toBe('https://example.com/docs?a=1#top')
    expect(markdownUrlTransform('http://localhost:3000', 'href')).toBe('http://localhost:3000')
    expect(markdownUrlTransform('file:///Users/alice/My%20Report.html#L5', 'href')).toBe(
      'file:///Users/alice/My%20Report.html#L5',
    )
    expect(markdownUrlTransform('file:///Users/alice/index.html')).toBe('file:///Users/alice/index.html')
    expect(markdownUrlTransform('docs/guide.md', 'href')).toBe('docs/guide.md')
    expect(markdownUrlTransform('docs/a:b.md', 'href')).toBe('docs/a:b.md')
    expect(markdownUrlTransform('#heading:1', 'href')).toBe('#heading:1')
  })

  it('strips unsafe and unsupported schemes, control chars, malformed file: URLs, and file: image sources', () => {
    const unsafe = [
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      '  javascript:alert(1)',
      'java\nscript:alert(1)',
      'javascript://comment%0aalert(1)',
      'data:text/html,<script>alert(1)</script>',
      'data:text/html;base64,PHNjcmlwdD4=',
      'vbscript:msgbox(1)',
      'blob:https://example.com/1234',
      'about:blank',
      'mailto:dev@example.com',
      'irc://irc.example.com/room',
      'ircs://irc.example.com/room',
      'xmpp:user@example.com',
      'https://example.com/bad\nline',
      'https://example.com/bad\0nul',
      'file://',
      'file:relative.txt',
      'file://evil.example/share/doc.html',
      'file:////attacker.example/share/evil.exe',
      'file://localhost//attacker.example/share/evil.exe',
      'file:///\\\\attacker.example\\share\\evil.exe',
      'file:///%5C%5Cattacker.example%5Cshare%5Cevil.exe',
      'file:///tmp/bad%E0%A4%A.txt',
    ]
    for (const url of unsafe) {
      expect(markdownUrlTransform(url, 'href'), url).toBe('')
    }

    // Non-href attributes (e.g. <img src>) must never allow file://.
    expect(markdownUrlTransform('file:///Users/alice/secret.png', 'src')).toBe('')
    expect(markdownUrlTransform('https://example.com/pic.png', 'src')).toBe('https://example.com/pic.png')
    expect(markdownUrlTransform('img/diagram.png', 'src')).toBe('img/diagram.png')
  })
})

describe('resolveMarkdownLink & resolveMarkdownImage', () => {
  it('classifies external URLs, local file:// URLs, and repository-relative paths', () => {
    expect(resolveMarkdownLink('https://example.com/a', 'docs/page.md', '/repo')).toEqual({
      kind: 'external',
      url: 'https://example.com/a',
    })
    expect(resolveMarkdownLink('file:///Users/alice/My%20Page.html#L10', 'docs/page.md', '/repo')).toEqual({
      kind: 'file-url',
      url: 'file:///Users/alice/My%20Page.html#L10',
      localPath: '/Users/alice/My Page.html',
    })
    expect(resolveMarkdownLink('../README.md#install', 'docs/page.md', '/repo')).toEqual({
      kind: 'repo-file',
      file: 'README.md',
      absolutePath: '/repo/README.md',
    })
    expect(resolveMarkdownLink('/docs/guide.md', 'src/index.md', '/repo')).toEqual({
      kind: 'repo-file',
      file: 'docs/guide.md',
      absolutePath: '/repo/docs/guide.md',
    })
  })

  it('rejects empty, fragment-only, invalid file://, and unsafe schemes even if called directly', () => {
    expect(resolveMarkdownLink(undefined, '', '/repo')).toBeNull()
    expect(resolveMarkdownLink('', '', '/repo')).toBeNull()
    expect(resolveMarkdownLink('#section', 'README.md', '/repo')).toBeNull()
    expect(resolveMarkdownLink('javascript:alert(1)', 'README.md', '/repo')).toBeNull()
    expect(resolveMarkdownLink('data:text/html,hi', 'README.md', '/repo')).toBeNull()
    expect(resolveMarkdownLink('vbscript:foo', 'README.md', '/repo')).toBeNull()
    expect(resolveMarkdownLink('mailto:dev@example.com', 'README.md', '/repo')).toBeNull()
    expect(resolveMarkdownLink('irc://irc.example.com/room', 'README.md', '/repo')).toBeNull()
    expect(resolveMarkdownLink('xmpp:user@example.com', 'README.md', '/repo')).toBeNull()
    expect(resolveMarkdownLink('https://example.com/\nfoo', 'README.md', '/repo')).toBeNull()
    expect(resolveMarkdownLink('file://attacker.example/share/x', 'README.md', '/repo')).toBeNull()
  })

  it('rejects file:// and unsafe schemes for images while keeping http(s) and repo-relative images', () => {
    expect(resolveMarkdownImage('https://example.com/a.png', 'README.md', '/repo')).toEqual({
      url: 'https://example.com/a.png',
      local: false,
    })
    expect(resolveMarkdownImage('img/a.png', 'docs/page.md', '/repo')).toEqual({
      url: '/repo/docs/img/a.png',
      local: true,
    })
    expect(resolveMarkdownImage('file:///Users/alice/a.png', 'README.md', '/repo')).toBeNull()
    expect(resolveMarkdownImage('javascript:alert(1)', 'README.md', '/repo')).toBeNull()
  })
})

describe('openMarkdownLink', () => {
  it('opens external URLs via openExternal, file:// URLs via openPath, and repo files via onOpenFile', async () => {
    const handlers = makeActions()

    await openMarkdownLink({ kind: 'external', url: 'https://example.com' }, handlers)
    expect(handlers.openExternal).toHaveBeenCalledWith('https://example.com')

    await openMarkdownLink(
      { kind: 'file-url', url: 'file:///Users/alice/My%20Report.html#L4', localPath: '/Users/alice/My Report.html' },
      handlers,
    )
    expect(handlers.openPath).toHaveBeenCalledWith('/Users/alice/My Report.html')

    await openMarkdownLink({ kind: 'repo-file', file: 'docs/guide.md', absolutePath: '/repo/docs/guide.md' }, handlers)
    expect(handlers.onOpenFile).toHaveBeenCalledWith('docs/guide.md')
    expect(handlers.onError).not.toHaveBeenCalled()
  })

  it('reports errors via onError instead of failing silently', async () => {
    const openErr = new Error('No application knows how to open this file')
    const extErr = new Error('Refusing to open a link')
    const handlers = makeActions({
      openPath: vi.fn(async () => {
        throw openErr
      }),
      openExternal: vi.fn(async () => {
        throw extErr
      }),
    })

    await openMarkdownLink(
      { kind: 'file-url', url: 'file:///missing.html', localPath: '/missing.html' },
      handlers,
    )
    expect(handlers.onError).toHaveBeenCalledWith('Could not open file', openErr)

    await openMarkdownLink({ kind: 'external', url: 'https://example.com' }, handlers)
    expect(handlers.onError).toHaveBeenCalledWith('Could not open link', extErr)
  })
})

describe('Markdown link context menu builders & transcript composition', () => {
  it('builds Open link in browser and Copy link URL for external http(s) links', async () => {
    const actions = makeActions()
    const items = buildMarkdownLinkContextMenuItems({ kind: 'external', url: 'https://example.com/docs' }, actions)
    expect(items.map((item) => item.label)).toEqual(['Open link in browser', 'Copy link URL'])

    items[0].onSelect?.()
    items[1].onSelect?.()
    await Promise.resolve()

    expect(actions.openExternal).toHaveBeenCalledWith('https://example.com/docs')
    expect(actions.copyText).toHaveBeenCalledWith('https://example.com/docs', 'link URL')
  })

  it('builds Open file, Reveal in file manager, Copy link URL, and Copy path for file:// links', async () => {
    const actions = makeActions()
    const target = {
      kind: 'file-url' as const,
      url: 'file:///Users/alice/My%20Report.html#L10',
      localPath: '/Users/alice/My Report.html',
    }
    const items = buildMarkdownLinkContextMenuItems(target, actions)
    expect(items.map((item) => item.label)).toEqual([
      'Open file',
      'Reveal in file manager',
      'Copy link URL',
      'Copy path',
    ])

    items[0].onSelect?.()
    items[1].onSelect?.()
    items[2].onSelect?.()
    items[3].onSelect?.()
    await Promise.resolve()

    expect(actions.openPath).toHaveBeenCalledWith('/Users/alice/My Report.html')
    expect(actions.showItemInFolder).toHaveBeenCalledWith('/Users/alice/My Report.html')
    expect(actions.copyText).toHaveBeenNthCalledWith(1, 'file:///Users/alice/My%20Report.html#L10', 'link URL')
    expect(actions.copyText).toHaveBeenNthCalledWith(2, '/Users/alice/My Report.html', 'path')
  })

  it('builds Open file and Copy path for repository-relative links', async () => {
    const actions = makeActions()
    const items = buildMarkdownLinkContextMenuItems(
      { kind: 'repo-file', file: 'docs/guide.md', absolutePath: '/repo/docs/guide.md' },
      actions,
    )
    expect(items.map((item) => item.label)).toEqual(['Open file', 'Copy path'])

    items[0].onSelect?.()
    items[1].onSelect?.()
    await Promise.resolve()

    expect(actions.onOpenFile).toHaveBeenCalledWith('docs/guide.md')
    expect(actions.copyText).toHaveBeenCalledWith('docs/guide.md', 'path')
  })

  it('attaches link items to bubbling events and composes them cleanly above chat transcript actions', () => {
    const actions = makeActions()
    const linkItems = buildMarkdownLinkContextMenuItems(
      { kind: 'external', url: 'https://example.com' },
      actions,
    )
    const messageItems: MenuItem[] = [
      { label: 'Copy', disabled: true },
      { label: 'Copy message' },
      { label: 'Quote message' },
      { label: 'Pin message' },
    ]

    const nativeEvent = {}
    attachLinkContextMenuItems({ nativeEvent }, linkItems)
    const consumed = consumeLinkContextMenuItems({ nativeEvent }, actions)
    expect(consumed).toBe(linkItems)
    // Consuming removes the entry so it cannot leak to later handlers.
    expect(consumeLinkContextMenuItems({ nativeEvent }, actions)).toEqual([])

    const combined = combineLinkAndMessageMenuItems(consumed, messageItems)
    expect(combined.map((item) => (item.type === 'separator' ? '---' : item.label))).toEqual([
      'Open link in browser',
      'Copy link URL',
      '---',
      'Copy',
      'Copy message',
      'Quote message',
      'Pin message',
    ])

    expect(combineLinkAndMessageMenuItems([], messageItems)).toBe(messageItems)
    expect(combineLinkAndMessageMenuItems(linkItems, [])).toBe(linkItems)
  })

  it('falls back to inspecting event.target.closest("a[href]") when items were not pre-attached', () => {
    const actions = makeActions()
    const fakeAnchor = {
      getAttribute: (name: string) => (name === 'href' ? 'file:///Users/alice/My%20File.html#L2' : null),
    }
    const fakeTarget = {
      closest: (selector: string) => (selector === 'a[href]' ? fakeAnchor : null),
    } as unknown as EventTarget

    expect(extractFallbackLinkTarget(fakeTarget)).toEqual({
      kind: 'file-url',
      url: 'file:///Users/alice/My%20File.html#L2',
      localPath: '/Users/alice/My File.html',
    })

    const items = consumeLinkContextMenuItems({ target: fakeTarget }, actions)
    expect(items.map((item) => item.label)).toEqual([
      'Open file',
      'Reveal in file manager',
      'Copy link URL',
      'Copy path',
    ])

    // Unsafe href on a raw DOM anchor must still be rejected.
    const unsafeTarget = {
      closest: () => ({ getAttribute: () => 'javascript:alert(1)' }),
    } as unknown as EventTarget
    expect(extractFallbackLinkTarget(unsafeTarget)).toBeNull()
  })
})

describe('MarkdownView component rendering, interaction, and CSS safety', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    openExternalMock.mockResolvedValue(undefined)
    openPathMock.mockResolvedValue(undefined)
    showItemInFolderMock.mockResolvedValue(undefined)
    writeClipboardTextMock.mockResolvedValue(undefined)
  })

  it('renders file://, https://, and repo-relative links with href while stripping unsafe schemes to bare <a>', () => {
    const source = [
      '- [Local HTML](file:///Users/alice/My%20Report.html#L12)',
      '- [Spaced](<file:///Users/alice/My Folder/index.html#L5>)',
      '- <file:///Users/alice/autolink.html>',
      '- [Web](https://example.com/docs)',
      '- [Guide](docs/guide.md)',
      '- [XSS](javascript:alert(1))',
      '- [Data](data:text/html,<script>alert(1)</script>)',
      '- [VBS](vbscript:msgbox(1))',
      '- [RemoteFile](file://attacker.example/share/evil.exe)',
      '',
      '![Blocked file img](file:///Users/alice/secret.png)',
    ].join('\n')

    const html = renderToStaticMarkup(
      createElement(MarkdownView, {
        source,
        path: 'README.md',
        repoPath: '/repo',
        onOpenFile: vi.fn(),
        frontmatter: false,
      }),
    )

    expect(html).toContain('<a href="file:///Users/alice/My%20Report.html#L12" title="/Users/alice/My Report.html">Local HTML</a>')
    expect(html).toContain('<a href="file:///Users/alice/My%20Folder/index.html#L5" title="/Users/alice/My Folder/index.html">Spaced</a>')
    expect(html).toContain('<a href="file:///Users/alice/autolink.html" title="/Users/alice/autolink.html">file:///Users/alice/autolink.html</a>')
    expect(html).toContain('<a href="https://example.com/docs" title="https://example.com/docs">Web</a>')
    expect(html).toContain('<a href="#docs/guide.md" title="docs/guide.md">Guide</a>')
    // Unsafe / invalid schemes render inert <a> without href.
    expect(html).toContain('<a>XSS</a>')
    expect(html).toContain('<a>Data</a>')
    expect(html).toContain('<a>VBS</a>')
    expect(html).toContain('<a>RemoteFile</a>')
    expect(html).not.toContain('javascript:')
    expect(html).not.toContain('data:text/html')
    expect(html).not.toContain('vbscript:')
    expect(html).not.toContain('attacker.example')
    // file:// image sources must not render an <img> tag.
    expect(html).not.toContain('<img')
  })

  it('wires MarkdownLink onClick and onContextMenu to openExternal, openPath, toast on error, clipboard, and menu', async () => {
    const MarkdownLinkComponent = MARKDOWN_COMPONENTS.a as (props: ComponentProps<'a'>) => ReactElement<ComponentProps<'a'>>
    const capturedLinks: ReactElement<ComponentProps<'a'>>[] = []

    // Capture rendered <a> React elements produced by MarkdownLink inside real React context.
    function CaptureLink(props: ComponentProps<'a'>) {
      const rendered = MarkdownLinkComponent(props)
      capturedLinks.push(rendered)
      return rendered
    }

    renderToStaticMarkup(
      createElement(
        'div',
        null,
        createElement(CaptureLink, { href: 'file:///Users/alice/My%20Report.html#L42', children: 'Report' }),
        createElement(CaptureLink, { href: 'https://example.com/home', children: 'Home' }),
        createElement(CaptureLink, { href: 'javascript:alert(1)', children: 'Bad' }),
      ),
    )

    expect(capturedLinks).toHaveLength(3)
    const [fileLink, webLink, badLink] = capturedLinks

    // Unsafe link has no href or interactive handlers.
    expect(badLink.props.href).toBeUndefined()
    expect(badLink.props.onClick).toBeUndefined()
    expect(badLink.props.onContextMenu).toBeUndefined()

    // Left-clicking file:// link decodes path, strips #L42, and opens via api.app.openPath.
    const preventFileClick = vi.fn()
    fileLink.props.onClick?.({ preventDefault: preventFileClick } as unknown as Parameters<NonNullable<ComponentProps<'a'>['onClick']>>[0])
    await Promise.resolve()
    expect(preventFileClick).toHaveBeenCalledTimes(1)
    expect(openPathMock).toHaveBeenCalledWith('/Users/alice/My Report.html')

    // Failed file:// open surfaces an error toast instead of failing silently.
    openPathMock.mockRejectedValueOnce(new Error('ENOENT: file not found'))
    fileLink.props.onClick?.({ preventDefault: vi.fn() } as unknown as Parameters<NonNullable<ComponentProps<'a'>['onClick']>>[0])
    await Promise.resolve()
    await Promise.resolve()
    expect(toastMock).toHaveBeenCalledWith('error', 'Could not open file', 'ENOENT: file not found')

    // Right-clicking file:// link opens context menu and attaches items for transcript composition.
    const nativeEvent = {}
    const contextEvent = {
      clientX: 120,
      clientY: 240,
      nativeEvent,
      preventDefault: vi.fn(),
    }
    fileLink.props.onContextMenu?.(contextEvent as unknown as Parameters<NonNullable<ComponentProps<'a'>['onContextMenu']>>[0])
    expect(openContextMenuMock).toHaveBeenCalledTimes(1)
    const fileMenuItems = openContextMenuMock.mock.calls[0][1] as MenuItem[]
    expect(fileMenuItems.map((item) => item.label)).toEqual([
      'Open file',
      'Reveal in file manager',
      'Copy link URL',
      'Copy path',
    ])

    // Selecting menu actions executes the underlying OS/clipboard APIs.
    fileMenuItems.find((item) => item.label === 'Reveal in file manager')?.onSelect?.()
    fileMenuItems.find((item) => item.label === 'Copy link URL')?.onSelect?.()
    fileMenuItems.find((item) => item.label === 'Copy path')?.onSelect?.()
    await Promise.resolve()
    expect(showItemInFolderMock).toHaveBeenCalledWith('/Users/alice/My Report.html')
    expect(writeClipboardTextMock).toHaveBeenCalledWith('file:///Users/alice/My%20Report.html#L42')
    expect(writeClipboardTextMock).toHaveBeenCalledWith('/Users/alice/My Report.html')

    // Attached items are consumable by an enclosing chat transcript handler.
    const consumed = consumeLinkContextMenuItems({ nativeEvent }, createMarkdownLinkActions())
    expect(consumed).toEqual(fileMenuItems)

    // Left-clicking https:// link calls api.app.openExternal; right-clicking offers browser + copy URL.
    const preventWebClick = vi.fn()
    webLink.props.onClick?.({ preventDefault: preventWebClick } as unknown as Parameters<NonNullable<ComponentProps<'a'>['onClick']>>[0])
    await Promise.resolve()
    expect(preventWebClick).toHaveBeenCalledTimes(1)
    expect(openExternalMock).toHaveBeenCalledWith('https://example.com/home')

    // Failed external open surfaces an error toast instead of failing silently.
    openExternalMock.mockRejectedValueOnce(new Error('Browser launch failed'))
    webLink.props.onClick?.({ preventDefault: vi.fn() } as unknown as Parameters<NonNullable<ComponentProps<'a'>['onClick']>>[0])
    await Promise.resolve()
    await Promise.resolve()
    expect(toastMock).toHaveBeenCalledWith('error', 'Could not open link', 'Browser launch failed')

    // Failed reveal surfaces an error toast.
    showItemInFolderMock.mockRejectedValueOnce(new Error('Reveal failed'))
    fileMenuItems.find((item) => item.label === 'Reveal in file manager')?.onSelect?.()
    await Promise.resolve()
    await Promise.resolve()
    expect(toastMock).toHaveBeenCalledWith('error', 'Could not reveal file', 'Reveal failed')

    openContextMenuMock.mockClear()
    const webCtx = { clientX: 40, clientY: 50, nativeEvent: {}, preventDefault: vi.fn() }
    openMarkdownLinkContextMenu(webCtx, { kind: 'external', url: 'https://example.com/home' }, createMarkdownLinkActions())
    const webMenuItems = openContextMenuMock.mock.calls[0][1] as MenuItem[]
    expect(webMenuItems.map((item) => item.label)).toEqual(['Open link in browser', 'Copy link URL'])
    webMenuItems.find((item) => item.label === 'Copy link URL')?.onSelect?.()
    await Promise.resolve()
    expect(writeClipboardTextMock).toHaveBeenCalledWith('https://example.com/home')

    // Right-click "Open link in browser" uses the same openExternal path and surfaces failure toasts.
    toastMock.mockClear()
    openExternalMock.mockRejectedValueOnce(new Error('Context menu browser launch failed'))
    webMenuItems.find((item) => item.label === 'Open link in browser')?.onSelect?.()
    await Promise.resolve()
    await Promise.resolve()
    expect(toastMock).toHaveBeenCalledWith('error', 'Could not open link', 'Context menu browser launch failed')
  })

  it('shared openExternalUrl helper opens links and reports rejections via error toast without unhandled rejections', async () => {
    openExternalMock.mockResolvedValueOnce(undefined)
    await expect(openExternalUrl('https://github.com/danyo1399/opengit')).resolves.toBe(true)
    expect(openExternalMock).toHaveBeenCalledWith('https://github.com/danyo1399/opengit')
    expect(toastMock).not.toHaveBeenCalled()

    openExternalMock.mockRejectedValueOnce(new Error('No browser configured'))
    await expect(openExternalUrl('https://github.com/danyo1399/opengit', 'Could not open on GitHub')).resolves.toBe(false)
    expect(toastMock).toHaveBeenCalledWith('error', 'Could not open on GitHub', 'No browser configured')
  })

  it('scopes interactive Markdown link styling to .og-markdown a[href] only', () => {
    const css = readFileSync(
      join(import.meta.dirname, '..', 'src', 'renderer', 'src', 'components', 'code', 'MarkdownView.css'),
      'utf8',
    )
    expect(css).toContain('.og-markdown a[href] {')
    expect(css).toContain('.og-markdown a[href]:hover {')
    expect(css).not.toMatch(/\.og-markdown a\s*\{/)
    expect(css).not.toMatch(/\.og-markdown a:hover\s*\{/)
  })
})
