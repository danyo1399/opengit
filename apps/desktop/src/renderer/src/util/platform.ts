import { useApp } from '@renderer/state/appStore'

/** The platform the app runs on, for shortcut symbols. */
export function platform(): string {
  return useApp.getState().info?.platform ?? 'darwin'
}
