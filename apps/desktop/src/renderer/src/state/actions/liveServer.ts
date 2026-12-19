import {
  addLiveServerRoot,
  findLiveServerRoots,
  liveServerInstanceKey,
  normalizeLiveServerRoot,
  normalizeLiveServerRootsKey,
  removeLiveServerRoot,
} from '@shared/settings'
import type { LiveServerInfo } from '@shared/types'
import { api, errorMessage } from '@renderer/api/client'
import { buildPreviewUrl } from '@renderer/components/code/htmlUtils'
import { useApp, type Tab } from '@renderer/state/appStore'
import { toast } from '@renderer/state/uiStore'
import { samePath } from '@renderer/util/paths'

/** Human-readable display label for a normalized Live Server root (`""` = Repository root). */
export function formatLiveServerRoot(root: string): string {
  const normalized = normalizeLiveServerRoot(root) ?? ''
  return normalized ? `${normalized}/` : 'Repository root'
}

/** Return all running Live Servers for `repoPath`, sorted with the repository root first. */
export function liveServersForRepo(
  liveServers: Readonly<Record<string, LiveServerInfo>>,
  repoPath: string,
): LiveServerInfo[] {
  return Object.values(liveServers)
    .filter((server) => samePath(server.repoPath, repoPath))
    .sort((a, b) => {
      if (a.root === '' && b.root !== '') return -1
      if (a.root !== '' && b.root === '') return 1
      return a.root.localeCompare(b.root, undefined, { numeric: true, sensitivity: 'base' })
    })
}

/** Find the running Live Server for `(repoPath, root)`, normalizing paths across platforms. */
export function liveServerForInstance(
  liveServers: Readonly<Record<string, LiveServerInfo>>,
  repoPath: string,
  root = '',
): LiveServerInfo | undefined {
  const normalizedRoot = normalizeLiveServerRoot(root) ?? ''
  const direct = liveServers[liveServerInstanceKey(repoPath, normalizedRoot)]
  if (direct) return direct
  return Object.values(liveServers).find(
    (server) => samePath(server.repoPath, repoPath) && (normalizeLiveServerRoot(server.root) ?? '') === normalizedRoot,
  )
}

/** Find the running repository-root (`""`) Live Server for `repoPath`. */
export function liveServerForRepo(
  liveServers: Readonly<Record<string, LiveServerInfo>>,
  repoPath: string,
): LiveServerInfo | undefined {
  return liveServerForInstance(liveServers, repoPath, '')
}

/**
 * Build the browser URL for `server`, appending `activeHtmlFile` only when it lies inside `server.root`.
 * For subfolder servers, strips the `server.root/` prefix so the URL resolves relative to the server root.
 */
export function targetUrlForServer(
  server: Pick<LiveServerInfo, 'url' | 'root'>,
  activeHtmlFile?: string,
): string {
  if (!activeHtmlFile) return buildPreviewUrl(server.url, '')
  const normalizedFile = activeHtmlFile.replace(/\\/g, '/').replace(/^\/+/, '')
  const normalizedRoot = normalizeLiveServerRoot(server.root) ?? ''
  if (!normalizedRoot) return buildPreviewUrl(server.url, normalizedFile)
  const prefix = `${normalizedRoot}/`
  if (normalizedFile.startsWith(prefix)) {
    return buildPreviewUrl(server.url, normalizedFile.slice(prefix.length))
  }
  return buildPreviewUrl(server.url, '')
}

function recordStartedServer(info: LiveServerInfo): void {
  const targetRoot = normalizeLiveServerRoot(info.root) ?? ''
  const targetKey = liveServerInstanceKey(info.repoPath, targetRoot)
  useApp.setState((state) => {
    const next: Record<string, LiveServerInfo> = {}
    for (const [key, value] of Object.entries(state.liveServers)) {
      const entryRoot = normalizeLiveServerRoot(value.root) ?? ''
      if (key === targetKey || (samePath(value.repoPath, info.repoPath) && entryRoot === targetRoot)) {
        continue
      }
      next[key] = value
    }
    next[targetKey] = info
    return { liveServers: next }
  })
}

function resolveCommonDirKeyForRepo(repoPath: string): string {
  const state = useApp.getState()
  const normalizedRepo = normalizeLiveServerRootsKey(repoPath)
  const openTab = state.tabs?.find(
    (tab): tab is Extract<Tab, { kind: 'repo' }> =>
      tab.kind === 'repo' && normalizeLiveServerRootsKey(tab.repoPath) === normalizedRepo,
  )
  if (openTab?.commonDir) return normalizeLiveServerRootsKey(openTab.commonDir)
  for (const [storePath, store] of Object.entries(state.repoStores ?? {})) {
    if (normalizeLiveServerRootsKey(storePath) === normalizedRepo) {
      const storeCommon = store.getState().info?.commonDir
      if (storeCommon) return normalizeLiveServerRootsKey(storeCommon)
    }
  }
  const cached = state.repoCommonDirs?.[normalizedRepo]
  if (cached) return cached
  const existing = findLiveServerRoots(state.settings?.liveServerRoots, {
    repoPath,
    commonDirs: state.repoCommonDirs,
  })
  if (existing) return existing.key
  return normalizedRepo === '/' ? '/.git' : `${normalizedRepo}/.git`
}

async function rememberLiveServerRoot(repoPath: string, root: string): Promise<void> {
  const normalizedRoot = normalizeLiveServerRoot(root)
  if (!normalizedRoot) return
  const state = useApp.getState()
  if (!state.updateSettings || !state.settings) return
  const commonDirKey = resolveCommonDirKeyForRepo(repoPath)
  const current = state.settings.liveServerRoots?.[commonDirKey] ?? []
  if (current.includes(normalizedRoot)) return
  const nextRoots = addLiveServerRoot(state.settings, commonDirKey, normalizedRoot)
  await state.updateSettings({ liveServerRoots: nextRoots }).catch(() => undefined)
}

/** Remove a saved subfolder root from the repository's known Live Server roots list. */
export async function forgetLiveServerRoot(repoPath: string, root: string): Promise<void> {
  const state = useApp.getState()
  if (!state.updateSettings || !state.settings) return
  const commonDir = resolveCommonDirKeyForRepo(repoPath)
  const existing = findLiveServerRoots(state.settings.liveServerRoots, {
    repoPath,
    commonDir,
    commonDirs: state.repoCommonDirs,
  })
  const key = existing?.key ?? commonDir
  const nextRoots = removeLiveServerRoot(state.settings, key, root)
  await state.updateSettings({ liveServerRoots: nextRoots }).catch(() => undefined)
}

/** Start Live Server for `(repoPath, root)`, optionally opening a file or root URL in the default browser. */
export async function startLiveServer(
  repoPath: string,
  options: { root?: string; openInBrowser?: boolean; filePath?: string } = {},
): Promise<LiveServerInfo | null> {
  try {
    const info = await api.liveServer.start(repoPath, options.root)
    recordStartedServer(info)
    void rememberLiveServerRoot(repoPath, info.root)
    if (options.openInBrowser) {
      const targetUrl = targetUrlForServer(info, options.filePath)
      await api.app.openExternal(targetUrl)
    }
    return info
  } catch (error) {
    toast('error', 'Could not start Live Server', errorMessage(error))
    return null
  }
}

/** Stop the Live Server for `(repoPath, root)`, or all instances for `repoPath` when `root` is omitted. */
export async function stopLiveServer(repoPath: string, root?: string): Promise<void> {
  try {
    await api.liveServer.stop(repoPath, root)
  } catch (error) {
    toast('error', 'Could not stop Live Server', errorMessage(error))
  }
}

/** Ensure Live Server is running for `(repoPath, root)` and open `filePath` (or root) in the external browser. */
export async function openWithLiveServer(
  repoPath: string,
  filePathOrOptions?: string | { root?: string; filePath?: string },
): Promise<void> {
  const root = typeof filePathOrOptions === 'string' ? '' : (filePathOrOptions?.root ?? '')
  const filePath = typeof filePathOrOptions === 'string' ? filePathOrOptions : filePathOrOptions?.filePath
  try {
    const existing = liveServerForInstance(useApp.getState().liveServers, repoPath, root)
    const info = existing ?? (await api.liveServer.start(repoPath, root))
    recordStartedServer(info)
    void rememberLiveServerRoot(repoPath, info.root)
    const targetUrl = targetUrlForServer(info, filePath)
    await api.app.openExternal(targetUrl)
  } catch (error) {
    toast('error', 'Could not open with Live Server', errorMessage(error))
  }
}

/** Open a file or folder in the OS default application, surfacing errors as a toast. */
export async function openPathInDefaultApp(fullPath: string): Promise<void> {
  try {
    await api.app.openPath(fullPath)
  } catch (error) {
    toast('error', 'Could not open in default app', errorMessage(error))
  }
}
