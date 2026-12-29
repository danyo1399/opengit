/**
 * URL sanitization, `file://` path decoding, opening, and context-menu helpers
 * for links rendered inside `MarkdownView` and chat transcripts.
 */
import type { MenuItem } from '@renderer/state/uiStore'
import { dirName } from '@renderer/util/format'
import { joinPath, normalisePath } from '@renderer/util/paths'
import { isAllowedExternalUrl } from '@shared/externalLinks'

const SAFE_WEB_PROTOCOL = /^https?$/i
const SAFE_LINK_PROTOCOL = /^(https?|file)$/i
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:/i
const WINDOWS_DRIVE_PATH = /^[a-z]:[\\/]/i

export type MarkdownLinkTarget =
  | { kind: 'external'; url: string }
  | { kind: 'file-url'; url: string; localPath: string }
  | {
      kind: 'repo-file'
      file: string
      absolutePath: string
      /** Optional repository-root fallback when `file` was resolved against a session subfolder `cwd`. */
      fallbackFile?: string
      fallbackAbsolutePath?: string
    }

export interface OpenMarkdownLinkHandlers {
  openExternal: (url: string) => Promise<void>
  openPath: (localPath: string) => Promise<void>
  onOpenFile: (file: string) => void | Promise<void>
  /** Check whether an absolute file path exists on disk (used for cwd-first then repo-root link resolution). */
  fileExists?: (absolutePath: string) => Promise<boolean>
  onError: (title: string, cause: unknown) => void
}

export interface MarkdownLinkContextMenuActions extends OpenMarkdownLinkHandlers {
  showItemInFolder: (localPath: string) => Promise<void>
  copyText: (text: string, label: string) => Promise<void>
}

export interface ContextMenuEventLike {
  nativeEvent?: unknown
  target?: EventTarget | null
}

interface AnchorLike {
  getAttribute?: (name: string) => string | null
}

interface ElementLike {
  closest?: (selector: string) => unknown
}

/**
 * Decode a local `file://` URL into an OS filesystem path, stripping any query
 * string or fragment (such as `#L42` or `#L10-L20`).
 *
 * Returns `null` for non-`file://` URLs, non-local hosts, leading double-slash
 * UNC/SMB paths, empty paths, malformed percent-encoding, encoded path
 * separators (`%2F`, `%5C`), or NUL bytes.
 */
export function parseFileUrl(url: string): string | null {
  const trimmed = url.trim()
  if (!/^file:\/\/(?:localhost(?=\/)|\/|[A-Za-z]:\/)/i.test(trimmed)) return null

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (parsed.protocol !== 'file:') return null
  if (parsed.hostname !== '' && parsed.hostname.toLowerCase() !== 'localhost') return null
  // Reject leading double slashes (e.g. `file:////host/share`, `file:///\\host\share`),
  // which resolve to remote UNC/SMB paths on Windows, and encoded path separators.
  if (parsed.pathname.startsWith('//')) return null
  if (/%2f|%5c/i.test(parsed.pathname)) return null

  let decoded: string
  try {
    decoded = decodeURIComponent(parsed.pathname)
  } catch {
    return null
  }
  if (!decoded || decoded.startsWith('//') || decoded.includes('\0')) return null

  // Windows drive-letter paths: `file:///C:/Users/...` or `file:///C%3A/Users/...`.
  if (/^\/[A-Za-z]:(?:\/|$)/.test(decoded)) {
    const winPath = decoded.slice(1).replace(/\//g, '\\')
    return winPath.length === 2 ? `${winPath}\\` : winPath
  }

  return decoded
}

/**
 * Custom `urlTransform` for `ReactMarkdown`: preserves local `file://` links alongside
 * allowed external web protocols (`http`, `https`) and relative URLs, while rejecting
 * unsafe or unsupported schemes (`javascript:`, `data:`, `vbscript:`, `mailto:`, `irc:`,
 * `xmpp:`, etc.) and control-character-bearing URLs so links stay aligned with the
 * main-process external-link allowlist.
 *
 * Non-`href` attributes (such as `<img src>`) keep the stricter web-only protocol
 * allowlist so `file:` is never permitted as an image source.
 */
export function markdownUrlTransform(value: string, key?: string): string {
  const colon = value.indexOf(':')
  const questionMark = value.indexOf('?')
  const numberSign = value.indexOf('#')
  const slash = value.indexOf('/')

  if (
    colon === -1 ||
    (slash !== -1 && colon > slash) ||
    (questionMark !== -1 && colon > questionMark) ||
    (numberSign !== -1 && colon > numberSign)
  ) {
    return value
  }

  const protocol = value.slice(0, colon)
  const allow = key === undefined || key === 'href' ? SAFE_LINK_PROTOCOL : SAFE_WEB_PROTOCOL
  if (!allow.test(protocol)) return ''

  if (/^file$/i.test(protocol)) {
    return parseFileUrl(value) !== null ? value : ''
  }

  return isAllowedExternalUrl(value) ? value : ''
}

/**
 * Resolve a Markdown link `href` into a typed target: an external `http(s)` URL, a local
 * `file://` URL with its decoded filesystem path, a repository-relative file,
 * or `null` if empty, fragment-only, invalid, or using an unsafe/unsupported scheme.
 *
 * When `options.baseDir` is provided (for example, a folder-scoped Agent Chat session),
 * relative links resolve against `baseDir` first and carry an optional repository-root
 * fallback when `options.fallbackToRepoRoot` is enabled.
 */
export function resolveMarkdownLink(
  href: string | undefined,
  file: string,
  repoPath: string,
  options?: { baseDir?: string; fallbackToRepoRoot?: boolean },
): MarkdownLinkTarget | null {
  if (!href) return null
  const trimmed = href.trim()
  if (!trimmed) return null

  if (HAS_SCHEME.test(trimmed) && !WINDOWS_DRIVE_PATH.test(trimmed)) {
    const protocol = trimmed.slice(0, trimmed.indexOf(':'))
    if (/^file$/i.test(protocol)) {
      const localPath = parseFileUrl(trimmed)
      return localPath ? { kind: 'file-url', url: trimmed, localPath } : null
    }
    if (SAFE_WEB_PROTOCOL.test(protocol) && isAllowedExternalUrl(trimmed)) {
      return { kind: 'external', url: trimmed }
    }
    return null
  }

  const clean = trimmed.split(/[?#]/)[0]
  if (clean === '') return null
  const rooted = clean.startsWith('/') || clean.startsWith('\\')
  const baseDir = options?.baseDir ? normalisePath(options.baseDir) : ''
  const folder = baseDir || dirName(file)
  const inside = normalisePath(
    rooted ? clean.slice(1) : folder === '' ? clean : joinPath(folder, clean),
  )
  if (inside === '') return null
  let fallbackFile: string | undefined
  let fallbackAbsolutePath: string | undefined
  if (!rooted && baseDir && options?.fallbackToRepoRoot) {
    const rootCandidate = normalisePath(clean)
    if (rootCandidate && rootCandidate !== '..' && !rootCandidate.startsWith('../') && rootCandidate !== inside) {
      fallbackFile = rootCandidate
      fallbackAbsolutePath = repoPath ? joinPath(repoPath, rootCandidate) : rootCandidate
    }
  }
  return {
    kind: 'repo-file',
    file: inside,
    absolutePath: repoPath ? joinPath(repoPath, inside) : inside,
    ...(fallbackFile ? { fallbackFile, fallbackAbsolutePath } : {}),
  }
}

/**
 * Resolve a Markdown image `src` into either an HTTP(S) URL or a local file path
 * inside the repository. Rejects `file:` and all other non-HTTP(S) schemes.
 */
export function resolveMarkdownImage(
  src: string | undefined,
  file: string,
  repoPath: string,
  options?: { baseDir?: string },
): { url: string; local: boolean } | null {
  if (!src) return null
  const trimmed = src.trim()
  if (!trimmed) return null
  if (HAS_SCHEME.test(trimmed) && !WINDOWS_DRIVE_PATH.test(trimmed)) {
    return isAllowedExternalUrl(trimmed) ? { url: trimmed, local: false } : null
  }
  const clean = trimmed.split(/[?#]/)[0]
  if (clean === '') return null
  const baseDir = options?.baseDir ? normalisePath(options.baseDir) : ''
  const folder = baseDir || dirName(file)
  const inside = normalisePath(
    clean.startsWith('/') || clean.startsWith('\\') ? clean.slice(1) : folder === '' ? clean : joinPath(folder, clean),
  )
  if (inside === '') return null
  return { url: repoPath ? joinPath(repoPath, inside) : inside, local: true }
}

/** Open a resolved Markdown link and report any failure via `handlers.onError`. */
export async function openMarkdownLink(
  target: MarkdownLinkTarget,
  handlers: OpenMarkdownLinkHandlers,
): Promise<void> {
  try {
    if (target.kind === 'external') {
      await handlers.openExternal(target.url)
    } else if (target.kind === 'file-url') {
      await handlers.openPath(target.localPath)
    } else {
      let fileToOpen = target.file
      if (target.fallbackFile && target.fallbackAbsolutePath && handlers.fileExists) {
        const primaryExists = await handlers.fileExists(target.absolutePath).catch(() => false)
        if (!primaryExists) {
          const fallbackExists = await handlers.fileExists(target.fallbackAbsolutePath).catch(() => false)
          if (fallbackExists) fileToOpen = target.fallbackFile
        }
      }
      await handlers.onOpenFile(fileToOpen)
    }
  } catch (cause) {
    const title = target.kind === 'external' ? 'Could not open link' : 'Could not open file'
    handlers.onError(title, cause)
  }
}

/** Build context menu actions for a resolved Markdown link target. */
export function buildMarkdownLinkContextMenuItems(
  target: MarkdownLinkTarget,
  actions: MarkdownLinkContextMenuActions,
): MenuItem[] {
  if (target.kind === 'external') {
    return [
      {
        label: 'Open link in browser',
        onSelect: () => {
          void openMarkdownLink(target, actions)
        },
      },
      {
        label: 'Copy link URL',
        onSelect: () => {
          void actions.copyText(target.url, 'link URL')
        },
      },
    ]
  }

  if (target.kind === 'file-url') {
    return [
      {
        label: 'Open file',
        onSelect: () => {
          void openMarkdownLink(target, actions)
        },
      },
      {
        label: 'Reveal in file manager',
        onSelect: () => {
          void actions.showItemInFolder(target.localPath).catch((cause) => {
            actions.onError('Could not reveal file', cause)
          })
        },
      },
      {
        label: 'Copy link URL',
        onSelect: () => {
          void actions.copyText(target.url, 'link URL')
        },
      },
      {
        label: 'Copy path',
        onSelect: () => {
          void actions.copyText(target.localPath, 'path')
        },
      },
    ]
  }

  return [
    {
      label: 'Open file',
      onSelect: () => {
        void openMarkdownLink(target, actions)
      },
    },
    {
      label: 'Copy path',
      onSelect: () => {
        void actions.copyText(target.file, 'path')
      },
    },
  ]
}

const pendingLinkMenuByEvent = new WeakMap<object, MenuItem[]>()

function eventKey(event: ContextMenuEventLike): object {
  return (event.nativeEvent && typeof event.nativeEvent === 'object' ? event.nativeEvent : event) as object
}

/**
 * Attach link context menu items to a bubbling `contextmenu` event so an enclosing
 * transcript handler can compose them above message-level actions without losing either.
 */
export function attachLinkContextMenuItems(event: ContextMenuEventLike, items: MenuItem[]): void {
  if (items.length === 0) return
  pendingLinkMenuByEvent.set(eventKey(event), items)
}

/**
 * Inspect an event target's nearest `<a href>` ancestor when no `MarkdownLink`
 * handler attached items directly (for example, non-Markdown anchors or direct
 * calls in tests).
 */
export function extractFallbackLinkTarget(target: EventTarget | null): MarkdownLinkTarget | null {
  if (!target || typeof target !== 'object') return null
  const el = target as ElementLike
  if (typeof el.closest !== 'function') return null
  const anchor = el.closest('a[href]') as AnchorLike | null
  const href = anchor && typeof anchor.getAttribute === 'function' ? anchor.getAttribute('href') : null
  if (!href) return null
  const resolved = resolveMarkdownLink(href, '', '')
  if (!resolved || resolved.kind === 'repo-file') return null
  return resolved
}

/**
 * Retrieve link context menu items attached by a child `MarkdownLink` on this
 * event, falling back to inspecting `event.target.closest('a[href]')`.
 */
export function consumeLinkContextMenuItems(
  event: ContextMenuEventLike,
  fallbackActions?: MarkdownLinkContextMenuActions,
): MenuItem[] {
  const key = eventKey(event)
  const attached = pendingLinkMenuByEvent.get(key)
  if (attached) {
    pendingLinkMenuByEvent.delete(key)
    return attached
  }
  if (!fallbackActions) return []
  const fallbackTarget = extractFallbackLinkTarget(event.target ?? null)
  return fallbackTarget ? buildMarkdownLinkContextMenuItems(fallbackTarget, fallbackActions) : []
}

/** Combine link actions above message actions with a separator when both are present. */
export function combineLinkAndMessageMenuItems(linkItems: MenuItem[], messageItems: MenuItem[]): MenuItem[] {
  if (linkItems.length === 0) return messageItems
  if (messageItems.length === 0) return linkItems
  return [...linkItems, { type: 'separator' }, ...messageItems]
}
