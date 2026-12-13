export const DEFAULT_APP_NAME = 'opengit'
export const DEFAULT_APP_ID = 'ai.opengit.desktop'

/**
 * The display and product name baked in at build time (defaulting to `'opengit'`).
 * Drives Electron's `app.setName()`, window titles, and menu/About labels so parallel
 * local builds use an isolated user-data directory and single-instance lock.
 */
export function appName(): string {
  const configured = process.env.OPENGIT_APP_NAME ?? ''
  return configured.trim() || DEFAULT_APP_NAME
}

/**
 * The reverse-DNS application ID baked in at build time (defaulting to `'ai.opengit.desktop'`).
 */
export function appId(): string {
  const configured = process.env.OPENGIT_APP_ID ?? ''
  return configured.trim() || DEFAULT_APP_ID
}

/**
 * Whether this build was packaged as a parallel local build (`OPENGIT_LOCAL_BUILD=1`),
 * which disables auto-updates and labels the install kind accordingly.
 */
export function isLocalBuild(): boolean {
  return (process.env.OPENGIT_LOCAL_BUILD ?? '') === '1'
}
