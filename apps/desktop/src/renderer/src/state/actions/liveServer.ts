import type { LiveServerInfo } from '@shared/types'
import { api, errorMessage } from '@renderer/api/client'
import { buildPreviewUrl } from '@renderer/components/code/htmlUtils'
import { useApp } from '@renderer/state/appStore'
import { toast } from '@renderer/state/uiStore'
import { samePath } from '@renderer/util/paths'

/** Find the running Live Server for `repoPath`, normalizing path comparisons across platforms. */
export function liveServerForRepo(liveServers: Readonly<Record<string, LiveServerInfo>>, repoPath: string): LiveServerInfo | undefined {
  return liveServers[repoPath] ?? Object.values(liveServers).find((server) => samePath(server.repoPath, repoPath))
}

function recordStartedServer(info: LiveServerInfo): void {
  useApp.setState((state) => {
    const next: Record<string, LiveServerInfo> = {}
    for (const [key, value] of Object.entries(state.liveServers)) {
      if (!samePath(key, info.repoPath) && !samePath(value.repoPath, info.repoPath)) {
        next[key] = value
      }
    }
    next[info.repoPath] = info
    return { liveServers: next }
  })
}

/** Start Live Server for `repoPath`, optionally opening a file or root URL in the default browser. */
export async function startLiveServer(
  repoPath: string,
  options: { openInBrowser?: boolean; filePath?: string } = {},
): Promise<LiveServerInfo | null> {
  try {
    const info = await api.liveServer.start(repoPath)
    recordStartedServer(info)
    if (options.openInBrowser) {
      const targetUrl = buildPreviewUrl(info.url, options.filePath ?? '')
      await api.app.openExternal(targetUrl)
    }
    return info
  } catch (error) {
    toast('error', 'Could not start Live Server', errorMessage(error))
    return null
  }
}

/** Stop the Live Server running for `repoPath`. */
export async function stopLiveServer(repoPath: string): Promise<void> {
  try {
    await api.liveServer.stop(repoPath)
  } catch (error) {
    toast('error', 'Could not stop Live Server', errorMessage(error))
  }
}

/** Ensure Live Server is running for `repoPath` and open `filePath` (or root) in the external browser. */
export async function openWithLiveServer(repoPath: string, filePath?: string): Promise<void> {
  try {
    const existing = liveServerForRepo(useApp.getState().liveServers, repoPath)
    const info = existing ?? (await api.liveServer.start(repoPath))
    recordStartedServer(info)
    const targetUrl = buildPreviewUrl(info.url, filePath ?? '')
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
