import { app } from 'electron'

/**
 * The app version shown in the UI and diagnostic logs. A build not made from a
 * tagged release includes the commit it was built from (baked in at build time).
 */
export function appVersion(): string {
  const build = process.env.OPENGIT_GIT_BUILD ?? ''
  return build ? `${app.getVersion()} (${build})` : app.getVersion()
}
