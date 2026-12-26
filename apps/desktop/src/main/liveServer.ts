/**
 * Built-in loopback-only HTTP static server and SSE live-reload server for
 * repository worktrees. Supports both lightweight on-demand preview servers
 * (for in-app `HtmlView`) and persistent VS Code-style Live Server mode.
 */
import { createReadStream, watch, type FSWatcher } from 'node:fs'
import { promises as fs } from 'node:fs'
import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import path from 'node:path'
import type { LiveServerApi } from '../shared/api'
import { normalizeLiveServerRoot } from '../shared/settings'
import type { LiveServerInfo } from '../shared/types'
import { resolveWorktreePath } from './fileExplorer'
import { logger } from './log'

const log = logger('liveServer')

const HOST = '127.0.0.1'
const DEFAULT_MAX_PORT_ATTEMPTS = 20
const DEFAULT_DEBOUNCE_MS = 120
const DEFAULT_WATCH_RECOVERY_MS = 250
const SSE_ENDPOINT = '/__opengit_live_reload'
const SSE_HEARTBEAT_MS = 30_000

export const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
}

/** Return the HTTP Content-Type header value for a file path. */
export function mimeTypeForPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase()
  return MIME_TYPES[ext] ?? 'application/octet-stream'
}

const isHtmlExtension = (filePath: string): boolean => {
  const ext = path.extname(filePath).toLowerCase()
  return ext === '.html' || ext === '.htm'
}

const LIVE_RELOAD_SNIPPET = [
  '<!-- Code injected by opengit Live Server -->',
  '<script>',
  '(() => {',
  "  if (typeof window === 'undefined' || !('EventSource' in window)) return;",
  `  const source = new EventSource('${SSE_ENDPOINT}');`,
  "  source.addEventListener('reload', (event) => {",
  '    try {',
  '      const payload = JSON.parse(event.data || "{}");',
  '      if (payload && payload.cssOnly) {',
  "        const links = Array.from(document.querySelectorAll('link[rel~=\"stylesheet\"]'));",
  '        if (links.length > 0) {',
  '          const stamp = Date.now();',
  '          for (const link of links) {',
  "            const raw = link.getAttribute('href');",
  '            if (!raw) continue;',
  '            const url = new URL(raw, window.location.href);',
  "            url.searchParams.set('_opengit_reload', String(stamp));",
  '            link.href = url.toString();',
  '          }',
  '          return;',
  '        }',
  '      }',
  '    } catch {}',
  '    window.location.reload();',
  '  });',
  '})();',
  '</script>',
].join('\n')

/** Inject the opengit Live Server SSE reload script into an HTML document. */
export function injectLiveReloadScript(html: string): string {
  const bodyClose = /<\/body\s*>/gi
  let lastBodyMatch: RegExpExecArray | null = null
  for (let match = bodyClose.exec(html); match !== null; match = bodyClose.exec(html)) {
    lastBodyMatch = match
  }
  if (lastBodyMatch) {
    const idx = lastBodyMatch.index
    return `${html.slice(0, idx)}${LIVE_RELOAD_SNIPPET}\n${html.slice(idx)}`
  }
  const htmlClose = /<\/html\s*>/gi
  let lastHtmlMatch: RegExpExecArray | null = null
  for (let match = htmlClose.exec(html); match !== null; match = htmlClose.exec(html)) {
    lastHtmlMatch = match
  }
  if (lastHtmlMatch) {
    const idx = lastHtmlMatch.index
    return `${html.slice(0, idx)}${LIVE_RELOAD_SNIPPET}\n${html.slice(idx)}`
  }
  return `${html}\n${LIVE_RELOAD_SNIPPET}\n`
}

interface SseClient {
  res: ServerResponse
  heartbeat: ReturnType<typeof setInterval>
}

interface RunningServer {
  key: string
  repoKey: string
  repoPath: string
  root: string
  realRepoDir: string
  rootDir: string
  realRootDir: string
  rootIno: number | null
  rootWasMissing: boolean
  closed: boolean
  port: number
  url: string
  startedAt: number
  live: boolean
  previewRefs: number
  server: Server
  sockets: Set<Socket>
  sseClients: Set<SseClient>
  watcher: FSWatcher | null
  watchRecoveryTimer: ReturnType<typeof setInterval> | null
  debounceTimer: ReturnType<typeof setTimeout> | null
  pendingChangedPaths: Set<string>
}

export interface LiveServerOptions {
  /** Invoked whenever the set of active persistent Live Servers changes. */
  onChange?: (servers: LiveServerInfo[]) => void
  /**
   * First TCP port attempted on `127.0.0.1` for Live Server mode, scanning up to
   * `maxPortAttempts` sequential ports before falling back to an ephemeral port.
   * When omitted or `0`, binds an OS-assigned ephemeral port (`listen(0)`).
   */
  preferredPort?: number
  /** Number of sequential ports to try before falling back to an ephemeral port (defaults to `20`). */
  maxPortAttempts?: number
  /** Debounce window in ms for file-change SSE reload notifications (defaults to `120`). */
  debounceMs?: number
  /** Poll interval in ms while waiting for a deleted serving root to reappear (defaults to `250`). */
  watchRecoveryMs?: number
}

function normalizeRepoKey(repoPath: string): string {
  const resolved = path.resolve(repoPath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function normalizeRootKey(root: string): string {
  return process.platform === 'win32' ? root.toLowerCase() : root
}

function makeInstanceKey(repoPath: string, normalizedRoot: string): string {
  return `${normalizeRepoKey(repoPath)}\0${normalizeRootKey(normalizedRoot)}`
}

function toInfo(entry: RunningServer): LiveServerInfo {
  return {
    repoPath: entry.repoPath,
    root: entry.root,
    host: HOST,
    port: entry.port,
    url: entry.url,
    startedAt: entry.startedAt,
  }
}

function compareLiveServerInfo(a: LiveServerInfo, b: LiveServerInfo): number {
  const repoCmp = a.repoPath.localeCompare(b.repoPath, undefined, { numeric: true, sensitivity: 'base' })
  if (repoCmp !== 0) return repoCmp
  if (a.root === '' && b.root !== '') return -1
  if (a.root !== '' && b.root === '') return 1
  return a.root.localeCompare(b.root, undefined, { numeric: true, sensitivity: 'base' })
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function isInsideRealRoot(realRootDir: string, realTarget: string): boolean {
  const root = process.platform === 'win32' ? realRootDir.toLowerCase() : realRootDir
  const target = process.platform === 'win32' ? realTarget.toLowerCase() : realTarget
  const rel = path.relative(root, target)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function hasGitSegment(relativePath: string): boolean {
  return relativePath
    .replace(/\\/g, '/')
    .split('/')
    .some((segment) => segment.toLowerCase() === '.git')
}

function shouldIgnoreWatchPath(filename: string): boolean {
  if (!filename) return false
  const segments = filename.replace(/\\/g, '/').split('/')
  return segments.some((segment) => {
    const lower = segment.toLowerCase()
    return lower === '.git' || lower === 'node_modules'
  })
}

async function resolveDirectoryRoot(
  repoPath: string,
  normalizedRoot: string,
): Promise<{ realRepoDir: string; rootDir: string; realRootDir: string; rootIno: number }> {
  const repoDir = path.resolve(repoPath)
  const repoStat = await fs.stat(repoDir).catch(() => null)
  if (!repoStat || !repoStat.isDirectory()) {
    throw new Error(`Repository folder does not exist: "${repoPath}"`)
  }
  const realRepoDir = await fs.realpath(repoDir)
  if (!normalizedRoot) {
    return { realRepoDir, rootDir: repoDir, realRootDir: realRepoDir, rootIno: repoStat.ino }
  }
  const { target } = resolveWorktreePath(repoDir, normalizedRoot)
  const rootStat = await fs.stat(target).catch(() => null)
  if (!rootStat || !rootStat.isDirectory()) {
    throw new Error(`Folder does not exist: "${normalizedRoot}"`)
  }
  const realRootDir = await fs.realpath(target)
  if (!isInsideRealRoot(realRepoDir, realRootDir) || hasGitSegment(path.relative(realRepoDir, realRootDir))) {
    throw new Error(`Folder "${normalizedRoot}" is outside the repository or inside .git.`)
  }
  return { realRepoDir, rootDir: target, realRootDir, rootIno: rootStat.ino }
}

function sendText(res: ServerResponse, status: number, message: string, extraHeaders: Record<string, string> = {}): void {
  const body = Buffer.from(message, 'utf8')
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': body.byteLength,
    'Cache-Control': 'no-store',
    ...extraHeaders,
  })
  res.end(body)
}

function encodeUrlSegments(segments: string[]): string {
  return segments.map((segment) => encodeURIComponent(segment)).join('/')
}

function normalizePreferredPort(port: number | undefined): number {
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return 0
  return port
}

/** Create the main-process Live Server controller and typed `LiveServerApi`. */
export function createLiveServerApi(options: LiveServerOptions = {}): {
  api: LiveServerApi
  shutdown: () => void
  stopAll: () => Promise<void>
  setPreferredPort: (port: number | undefined) => void
} {
  let preferredPort = normalizePreferredPort(options.preferredPort)
  const maxPortAttempts = Math.max(1, options.maxPortAttempts ?? DEFAULT_MAX_PORT_ATTEMPTS)
  const debounceMs = Math.max(10, options.debounceMs ?? DEFAULT_DEBOUNCE_MS)
  const watchRecoveryMs = Math.max(25, options.watchRecoveryMs ?? DEFAULT_WATCH_RECOVERY_MS)

  const servers = new Map<string, RunningServer>()
  const queues = new Map<string, Promise<unknown>>()

  const enqueue = <T>(key: string, task: () => Promise<T>): Promise<T> => {
    const previous = queues.get(key) ?? Promise.resolve()
    const next = previous.then(task, task)
    const cleanup = next.then(
      () => undefined,
      () => undefined,
    )
    queues.set(key, cleanup)
    void cleanup.finally(() => {
      if (queues.get(key) === cleanup) queues.delete(key)
    })
    return next
  }

  const listLiveServers = (): LiveServerInfo[] =>
    Array.from(servers.values())
      .filter((entry) => entry.live)
      .map(toInfo)
      .sort(compareLiveServerInfo)

  const notifyChange = (): void => {
    options.onChange?.(listLiveServers())
  }

  const broadcastReload = (entry: RunningServer): void => {
    if (entry.closed || !entry.live || entry.sseClients.size === 0) {
      entry.pendingChangedPaths.clear()
      return
    }
    const paths = Array.from(entry.pendingChangedPaths)
    entry.pendingChangedPaths.clear()
    const cssOnly = paths.length > 0 && paths.every((item) => /\.css$/i.test(item))
    const payload = `event: reload\ndata: ${JSON.stringify({ cssOnly, paths })}\n\n`
    for (const client of [...entry.sseClients]) {
      if (client.res.writableEnded || client.res.destroyed) {
        clearInterval(client.heartbeat)
        entry.sseClients.delete(client)
        continue
      }
      try {
        client.res.write(payload)
      } catch {
        clearInterval(client.heartbeat)
        entry.sseClients.delete(client)
      }
    }
  }

  const closeWatcher = (entry: RunningServer): void => {
    if (!entry.watcher) return
    const watcher = entry.watcher
    entry.watcher = null
    try {
      watcher.close()
    } catch {
      // Ignore watcher close errors during teardown or recovery.
    }
  }

  const clearRecoveryTimer = (entry: RunningServer): void => {
    if (!entry.watchRecoveryTimer) return
    clearInterval(entry.watchRecoveryTimer)
    entry.watchRecoveryTimer = null
  }

  const ensureWatchRecovery = (entry: RunningServer): void => {
    if (entry.closed || !entry.live || entry.watchRecoveryTimer) return
    let checking = false
    const timer = setInterval(() => {
      if (entry.closed) {
        clearRecoveryTimer(entry)
        return
      }
      if (checking) return
      checking = true
      void (async () => {
        try {
          const stat = await fs.stat(entry.rootDir).catch(() => null)
          if (entry.closed) return
          if (!stat?.isDirectory()) {
            entry.rootWasMissing = true
            return
          }
          const realRoot = await fs.realpath(entry.rootDir).catch(() => null)
          if (entry.closed || !realRoot) return
          if (!isInsideRealRoot(entry.realRepoDir, realRoot) || hasGitSegment(path.relative(entry.realRepoDir, realRoot))) {
            return
          }
          clearRecoveryTimer(entry)
          entry.realRootDir = realRoot
          entry.rootIno = stat.ino
          startWatcher(entry)
          if (entry.rootWasMissing) {
            entry.rootWasMissing = false
            entry.pendingChangedPaths.add('')
            broadcastReload(entry)
          }
        } finally {
          checking = false
        }
      })()
    }, watchRecoveryMs)
    timer.unref?.()
    entry.watchRecoveryTimer = timer
  }

  const flushWatchEvents = async (entry: RunningServer): Promise<void> => {
    if (entry.closed) return
    const stat = await fs.stat(entry.rootDir).catch(() => null)
    if (entry.closed) return
    if (!stat?.isDirectory()) {
      entry.rootWasMissing = true
      entry.pendingChangedPaths.clear()
      closeWatcher(entry)
      ensureWatchRecovery(entry)
      return
    }
    if (entry.rootIno !== null && stat.ino !== entry.rootIno) {
      entry.rootIno = stat.ino
      const realRoot = await fs.realpath(entry.rootDir).catch(() => null)
      if (realRoot && isInsideRealRoot(entry.realRepoDir, realRoot) && !hasGitSegment(path.relative(entry.realRepoDir, realRoot))) {
        entry.realRootDir = realRoot
      }
      closeWatcher(entry)
      startWatcher(entry)
    }
    broadcastReload(entry)
  }

  const startWatcher = (entry: RunningServer): void => {
    if (entry.closed || entry.watcher) return
    try {
      const watcher = watch(entry.rootDir, { recursive: true }, (_eventType, filename) => {
        if (entry.closed) return
        const rawName = typeof filename === 'string' ? filename : ''
        const normalized = path.isAbsolute(rawName) ? path.relative(entry.rootDir, rawName) : rawName
        if (shouldIgnoreWatchPath(normalized)) return
        entry.pendingChangedPaths.add(normalized.replace(/\\/g, '/'))
        if (entry.debounceTimer) clearTimeout(entry.debounceTimer)
        entry.debounceTimer = setTimeout(() => {
          entry.debounceTimer = null
          void flushWatchEvents(entry)
        }, debounceMs)
      })
      watcher.on('error', (error) => {
        if (entry.closed) return
        closeWatcher(entry)
        void fs
          .stat(entry.rootDir)
          .then((stat) => {
            if (entry.closed) return
            if (!stat.isDirectory()) {
              entry.rootWasMissing = true
              ensureWatchRecovery(entry)
            } else {
              log.warn('live server file watcher failed; falling back to manual reload', { repoPath: entry.repoPath, root: entry.root, error })
            }
          })
          .catch(() => {
            if (entry.closed) return
            entry.rootWasMissing = true
            ensureWatchRecovery(entry)
          })
      })
      watcher.on('close', () => {
        if (entry.closed || entry.watcher !== watcher) return
        entry.watcher = null
        void fs
          .stat(entry.rootDir)
          .then((stat) => {
            if (entry.closed) return
            if (!stat.isDirectory()) {
              entry.rootWasMissing = true
              ensureWatchRecovery(entry)
            }
          })
          .catch(() => {
            if (entry.closed) return
            entry.rootWasMissing = true
            ensureWatchRecovery(entry)
          })
      })
      entry.watcher = watcher
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        entry.rootWasMissing = true
        ensureWatchRecovery(entry)
      } else {
        log.warn('could not start live server file watcher; falling back to manual reload', { repoPath: entry.repoPath, root: entry.root, error })
      }
    }
  }

  const closeResourcesSync = (entry: RunningServer): void => {
    entry.closed = true
    clearRecoveryTimer(entry)
    if (entry.debounceTimer) {
      clearTimeout(entry.debounceTimer)
      entry.debounceTimer = null
    }
    entry.pendingChangedPaths.clear()
    closeWatcher(entry)
    for (const client of entry.sseClients) {
      clearInterval(client.heartbeat)
      try {
        client.res.end()
      } catch {
        // Ignore stream close errors.
      }
    }
    entry.sseClients.clear()
    for (const socket of entry.sockets) {
      try {
        socket.destroy()
      } catch {
        // Ignore socket destroy errors.
      }
    }
    entry.sockets.clear()
  }

  const teardownServer = (entry: RunningServer): Promise<void> =>
    new Promise((resolve) => {
      closeResourcesSync(entry)
      entry.server.closeAllConnections?.()
      entry.server.close(() => resolve())
    })

  const serveFile = async (entry: RunningServer, method: string, realFilePath: string, size: number, res: ServerResponse): Promise<void> => {
    const contentType = mimeTypeForPath(realFilePath)
    if (entry.live && isHtmlExtension(realFilePath)) {
      const html = await fs.readFile(realFilePath, 'utf8')
      const body = Buffer.from(injectLiveReloadScript(html), 'utf8')
      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Length': body.byteLength,
        'Cache-Control': 'no-store',
      })
      res.end(method === 'HEAD' ? undefined : body)
      return
    }

    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': size,
      'Cache-Control': 'no-store',
    })
    if (method === 'HEAD') {
      res.end()
      return
    }
    const stream = createReadStream(realFilePath)
    stream.on('error', () => {
      if (!res.headersSent) sendText(res, 500, 'Failed to read file')
      else res.destroy()
    })
    stream.pipe(res)
  }

  const serveDirectoryListing = async (
    entry: RunningServer,
    method: string,
    realDirPath: string,
    relativeDir: string,
    res: ServerResponse,
  ): Promise<void> => {
    const dirents = await fs.readdir(realDirPath, { withFileTypes: true })
    const visible = dirents
      .filter((dirent) => dirent.name.toLowerCase() !== '.git')
      .sort((a, b) => {
        const aDir = a.isDirectory() ? 0 : 1
        const bDir = b.isDirectory() ? 0 : 1
        if (aDir !== bDir) return aDir - bDir
        return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
      })

    const displayPath = relativeDir ? `/${relativeDir}/` : '/'
    const rows = visible
      .map((dirent) => {
        const isDir = dirent.isDirectory()
        const suffix = isDir ? '/' : ''
        const href = `${encodeURIComponent(dirent.name)}${suffix}`
        return `<li><a href="${escapeHtml(href)}">${escapeHtml(dirent.name + suffix)}</a></li>`
      })
      .join('\n')
    const parentLink = relativeDir ? '<li><a href="../">../</a></li>\n' : ''
    const rawHtml = [
      '<!doctype html>',
      '<html lang="en">',
      '<head>',
      '<meta charset="utf-8">',
      `<title>Index of ${escapeHtml(displayPath)}</title>`,
      '<style>body{font-family:system-ui,-apple-system,sans-serif;margin:24px;line-height:1.6}ul{list-style:none;padding:0}li{padding:2px 0}a{text-decoration:none;color:#2563eb}a:hover{text-decoration:underline}</style>',
      '</head>',
      '<body>',
      `<h1>Index of ${escapeHtml(displayPath)}</h1>`,
      '<ul>',
      `${parentLink}${rows}`,
      '</ul>',
      '</body>',
      '</html>',
    ].join('\n')

    const html = entry.live ? injectLiveReloadScript(rawHtml) : rawHtml
    const body = Buffer.from(html, 'utf8')
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': body.byteLength,
      'Cache-Control': 'no-store',
    })
    res.end(method === 'HEAD' ? undefined : body)
  }

  const handleRequest = async (entry: RunningServer, req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method ?? 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'HEAD') {
      sendText(res, 405, 'Method Not Allowed', { Allow: 'GET, HEAD' })
      return
    }

    const rawUrl = req.url ?? '/'
    const hashIdx = rawUrl.indexOf('#')
    const noHash = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl
    const queryIdx = noHash.indexOf('?')
    const rawPath = queryIdx >= 0 ? noHash.slice(0, queryIdx) : noHash
    const query = queryIdx >= 0 ? noHash.slice(queryIdx) : ''

    if (/%00/i.test(rawPath) || rawPath.includes('\0')) {
      sendText(res, 400, 'Bad Request')
      return
    }
    if (rawPath.includes('\\')) {
      sendText(res, 403, 'Forbidden')
      return
    }
    const rawSegments = rawPath.split('/')
    if (rawSegments.some((seg) => seg === '..' || seg.toLowerCase() === '.git')) {
      sendText(res, 403, 'Forbidden')
      return
    }

    let decodedPath: string
    try {
      decodedPath = decodeURIComponent(rawPath)
    } catch {
      sendText(res, 400, 'Bad Request')
      return
    }

    if (decodedPath.includes('\0')) {
      sendText(res, 400, 'Bad Request')
      return
    }
    if (decodedPath.includes('\\')) {
      sendText(res, 403, 'Forbidden')
      return
    }

    const decodedSegments = decodedPath.split('/')
    if (decodedSegments.some((seg) => seg === '..' || seg.toLowerCase() === '.git')) {
      sendText(res, 403, 'Forbidden')
      return
    }

    if (decodedPath === SSE_ENDPOINT) {
      if (!entry.live) {
        sendText(res, 404, 'Not Found')
        return
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-store',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      })
      res.flushHeaders?.()
      if (method === 'HEAD') {
        res.end()
        return
      }
      res.write(': connected\n\n')
      const heartbeat = setInterval(() => {
        if (!res.writableEnded && !res.destroyed) {
          try {
            res.write(': keepalive\n\n')
          } catch {
            // Cleaned up via close listeners.
          }
        }
      }, SSE_HEARTBEAT_MS)
      heartbeat.unref?.()
      const client: SseClient = { res, heartbeat }
      entry.sseClients.add(client)
      const cleanup = () => {
        clearInterval(heartbeat)
        entry.sseClients.delete(client)
      }
      req.on('close', cleanup)
      res.on('close', cleanup)
      return
    }

    let currentRealRoot: string
    try {
      currentRealRoot = await fs.realpath(entry.rootDir)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        entry.rootWasMissing = true
        closeWatcher(entry)
        ensureWatchRecovery(entry)
        sendText(res, 404, 'Not Found')
      } else if (code === 'EACCES') {
        sendText(res, 403, 'Forbidden')
      } else {
        sendText(res, 500, 'Internal Server Error')
      }
      return
    }

    if (!isInsideRealRoot(entry.realRepoDir, currentRealRoot) || hasGitSegment(path.relative(entry.realRepoDir, currentRealRoot))) {
      sendText(res, 403, 'Forbidden')
      return
    }

    const rootStat = await fs.stat(currentRealRoot).catch(() => null)
    if (!rootStat || !rootStat.isDirectory()) {
      entry.rootWasMissing = true
      closeWatcher(entry)
      ensureWatchRecovery(entry)
      sendText(res, 404, 'Not Found')
      return
    }

    entry.realRootDir = currentRealRoot
    if (entry.rootWasMissing || (entry.rootIno !== null && rootStat.ino !== entry.rootIno)) {
      entry.rootWasMissing = false
      entry.rootIno = rootStat.ino
      clearRecoveryTimer(entry)
      if (entry.live) {
        closeWatcher(entry)
        startWatcher(entry)
      }
    }

    const relative = decodedPath.replace(/^\/+|\/+$/g, '')
    let candidateTarget: string
    if (!relative) {
      candidateTarget = entry.rootDir
    } else {
      try {
        candidateTarget = resolveWorktreePath(entry.rootDir, relative).target
      } catch {
        sendText(res, 403, 'Forbidden')
        return
      }
    }

    let realTarget: string
    try {
      realTarget = await fs.realpath(candidateTarget)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        sendText(res, 404, 'Not Found')
      } else if (code === 'EACCES') {
        sendText(res, 403, 'Forbidden')
      } else {
        sendText(res, 500, 'Internal Server Error')
      }
      return
    }

    if (!isInsideRealRoot(currentRealRoot, realTarget) || hasGitSegment(path.relative(currentRealRoot, realTarget))) {
      sendText(res, 403, 'Forbidden')
      return
    }

    const stat = await fs.stat(realTarget).catch(() => null)
    if (!stat) {
      sendText(res, 404, 'Not Found')
      return
    }

    if (stat.isDirectory()) {
      if (!decodedPath.endsWith('/')) {
        const cleanSegments = relative ? relative.split('/') : []
        const location = cleanSegments.length > 0 ? `/${encodeUrlSegments(cleanSegments)}/${query}` : `/${query}`
        res.writeHead(302, { Location: location, 'Cache-Control': 'no-store' })
        res.end()
        return
      }

      for (const indexName of ['index.html', 'index.htm']) {
        const indexPath = path.join(realTarget, indexName)
        const realIndex = await fs.realpath(indexPath).catch(() => null)
        if (!realIndex) continue
        if (!isInsideRealRoot(entry.realRootDir, realIndex) || hasGitSegment(path.relative(entry.realRootDir, realIndex))) {
          continue
        }
        const indexStat = await fs.stat(realIndex).catch(() => null)
        if (indexStat?.isFile()) {
          await serveFile(entry, method, realIndex, indexStat.size, res)
          return
        }
      }

      await serveDirectoryListing(entry, method, realTarget, relative, res)
      return
    }

    if (!stat.isFile()) {
      sendText(res, 404, 'Not Found')
      return
    }

    await serveFile(entry, method, realTarget, stat.size, res)
  }

  const createBoundServer = async (
    key: string,
    repoKey: string,
    repoPath: string,
    root: string,
    realRepoDir: string,
    rootDir: string,
    realRootDir: string,
    rootIno: number,
    live: boolean,
  ): Promise<RunningServer> => {
    const sockets = new Set<Socket>()
    let entryRef: RunningServer | null = null

    const server = http.createServer((req, res) => {
      if (!entryRef) {
        sendText(res, 503, 'Server starting')
        return
      }
      void handleRequest(entryRef, req, res).catch((error: unknown) => {
        log.warn('live server request failed', { url: req.url, error })
        if (!res.headersSent) sendText(res, 500, 'Internal Server Error')
        else res.destroy()
      })
    })

    server.on('connection', (socket) => {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
    })

    const listenOnPort = (port: number): Promise<number> =>
      new Promise((resolve, reject) => {
        const onError = (error: NodeJS.ErrnoException) => {
          server.removeListener('listening', onListening)
          reject(error)
        }
        const onListening = () => {
          server.removeListener('error', onError)
          const address = server.address() as AddressInfo | null
          resolve(address?.port ?? port)
        }
        server.once('error', onError)
        server.once('listening', onListening)
        server.listen(port, HOST)
      })

    let boundPort: number
    const startPort = preferredPort
    if (live && startPort > 0) {
      let resolvedPort: number | null = null
      for (let offset = 0; offset < maxPortAttempts; offset++) {
        const candidate = startPort + offset
        if (candidate > 65535) break
        try {
          resolvedPort = await listenOnPort(candidate)
          break
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          if (code !== 'EADDRINUSE' && code !== 'EACCES') throw error
        }
      }
      boundPort = resolvedPort ?? (await listenOnPort(0))
    } else {
      boundPort = await listenOnPort(0)
    }

    const entry: RunningServer = {
      key,
      repoKey,
      repoPath,
      root,
      realRepoDir,
      rootDir,
      realRootDir,
      rootIno,
      rootWasMissing: false,
      closed: false,
      port: boundPort,
      url: `http://${HOST}:${boundPort}`,
      startedAt: Date.now(),
      live,
      previewRefs: live ? 0 : 1,
      server,
      sockets,
      sseClients: new Set(),
      watcher: null,
      watchRecoveryTimer: null,
      debounceTimer: null,
      pendingChangedPaths: new Set(),
    }
    entryRef = entry
    if (live) startWatcher(entry)
    return entry
  }

  const stopByKey = (key: string): Promise<void> =>
    enqueue(key, async () => {
      const existing = servers.get(key)
      if (!existing) return
      const wasLive = existing.live
      servers.delete(key)
      await teardownServer(existing)
      if (wasLive) notifyChange()
    })

  const api: LiveServerApi = {
    async start(repoPath: string, root?: string): Promise<LiveServerInfo> {
      const normalizedRoot = normalizeLiveServerRoot(root ?? '')
      if (normalizedRoot === null) {
        throw new Error(`Invalid folder path: "${root ?? ''}"`)
      }
      const repoKey = normalizeRepoKey(repoPath)
      const key = makeInstanceKey(repoPath, normalizedRoot)
      return enqueue(key, async () => {
        const existing = servers.get(key)
        if (existing?.live) return toInfo(existing)
        const { realRepoDir, rootDir, realRootDir, rootIno } = await resolveDirectoryRoot(repoPath, normalizedRoot)
        if (existing) {
          existing.live = true
          existing.startedAt = Date.now()
          existing.realRepoDir = realRepoDir
          existing.rootDir = rootDir
          existing.realRootDir = realRootDir
          existing.rootIno = rootIno
          startWatcher(existing)
          notifyChange()
          return toInfo(existing)
        }
        const created = await createBoundServer(key, repoKey, repoPath, normalizedRoot, realRepoDir, rootDir, realRootDir, rootIno, true)
        servers.set(key, created)
        notifyChange()
        return toInfo(created)
      })
    },

    async stop(repoPath: string, root?: string): Promise<void> {
      if (root !== undefined) {
        const normalizedRoot = normalizeLiveServerRoot(root)
        if (normalizedRoot === null) return
        return stopByKey(makeInstanceKey(repoPath, normalizedRoot))
      }
      const prefix = `${normalizeRepoKey(repoPath)}\0`
      const matchingKeys = new Set<string>()
      for (const key of servers.keys()) {
        if (key.startsWith(prefix)) matchingKeys.add(key)
      }
      for (const key of queues.keys()) {
        if (key.startsWith(prefix)) matchingKeys.add(key)
      }
      await Promise.all([...matchingKeys].map((key) => stopByKey(key)))
    },

    async status(repoPath?: string, root?: string): Promise<LiveServerInfo[]> {
      if (repoPath === undefined) return listLiveServers()
      if (root !== undefined) {
        const normalizedRoot = normalizeLiveServerRoot(root)
        if (normalizedRoot === null) return []
        const entry = servers.get(makeInstanceKey(repoPath, normalizedRoot))
        return entry && entry.live ? [toInfo(entry)] : []
      }
      const repoKey = normalizeRepoKey(repoPath)
      return Array.from(servers.values())
        .filter((entry) => entry.live && entry.repoKey === repoKey)
        .map(toInfo)
        .sort(compareLiveServerInfo)
    },

    async acquirePreview(repoPath: string): Promise<LiveServerInfo> {
      const repoKey = normalizeRepoKey(repoPath)
      const key = makeInstanceKey(repoPath, '')
      return enqueue(key, async () => {
        const existing = servers.get(key)
        if (existing) {
          existing.previewRefs += 1
          return toInfo(existing)
        }
        const { realRepoDir, rootDir, realRootDir, rootIno } = await resolveDirectoryRoot(repoPath, '')
        const created = await createBoundServer(key, repoKey, repoPath, '', realRepoDir, rootDir, realRootDir, rootIno, false)
        servers.set(key, created)
        return toInfo(created)
      })
    },

    async releasePreview(repoPath: string): Promise<void> {
      const key = makeInstanceKey(repoPath, '')
      return enqueue(key, async () => {
        const existing = servers.get(key)
        if (!existing) return
        existing.previewRefs = Math.max(0, existing.previewRefs - 1)
        if (!existing.live && existing.previewRefs === 0) {
          servers.delete(key)
          await teardownServer(existing)
        }
      })
    },
  }

  const shutdown = (): void => {
    for (const entry of servers.values()) {
      closeResourcesSync(entry)
      entry.server.closeAllConnections?.()
      entry.server.close()
    }
    servers.clear()
  }

  const stopAll = async (): Promise<void> => {
    const allKeys = new Set<string>([...servers.keys(), ...queues.keys()])
    await Promise.all([...allKeys].map((key) => stopByKey(key)))
  }

  const setPreferredPort = (port: number | undefined): void => {
    preferredPort = normalizePreferredPort(port)
  }

  return { api, shutdown, stopAll, setPreferredPort }
}
