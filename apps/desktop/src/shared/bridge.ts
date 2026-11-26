import type { IpcResult } from '@shared/ipc'
import type { AppEvents } from '@shared/types'

/**
 * The object the preload script exposes on `window.opengit`. The renderer has
 * no Node access: everything goes through `invoke` and event subscriptions.
 */
export interface OpenGitBridge {
  invoke<T>(method: string, args: unknown[]): Promise<IpcResult<T>>
  /** Subscribe to a main-process event; returns an unsubscribe function. */
  on<K extends keyof AppEvents>(event: K, listener: (payload: AppEvents[K]) => void): () => void
  /** Where a file dropped or pasted on the page is on disk; empty for one that is not a file there (an image from a web page). */
  pathForFile(file: File): string
  /** Write a line to the diagnostic log on disk, e.g. an error the page caught. Fire and forget. */
  log(level: 'debug' | 'info' | 'warn' | 'error', scope: string, message: string, context?: unknown): void
}
