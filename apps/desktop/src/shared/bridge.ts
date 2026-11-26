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
}
